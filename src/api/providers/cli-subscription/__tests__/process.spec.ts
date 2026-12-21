import { spawn } from "child_process"
import { once } from "events"
import { promises as fs } from "fs"
import * as os from "os"
import * as path from "path"

import { buildCliEnvironment, CliProcessError, runJsonlProcess, type CliProcessItem } from "../process"

vi.mock("child_process", { spy: true })

/** Runs a Node.js script as the "CLI" so the tests use a real child process on every platform. */
function runScript(
	script: string,
	options: { stdin?: string; signal?: AbortSignal; inactivityTimeoutMs?: number; waitForExit?: boolean } = {},
) {
	return runJsonlProcess({
		executable: process.execPath,
		args: ["-e", script],
		cwd: process.cwd(),
		stdin: options.stdin,
		signal: options.signal,
		inactivityTimeoutMs: options.inactivityTimeoutMs ?? 10_000,
		label: "Test CLI",
		env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
		waitForExit: options.waitForExit,
	})
}

async function collect(stream: AsyncGenerator<CliProcessItem>): Promise<CliProcessItem[]> {
	const items: CliProcessItem[] = []
	for await (const item of stream) items.push(item)
	return items
}

describe("runJsonlProcess", () => {
	it("yields parsed JSON lines, then the exit status with stderr and non-JSON lines", async () => {
		const items = await collect(
			runScript(`
				process.stdout.write('{"a":1}\\nnot json\\n{"b":');
				setTimeout(() => { process.stdout.write('2}\\n'); process.stderr.write('warn'); process.exit(3) }, 20)
			`),
		)
		expect(items.slice(0, 2)).toEqual([
			{ type: "event", value: { a: 1 } },
			{ type: "event", value: { b: 2 } },
		])
		expect(items[2]).toMatchObject({ type: "exit", exitCode: 3, stderr: "warn", nonJsonLines: ["not json"] })
	})

	it("writes stdin and closes it", async () => {
		const items = await collect(
			runScript(
				`let s='';process.stdin.on('data',d=>s+=d);process.stdin.on('end',()=>console.log(JSON.stringify({got:s})))`,
				{ stdin: "hello\n" },
			),
		)
		expect(items[0]).toEqual({ type: "event", value: { got: "hello\n" } })
	})

	it("stops the process and throws when the signal aborts", async () => {
		const controller = new AbortController()
		const stream = runScript(`console.log('{"ready":true}'); setInterval(() => {}, 1000)`, {
			signal: controller.signal,
		})
		const first = await stream.next()
		expect(first.value).toEqual({ type: "event", value: { ready: true } })
		controller.abort()
		await expect(stream.next()).rejects.toMatchObject({ reason: "aborted" })
	})

	// Windows ends the process at once, so it gets no chance to write while it stops.
	it.skipIf(process.platform === "win32")("can wait for a stopped process to finish its writes", async () => {
		const directory = await fs.mkdtemp(path.join(os.tmpdir(), "zoo-process-test-"))
		const marker = path.join(directory, "stopped")
		try {
			const stream = runScript(
				`process.on('SIGTERM', () => setTimeout(() => {
					require('fs').writeFileSync(${JSON.stringify(marker)}, 'done'); process.exit(0)
				}, 200));
				console.log('{"ready":true}'); setInterval(() => {}, 1000)`,
				{ waitForExit: true },
			)
			for await (const item of stream) {
				if (item.type === "event") break
			}
			await expect(fs.readFile(marker, "utf8")).resolves.toBe("done")
		} finally {
			await fs.rm(directory, { recursive: true, force: true })
		}
	})

	it("throws at once when the signal is already aborted", async () => {
		const controller = new AbortController()
		controller.abort()
		await expect(collect(runScript("", { signal: controller.signal }))).rejects.toBeInstanceOf(CliProcessError)
	})

	it("stops a process that writes nothing for too long", async () => {
		await expect(
			collect(runScript("setInterval(() => {}, 1000)", { inactivityTimeoutMs: 200 })),
		).rejects.toMatchObject({
			reason: "inactive",
		})
	})

	it("delivers the exit item after the consumer pauses past the inactivity deadline", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
		const stream = runScript(`console.log('{"ready":true}')`, { inactivityTimeoutMs: 500 })
		try {
			const first = stream.next()
			const child = vi.mocked(spawn).mock.results.at(-1)?.value
			if (!child) throw new Error("Expected the CLI to spawn")
			const close = once(child, "close")
			await expect(first).resolves.toMatchObject({ value: { type: "event", value: { ready: true } } })
			await close
			await vi.advanceTimersByTimeAsync(501)
			await expect(collect(stream)).resolves.toEqual([
				{ type: "exit", exitCode: 0, signal: null, stderr: "", nonJsonLines: [] },
			])
		} finally {
			await stream.return(undefined)
			vi.useRealTimers()
		}
	})

	it("drains a backlog in order and decodes a character split between stdout writes", async () => {
		const stream = runScript(`
			process.stdout.write('{"text":"');
			process.stdout.write(Buffer.from([0xf0, 0x9f]));
			setTimeout(() => {
				process.stdout.write(Buffer.from([0x90, 0x88]));
				process.stdout.write('"}\\n');
				for (let i = 0; i < 4000; i++) process.stdout.write(JSON.stringify(i) + '\\n');
				process.stdout.write('true');
			}, 20);
		`)
		const items = await collect(stream)

		expect(items[0]).toEqual({ type: "event", value: { text: "🐈" } })
		expect(items.slice(1, -2)).toEqual(Array.from({ length: 4000 }, (_, value) => ({ type: "event", value })))
		expect(items.at(-2)).toEqual({ type: "event", value: true })
		expect(items.at(-1)).toMatchObject({ type: "exit", exitCode: 0 })
	})

	it("reports a missing executable", async () => {
		const stream = runJsonlProcess({
			executable: "/definitely/not/a/real/cli",
			args: [],
			cwd: process.cwd(),
			inactivityTimeoutMs: 0,
			label: "Test CLI",
		})
		await expect(collect(stream)).rejects.toMatchObject({ reason: "spawn" })
	})
})

describe("buildCliEnvironment", () => {
	it("removes extension-host variables and keeps the rest", () => {
		const env = buildCliEnvironment({
			PATH: "/bin",
			HOME: "/home/u",
			ELECTRON_RUN_AS_NODE: "1",
			NODE_OPTIONS: "--inspect",
			VSCODE_PID: "1",
		})
		expect(env).toEqual({ PATH: "/bin", HOME: "/home/u", NO_COLOR: "1" })
	})
})
