// npx vitest run core/agent-engines/__tests__/process.spec.ts

import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import path from "node:path"

import {
	closeNativeProcess,
	executionHost,
	fingerprint,
	isExecutionHost,
	NativeCommandProcesses,
	NativeShutdownError,
	runtimeVersion,
} from "../process"

const { computer } = vi.hoisted(() => ({ computer: { name: "first-name.local" } }))
vi.mock("node:os", async (importOriginal) => ({
	...(await importOriginal<typeof import("node:os")>()),
	hostname: () => computer.name,
}))

const earlierId = (name: string) => fingerprint(name, process.platform, process.arch, homedir())

describe("isExecutionHost", () => {
	beforeEach(() => {
		computer.name = "first-name.local"
	})

	it("accepts a saved ID after the network name changes", async () => {
		computer.name = "second-name.local"
		vi.resetModules()
		const nextHost = await import("../process")

		expect(nextHost.isExecutionHost(executionHost)).toBe(true)
	})

	it("accepts an ID from an earlier version only while the network name is the same", () => {
		const saved = earlierId("first-name.local")
		expect(isExecutionHost(saved)).toBe(true)

		computer.name = "second-name.local"
		expect(isExecutionHost(saved)).toBe(false)
	})

	it("rejects the ID of another user", () => {
		expect(isExecutionHost(fingerprint(`${homedir()}-other`))).toBe(false)
	})
})

describe("closeNativeProcess", () => {
	const child = { pid: 4242 } as Parameters<typeof closeNativeProcess>[0]
	const failure = (code: string) => Object.assign(new Error(code), { code })

	beforeEach(() => vi.useFakeTimers())
	afterEach(() => {
		vi.useRealTimers()
		vi.restoreAllMocks()
	})

	async function close(kill: (pid: number, signal?: string | number) => true) {
		const spy = vi.spyOn(process, "kill").mockImplementation(kill)
		const result = closeNativeProcess(child).then(
			() => "closed",
			(error: unknown) => error,
		)
		await vi.runAllTimersAsync()
		return { result: await result, signals: spy.mock.calls.map(([, signal]) => signal) }
	}

	it("waits for an exited group that macOS reports as not permitted", async () => {
		let checks = 0
		const { result } = await close(() => {
			throw failure(++checks < 3 ? "EPERM" : "ESRCH")
		})
		expect(result).toBe("closed")
		expect(checks).toBe(3)
	})

	it.each(["EPERM", undefined])("reports a group that does not stop (error: %s)", async (code) => {
		const { result, signals } = await close(() => {
			if (code) throw failure(code)
			return true
		})
		expect(result).toBeInstanceOf(NativeShutdownError)
		expect(signals[0]).toBe("SIGTERM")
		expect(signals.filter((signal) => signal === "SIGKILL")).toHaveLength(1)
	})

	it("reports an unknown signal error immediately", async () => {
		const { result, signals } = await close(() => {
			throw failure("EINVAL")
		})
		expect(result).toBeInstanceOf(NativeShutdownError)
		expect(signals).toEqual(["SIGTERM"])
	})
})

describe("NativeCommandProcesses", () => {
	const CLI = 500
	// Columns: process, parent, group, state. The command (610) has its own group and a lower child ID.
	const running = ["1 0 1 Ss", "500 400 500 S", "610 500 610 Ss", "605 610 610 S+", "900 1 900 S"]
	let directory: string

	beforeEach(async () => {
		directory = await mkdtemp(path.join(tmpdir(), "dory-process-test-"))
		vi.stubEnv("PATH", directory)
		await writeFile(path.join(directory, "ps"), '#!/bin/sh\nexec /bin/cat "$0.txt"\n', { mode: 0o700 })
	})
	afterEach(async () => {
		vi.unstubAllEnvs()
		await rm(directory, { recursive: true, force: true })
	})

	const show = (rows: string[]) => writeFile(path.join(directory, "ps.txt"), rows.join("\n") + "\n")

	it.each([
		["no process of the command remains", ["1 0 1 Ss", "900 1 900 S"], true],
		["the command exited and its parent did not read the result", ["610 500 610 Z", "605 1 610 Z+"], true],
		["a child process remains", ["605 1 610 S"], false],
		["a child process moved to another group", ["605 1 605 S"], false],
		["the command started another process in its group", ["777 1 610 S"], false],
	])("checks the command after the CLI closes: %s", async (_name, after, stopped) => {
		const processes = new NativeCommandProcesses(CLI)
		await show(running)
		await expect(processes.observe()).resolves.toBe(true)
		await show(after)
		await expect(processes.stopped()).resolves.toBe(stopped)
	})

	it("keeps the processes from an earlier check", async () => {
		const processes = new NativeCommandProcesses(CLI)
		await show(running)
		await processes.observe()
		// The interrupt ended the shell, and its child has a new parent.
		await show(["500 400 500 S", "605 1 610 S"])
		await expect(processes.observe()).resolves.toBe(true)
		await expect(processes.stopped()).resolves.toBe(false)
	})

	it.each([
		["exited", ["605 1 610 S"]],
		["exited and is not removed yet", ["500 400 500 Z", "605 1 610 S"]],
	])("cannot find the commands of a CLI that %s", async (_name, rows) => {
		await show(rows)
		await expect(new NativeCommandProcesses(CLI).observe()).resolves.toBe(false)
	})

	it("confirms nothing when the process list is not available", async () => {
		const processes = new NativeCommandProcesses(CLI)
		await expect(processes.observe()).resolves.toBe(false)
		await expect(processes.stopped()).resolves.toBe(false)
	})
})

describe("native CLI releases", () => {
	it.each([
		["codex", "codex-cli 0.180.0", "0.180.0"],
		["codex", "codex-cli 0.180.1", "0.180.1"],
		["claude", "2.1.358 (Claude Code)", "2.1.358"],
		["claude", "2.1.360 (Claude Code)", "2.1.360"],
	] as const)("binds %s to the detected version in %s", (name, output, version) => {
		expect(runtimeVersion(name, output)).toBe(version)
	})

	it.each([
		["codex", "codex-cli 0.180.0-alpha.1"],
		["codex", "codex-cli 0.179.0"],
		["codex", "codex-cli 0.181.0"],
		["codex", "another-tool 0.180.0"],
		["claude", "2.1.283 (Claude Code)"],
		["claude", "2.2.0 (Claude Code)"],
		["claude", "2.1.358 (Claude Code) extra"],
	] as const)("rejects an unsupported %s build %s", (name, output) => {
		const detected = /\d+\.\d+\.\d+[\w.-]*/.exec(output)?.[0] ?? "an unknown version"
		expect(() => runtimeVersion(name, output)).toThrow(
			`Dory detected ${detected}. Check the CLI on the extension host PATH.`,
		)
	})
})
