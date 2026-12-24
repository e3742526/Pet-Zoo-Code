// npx vitest run integrations/terminal/__tests__/ExecaTerminalProcess.real.spec.ts

import * as fs from "fs"
import * as os from "os"
import * as path from "path"

import { ExecaTerminal } from "../ExecaTerminal"
import { ExecaTerminalProcess } from "../ExecaTerminalProcess"
import type { ExitCodeDetails } from "../types"

const isRunning = (pid: number) => {
	try {
		process.kill(pid, 0)
		return true
	} catch {
		return false
	}
}

// Runs real processes: the kill order and the exit codes depend on the operating system.
describe.skipIf(process.platform === "win32")("ExecaTerminalProcess with real processes", () => {
	let folder: string

	beforeEach(() => {
		folder = fs.mkdtempSync(path.join(os.tmpdir(), "execa-terminal-"))
		vi.spyOn(console, "error").mockImplementation(() => {})
		vi.spyOn(console, "log").mockImplementation(() => {})
	})

	afterEach(() => {
		vi.restoreAllMocks()
		fs.rmSync(folder, { recursive: true, force: true })
	})

	const start = (command: string, cwd = folder) => {
		// The process keeps only a weak reference, so the test must hold the terminal.
		const terminal = new ExecaTerminal(1, cwd)
		const terminalProcess = new ExecaTerminalProcess(terminal)
		const details: ExitCodeDetails[] = []
		let output = ""
		terminalProcess.on("shell_execution_complete", (detail) => details.push(detail))
		terminalProcess.on("completed", (text) => (output = text ?? ""))
		const done = terminalProcess.run(command).then(() => ({ terminal, details, output }))
		return { terminalProcess, done }
	}

	it.each([
		["a success", "echo ok", { exitCode: 0 }],
		["a failure", "exit 3", { exitCode: 3 }],
		["a signal", "kill -TERM $$", { signalName: "SIGTERM" }],
	])("reports %s", async (_label, command, expected) => {
		const { details } = await start(command).done

		expect(details).toEqual([expect.objectContaining(expected)])
	})

	it("reports a failure and its reason when the shell cannot start", async () => {
		const { details, output } = await start("echo ok", path.join(folder, "missing")).done

		expect(details).toEqual([{ exitCode: 1, signalName: undefined }])
		expect(output).toContain("missing")
	})

	it("stops the children of the command on abort", async () => {
		const pidFile = path.join(folder, "pid")
		const script = path.join(folder, "parent.js")
		fs.writeFileSync(
			script,
			`const child = require("child_process").spawn("sleep", ["60"], { stdio: "inherit" })
			require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(child.pid))
			setInterval(() => {}, 1000)`,
		)
		const { terminalProcess, done } = start(`"${process.execPath}" "${script}"; echo end`)
		await vi.waitFor(() => expect(fs.readFileSync(pidFile, "utf8")).not.toBe(""), { timeout: 10_000 })
		const childPid = Number(fs.readFileSync(pidFile, "utf8"))
		expect(isRunning(childPid)).toBe(true)
		// Before this update ends, abort() waits, and that wait can hide a wrong kill order.
		await terminalProcess["pidUpdatePromise"]

		terminalProcess.abort()
		await done

		await vi.waitFor(() => expect(isRunning(childPid)).toBe(false), { timeout: 5_000 })
	}, 20_000)
})
