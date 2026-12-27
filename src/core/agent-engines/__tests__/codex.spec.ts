import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"

import { deferred } from "../deferred"
import { openCodex } from "../codex"
import { NativeDisconnectedError, NativeShutdownError } from "../process"

// A stand-in for the Codex executable. It speaks the app-server protocol and saves its arguments
// to codex-args.json in its working directory. The scenario file selects the turn that it runs.
const fake = String.raw`
const fs = require("node:fs")
const readline = require("node:readline")
if (process.argv.includes("--version")) {
	process.stdout.write("codex-cli 0.159.0\n")
	return
}
const send = (message) => process.stdout.write(JSON.stringify(message) + "\n")
const response = (id, result) => send({ id, result })
const notice = (method, params) => send({ method, params })
const threadId = "thread-dory"
const turnId = "turn-native"
const cwd = process.cwd()
const scenario = fs.existsSync("scenario") ? fs.readFileSync("scenario", "utf8") : ""
fs.writeFileSync("codex-args.json", JSON.stringify(process.argv.slice(2)))
let approval
let command
let email = "test@example.invalid"
readline.createInterface({ input: process.stdin }).on("line", (line) => {
	const { id, method, params, result, error } = JSON.parse(line)
	if (id === 90 || id === 91) {
		if (id === 90 && !error) process.exit(5)
		if (id === 91) notice("turn/completed", { threadId, turn: { id: turnId, status: "completed" } })
		return
	}
	if (id === 80 || id === 81) {
		if (id === 80) {
			if (!error) process.exit(5)
			return
		}
		approval = result.decision
		notice("item/completed", { threadId, turnId, item: {
			type: "commandExecution", id: "shell", command: "echo native",
			exitCode: approval === "accept" ? 0 : null, status: approval === "accept" ? "completed" : "declined" } })
		notice("turn/completed", { threadId, turn: { id: turnId, status: "completed" } })
		return
	}
	switch (method) {
		case "initialize": {
			const packet = JSON.stringify({ id, result: { userAgent: "Dory test é" } })
			const bytes = Buffer.from(packet + "\n" + JSON.stringify({ method: "additive" }) + "\n")
			const split = bytes.indexOf(0xc3) + 1
			process.stdout.write(bytes.subarray(0, split))
			setImmediate(() => process.stdout.write(bytes.subarray(split)))
			break
		}
		case "config/read": response(id, { config: { model_provider: "openai" } }); break
		case "account/read": response(id, { account: { type: "chatgpt", email } }); break
		case "account/rateLimits/read": response(id, { accountId: "workspace-1" }); break
		case "model/list":
			response(id, { data: [{ model: "gpt-5.6-sol", hidden: false, inputModalities: ["text", "image"] }] })
			break
		case "thread/start":
		case "thread/resume":
			if (method === "thread/resume" && params.threadId !== threadId) process.exit(4)
			response(id, { thread: { id: threadId }, cwd, model: params.model, modelProvider: "openai",
				approvalPolicy: params.approvalPolicy, approvalsReviewer: params.approvalsReviewer,
				sandbox: { type: "workspaceWrite", networkAccess: false } })
			break
		case "thread/turns/list":
			response(id, { data: [{ id: "old-turn", status: "completed", items: [{
				id: "thought", type: "reasoning", summary: ["Read the file"], content: ["private"]
			}, {
				id: "persisted", type: "agentMessage", text: "Recovered text"
			}, {
				id: "failure", type: "commandExecution", command: "pnpm test", status: "failed", exitCode: 1
			}, {
				id: "missing", type: "commandExecution", command: "pytest", status: "completed"
			}] }] })
			break
		case "turn/start":
			notice("turn/started", { threadId, turn: { id: turnId, status: "inProgress" } })
			response(id, { turn: { id: turnId, status: "inProgress" } })
			if (scenario.startsWith("account")) {
				if (scenario === "account-changed") email = "other@example.invalid"
				notice("account/updated", { authMode: "chatgpt", planType: "plus", reason: "workspaceRoutingReady" })
				// The changed account must end the turn, so only the other scenario completes it.
				if (scenario === "account-same") setTimeout(() =>
					notice("turn/completed", { threadId, turn: { id: turnId, status: "completed" } }), 100)
				break
			}
			if (scenario.startsWith("command")) {
				// Codex starts each command in a process group of its own.
				command = require("node:child_process").spawn("/bin/sleep", ["30"], { detached: true, stdio: "ignore" })
				fs.writeFileSync("command-pid", String(command.pid))
				notice("item/started", { threadId, turnId, item: {
					type: "commandExecution", id: "shell", command: "sleep 30", status: "inProgress" } })
				if (scenario === "command-crash") setTimeout(() => process.exit(6), 100)
				break
			}
			if (scenario === "reroute") {
				notice("model/rerouted", { threadId, turnId, fromModel: "gpt-5.6-sol", toModel: "gpt-5.6-luna",
					reason: "highRiskCyberActivity" })
				notice("turn/completed", { threadId, turn: { id: turnId, status: "completed" } })
				break
			}
			if (scenario === "files") {
				notice("item/started", { threadId, turnId, item: { type: "fileChange", id: "patch", status: "inProgress",
					changes: [{ path: "/w/a.ts" }, { path: "/w/b.ts" }] } })
				send({ id: 90, method: "item/commandExecution/requestApproval", params: {
					threadId, turnId, itemId: "stdin", command: "yes", kind: "writeStdin", cwd } })
				send({ id: 91, method: "item/fileChange/requestApproval", params: {
					threadId, turnId, itemId: "patch", reason: "Write outside the workspace" } })
				break
			}
			if (scenario === "no-kind") {
				send({ id: 91, method: "item/commandExecution/requestApproval", params: {
					threadId, turnId, itemId: "shell", command: "git push", cwd, reason: "Network access" } })
				break
			}
			notice("item/agentMessage/delta", { threadId, turnId, itemId: "row1", delta: "Text delta" })
			send({ id: 80, method: "item/unknown/requestApproval", params: { threadId, turnId } })
			send({ id: 81, method: "item/commandExecution/requestApproval", params: {
				threadId, turnId, itemId: "shell", command: "echo native", kind: "command", cwd
			} })
			break
		case "turn/interrupt":
			if (scenario === "command-stops") command.kill("SIGKILL")
			response(id, {})
			break
	}
})
`

describe("Codex app-server", () => {
	const directories: string[] = []
	afterEach(async () => {
		vi.unstubAllEnvs()
		await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
	})

	function output(approval = vi.fn(async () => true)) {
		return {
			approval,
			row: vi.fn(),
			history: vi.fn(),
			usage: vi.fn(),
			question: vi.fn(),
			started: vi.fn(async () => {}),
		}
	}

	async function connect(version = "0.159.0", scenario = "") {
		const cwd = await mkdtemp(path.join(tmpdir(), "dory-codex-test-"))
		directories.push(cwd)
		await writeFile(path.join(cwd, "codex"), `#!${process.execPath}\n${fake.replace("0.159.0", version)}`, {
			mode: 0o700,
		})
		await writeFile(path.join(cwd, "scenario"), scenario)
		vi.stubEnv("PATH", cwd + path.delimiter + process.env.PATH)
		return openCodex({
			engine: "codex",
			route: "subscription",
			profileId: "p1",
			connection: "Local profile",
			model: "gpt-5.6-sol",
			cwd: await realpath(cwd),
			storage: cwd,
		})
	}

	it("records the installed shared Codex build for resume", async () => {
		const runtime = await connect("0.180.0")
		try {
			expect(runtime.identity.version).toBe("0.180.0")
		} finally {
			await runtime.close()
		}
	})

	it("gives commands the basic environment without other host variables", async () => {
		const runtime = await connect()
		await runtime.close()
		const args: unknown = JSON.parse(await readFile(path.join(directories[0], "codex-args.json"), "utf8"))
		expect(args).toContain('shell_environment_policy.inherit="core"')
		expect(args).toContain("sandbox_workspace_write.network_access=false")
	})

	it("continues after an account notice for the same account", async () => {
		const runtime = await connect("0.180.0", "account-same")
		try {
			await expect(runtime.run(undefined, "Check", [], output(), async () => {})).resolves.toBe("completed")
		} finally {
			await runtime.close()
		}
	})

	it("ends the turn when the account changes", async () => {
		const runtime = await connect("0.180.0", "account-changed")
		try {
			await expect(runtime.run(undefined, "Check", [], output(), async () => {})).rejects.toThrow(
				"The Codex account changed.",
			)
		} finally {
			await runtime.close()
		}
	})

	it("shows the model that Codex used in place of the selected model", async () => {
		const runtime = await connect("0.180.0", "reroute")
		const sink = output()
		try {
			await runtime.run(undefined, "Check", [], sink, async () => {})
			expect(sink.row).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({
					kind: "notice",
					text: "Codex changed the model for this turn from gpt-5.6-sol to gpt-5.6-luna.",
				}),
			)
		} finally {
			await runtime.close()
		}
	})

	it("names the files and the reason in a file approval, and refuses input to a running command", async () => {
		const runtime = await connect("0.180.0", "files")
		const sink = output()
		try {
			await runtime.run(undefined, "Check", [], sink, async () => {})
			expect(sink.approval).toHaveBeenCalledExactlyOnceWith(
				"Change files",
				"/w/a.ts\n/w/b.ts\nWrite outside the workspace",
			)
		} finally {
			await runtime.close()
		}
	})

	it("accepts a command approval from a server that does not send its kind", async () => {
		const runtime = await connect("0.159.0", "no-kind")
		const sink = output()
		try {
			await runtime.run(undefined, "Check", [], sink, async () => {})
			expect(sink.approval).toHaveBeenCalledExactlyOnceWith(
				"Run command",
				expect.stringMatching(/^git push\n.*\nNetwork access$/),
			)
		} finally {
			await runtime.close()
		}
	})

	it("settles Stop when Codex acknowledges interruption without a final notice", async () => {
		const runtime = await connect()
		const answer = deferred<boolean>()
		const approval = vi.fn(() => answer.promise)
		try {
			const turn = runtime.run(undefined, "Check this file", [], output(approval), async () => {})
			await vi.waitFor(() => expect(approval).toHaveBeenCalledOnce())
			await runtime.stop()
			await expect(turn).resolves.toBe("interrupted")
		} finally {
			answer.resolve(false)
			await runtime.close()
		}
	})

	async function startCommand(scenario: string) {
		const runtime = await connect("0.159.0", scenario)
		const sink = output()
		const turn = runtime.run(undefined, "Run it", [], sink, async () => {}).catch((error: unknown) => error)
		await vi.waitFor(() => expect(sink.row).toHaveBeenCalledWith(expect.objectContaining({ id: "shell" })))
		const pid = Number(await readFile(path.join(directories[0], "command-pid"), "utf8"))
		return { runtime, turn, pid }
	}

	it("confirms on Stop that the running command stopped", async () => {
		const { runtime, turn } = await startCommand("command-stops")
		await expect(runtime.stop()).resolves.toBeUndefined()
		await expect(turn).resolves.toBe("interrupted")
		await expect(runtime.close()).resolves.toBeUndefined()
	})

	it.each(["command-continues", "command-crash"])("does not confirm shutdown in the case %s", async (scenario) => {
		const { runtime, turn, pid } = await startCommand(scenario)
		try {
			if (scenario === "command-crash") await expect(turn).resolves.toBeInstanceOf(NativeDisconnectedError)
			else await expect(runtime.stop()).rejects.toBeInstanceOf(NativeShutdownError)
			await expect(runtime.close()).rejects.toBeInstanceOf(NativeShutdownError)
		} finally {
			process.kill(pid, "SIGKILL")
		}
	})

	it.each([true, false])("routes one scoped approval and reconciles saved output (%s)", async (allow) => {
		const runtime = await connect()
		try {
			const approval = vi.fn(async () => allow)
			const sink = output(approval)
			const { row, history } = sink
			const bind = vi.fn(async () => {})
			const result = await runtime.run("thread-dory", "Check the file", [], sink, bind)
			expect(result).toBe("completed")
			expect(bind).toHaveBeenCalledExactlyOnceWith("thread-dory")
			expect(approval).toHaveBeenCalledExactlyOnceWith("Run command", expect.stringContaining("echo native"))
			expect(history).toHaveBeenCalledExactlyOnceWith([
				{ id: "persisted", kind: "assistant", text: "Recovered text" },
				expect.objectContaining({
					id: "failure",
					execution: { schemaVersion: 1, command: "pnpm test", outcome: 1 },
				}),
				expect.objectContaining({
					id: "missing",
					execution: { schemaVersion: 1, command: "pytest", outcome: "unknown" },
				}),
			])
			// The saved rows must be above the new user message, which `bind` adds.
			expect(history.mock.invocationCallOrder[0]).toBeLessThan(bind.mock.invocationCallOrder[0])
			expect(row).not.toHaveBeenCalledWith(expect.objectContaining({ id: "persisted" }))
			expect(row).toHaveBeenCalledWith({ id: "row1", kind: "assistant", text: "Text delta" }, true)
			expect(row).toHaveBeenCalledWith({
				id: "shell",
				kind: "action",
				execution: { schemaVersion: 1, command: "shell", outcome: allow ? 0 : "declined" },
				text: allow ? "echo native · completed" : "echo native · declined",
			})
		} finally {
			await runtime.close()
		}
	})
})
