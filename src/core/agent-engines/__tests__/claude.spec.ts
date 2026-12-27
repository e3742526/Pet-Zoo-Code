import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"

import { assertDirectClaudeProject, claudeApprovalDetail, claudeArguments, openClaude } from "../claude"
import { NativeDisconnectedError, NativeShutdownError } from "../process"
import { canResume, type NativeOutput } from "../runtime"

// A stand-in for the Claude Code 2.1.284 executable. It speaks the stream-json control protocol and
// logs its arguments and every input line to claude-log.jsonl in its working directory.
const fake = String.raw`
const fs = require("node:fs")
const readline = require("node:readline")
const args = process.argv.slice(2)
if (args.includes("--version")) {
	process.stdout.write("2.1.284 (Claude Code)\n")
	return
}
if (args[0] === "auth") {
	process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty",
		email: "test@example.invalid", orgId: "org" }))
	return
}
const option = (name) => args.find((arg) => arg.startsWith(name + "="))?.slice(name.length + 1)
const sessionId = option("--session-id") ?? option("--resume")
const read = (name) => (fs.existsSync(name) ? fs.readFileSync(name, "utf8").trim() : "")
const scenario = read("scenario")
const log = (entry) => fs.appendFileSync("claude-log.jsonl", JSON.stringify(entry) + "\n")
const send = (message) => process.stdout.write(JSON.stringify({ session_id: sessionId, ...message }) + "\n")
let command
log({ args })
readline.createInterface({ input: process.stdin }).on("line", (line) => {
	const message = JSON.parse(line)
	log(message)
	if (message.type === "control_request" && message.request.subtype === "initialize") {
		const account = read("account.json")
		send({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response: {
			account: account ? JSON.parse(account) : { email: "test@example.invalid", apiProvider: "firstParty" },
			models: [{ value: "sonnet", resolvedModel: "claude-sonnet-5" }],
		} } })
	} else if (message.type === "control_request" && message.request.subtype === "interrupt") {
		if (scenario === "command-stops") command.kill("SIGKILL")
		send({ type: "control_response", response: { subtype: "success", request_id: message.request_id } })
	} else if (message.type === "user") {
		send({ type: "keep_alive" })
		send({ type: "system", subtype: "init", cwd: process.cwd(), claude_code_version: "2.1.284",
			model: "claude-sonnet-5", permissionMode: "default", apiKeySource: "none" })
		if (scenario === "hang") return
		if (scenario === "garbage") return process.stdout.write("not json\n")
		if (scenario.startsWith("command")) {
			// Claude Code starts each command in a process group of its own.
			command = require("node:child_process").spawn("/bin/sleep", ["30"], { detached: true, stdio: "ignore" })
			fs.writeFileSync("command-pid", String(command.pid))
			send({ type: "assistant", uuid: "a1", parent_tool_use_id: null, message: { content: [
				{ type: "tool_use", id: "tool1", name: "Bash", input: { command: "sleep 30" } },
			] } })
			if (scenario === "command-crash") setTimeout(() => process.exit(6), 100)
			return
		}
		// Claude Code sends one assistant event for each content block, before the block stops.
		const stream = (event) => send({ type: "stream_event", parent_tool_use_id: null, event })
		stream({ type: "message_start" })
		stream({ type: "content_block_start", content_block: { type: "thinking" } })
		stream({ type: "content_block_delta", delta: { type: "thinking_delta", thinking: "private" } })
		send({ type: "assistant", uuid: "a0", parent_tool_use_id: null, message: { content: [
			{ type: "thinking", thinking: "private" },
		] } })
		stream({ type: "content_block_stop" })
		stream({ type: "content_block_start", content_block: { type: "text" } })
		stream({ type: "content_block_delta", delta: { type: "text_delta", text: "Checking" } })
		send({ type: "assistant", uuid: "a1", parent_tool_use_id: null, message: { content: [
			{ type: "text", text: "Checking" },
		] } })
		stream({ type: "content_block_stop" })
		stream({ type: "content_block_start", content_block: { type: "tool_use" } })
		send({ type: "assistant", uuid: "a1b", parent_tool_use_id: null, message: { content: [
			{ type: "tool_use", id: "tool1", name: "Bash", input: { command: "echo native" } },
		] } })
		stream({ type: "content_block_stop" })
		stream({ type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null },
			usage: { output_tokens: 8 } })
		stream({ type: "message_stop" })
		send({ type: "control_request", request_id: "permission-1", request: {
			subtype: "can_use_tool", tool_name: "Bash", input: { command: "echo native" }, tool_use_id: "tool1" } })
	} else if (message.type === "control_response" && message.response.request_id === "permission-1") {
		send({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "other", is_error: true }, { type: "tool_result", tool_use_id: "tool1", is_error: message.response.response.behavior === "deny" }] } })
		send({ type: "assistant", uuid: "a2", parent_tool_use_id: null, message: { content: [
			{ type: "text", text: "Checked the file." },
			{ type: "thinking", thinking: "private" },
		] } })
		send({ type: "result", subtype: "success", is_error: false, usage: {
			input_tokens: 23, cache_creation_input_tokens: 100, cache_read_input_tokens: 4000, output_tokens: 8 } })
	}
})
`

type LogEntry = {
	args?: string[]
	type?: string
	request?: { subtype: string }
	response?: { request_id: string; response: Record<string, unknown> }
	message?: { content: unknown }
}

describe("Claude Code stream-json adapter", () => {
	const directories: string[] = []
	afterEach(async () => {
		vi.unstubAllEnvs()
		await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
	})

	async function workspace(files: Record<string, string> = {}, version = "2.1.284") {
		const cwd = await realpath(await mkdtemp(path.join(tmpdir(), "dory-claude-test-")))
		directories.push(cwd)
		await writeFile(path.join(cwd, "claude"), `#!${process.execPath}\n${fake.replaceAll("2.1.284", version)}`, {
			mode: 0o700,
		})
		for (const [name, content] of Object.entries(files)) await writeFile(path.join(cwd, name), content)
		vi.stubEnv("PATH", cwd + path.delimiter + process.env.PATH)
		const route = {
			engine: "claude-agent",
			route: "subscription",
			profileId: "p1",
			connection: "Local profile",
			model: "claude-sonnet-5",
			cwd,
			storage: cwd,
		} as const
		const entries = async (): Promise<LogEntry[]> =>
			(await readFile(path.join(cwd, "claude-log.jsonl"), "utf8"))
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line))
		return { route, entries }
	}

	function output(approval: NativeOutput["approval"]) {
		return {
			approval,
			row: vi.fn(),
			history: vi.fn(),
			usage: vi.fn(),
			question: vi.fn(),
			started: vi.fn(async () => {}),
		}
	}

	it.each([true, false])("runs a new session and answers one approval (allow: %s)", async (allow) => {
		const { route, entries } = await workspace()
		const runtime = await openClaude(route)
		try {
			const sink = output(vi.fn(async () => allow))
			const bind = vi.fn(async (_id: string) => {})
			await expect(
				runtime.run(undefined, "Check this", ["data:image/png;base64,AA=="], sink, bind),
			).resolves.toBe("completed")
			const id = bind.mock.calls[0][0]
			expect(sink.approval).toHaveBeenCalledExactlyOnceWith("Bash", "echo native")
			const textId: unknown = sink.row.mock.calls[0][0].id
			expect(sink.row.mock.calls).toEqual([
				[{ id: textId, kind: "assistant", text: "Checking" }, true],
				[{ id: textId, kind: "assistant", text: "Checking" }],
				[
					{
						id: "tool1",
						kind: "action",
						text: "Bash · echo native",
						execution: { schemaVersion: 1, command: "shell", outcome: "unknown" },
					},
				],
				[
					{
						id: "tool1",
						kind: "action",
						text: "Bash · echo native",
						execution: { schemaVersion: 1, command: "shell", outcome: allow ? "unknown" : "tool error" },
					},
				],
				[{ id: "a2", kind: "assistant", text: "Checked the file." }],
			])
			expect(sink.usage).toHaveBeenCalledExactlyOnceWith(4123, 8)

			const log = await entries()
			expect(log[0].args).toEqual(claudeArguments(route.model, id, false))
			expect(log.find((entry) => entry.type === "user")?.message).toEqual({
				role: "user",
				content: [
					{ type: "text", text: "Check this" },
					{ type: "image", source: { type: "base64", media_type: "image/png", data: "AA==" } },
				],
			})
			expect(log.find((entry) => entry.response?.request_id === "permission-1")?.response?.response).toEqual(
				allow
					? { behavior: "allow", updatedInput: { command: "echo native" }, toolUseID: "tool1" }
					: { behavior: "deny", message: "Dory did not approve this operation.", toolUseID: "tool1" },
			)
		} finally {
			await runtime.close()
		}
	})

	it("gives each turn of one session its own text rows", async () => {
		const { route } = await workspace()
		const ids: string[] = []
		for (let turn = 0; turn < 2; turn++) {
			// Dory starts a new process for each turn and resumes the same session.
			const runtime = await openClaude(route, "native-session")
			try {
				const sink = output(vi.fn(async () => true))
				await runtime.run("native-session", "Check this", [], sink, async () => {})
				ids.push(sink.row.mock.calls[0][0].id)
			} finally {
				await runtime.close()
			}
		}
		expect(new Set(ids).size).toBe(2)
	})

	it.each(["Agent", "SendMessage", "Monitor", "ScheduleWakeup", "CronCreate", "RemoteTrigger", "EnterWorktree"])(
		"does not offer %s, which cannot work in a process that ends with the turn",
		(tool) => {
			const args = claudeArguments("claude-sonnet-5", "id", false)
			expect(args[args.indexOf("--disallowedTools") + 1].split(",")).toContain(tool)
		},
	)

	it("resumes a saved session and interrupts the turn on Stop", async () => {
		const { route, entries } = await workspace({ scenario: "hang" })
		const runtime = await openClaude(route, "native-session")
		try {
			const sink = output(vi.fn())
			const turn = runtime.run("native-session", "Continue", [], sink, async () => {})
			await vi.waitFor(() => expect(sink.started).toHaveBeenCalledOnce())
			await runtime.stop()
			await expect(turn).resolves.toBe("interrupted")
			const log = await entries()
			expect(log[0].args).toContain("--resume=native-session")
			expect(log.some((entry) => entry.request?.subtype === "interrupt")).toBe(true)
		} finally {
			await runtime.close()
		}
	})

	async function startCommand(scenario: string) {
		const { route } = await workspace({ scenario })
		const runtime = await openClaude(route)
		const sink = output(vi.fn())
		const turn = runtime.run(undefined, "Run it", [], sink, async () => {}).catch((error: unknown) => error)
		await vi.waitFor(() => expect(sink.row).toHaveBeenCalledWith(expect.objectContaining({ id: "tool1" })))
		const pid = Number(await readFile(path.join(route.cwd, "command-pid"), "utf8"))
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

	it("fails the turn on an invalid protocol frame", async () => {
		const { route } = await workspace({ scenario: "garbage" })
		const runtime = await openClaude(route)
		try {
			await expect(runtime.run(undefined, "Check", [], output(vi.fn()), async () => {})).rejects.toThrow(
				"Claude Code returned an invalid protocol message.",
			)
		} finally {
			await runtime.close()
		}
	})

	it("rejects a runtime that reports a different billing route", async () => {
		const { route } = await workspace({
			"account.json": JSON.stringify({
				email: "test@example.invalid",
				apiProvider: "firstParty",
				apiKeySource: "ANTHROPIC_API_KEY",
			}),
		})
		await expect(openClaude(route)).rejects.toThrow(
			"Claude Code reported a different authentication or billing route.",
		)
	})

	it("keeps the old SDK resume exception specific to its CLI build", async () => {
		const { route } = await workspace({}, "2.1.358")
		const runtime = await openClaude(route)
		try {
			expect(runtime.identity.version).toBe("2.1.358")
			expect(canResume("2.1.284 / SDK 0.3.284", runtime.identity)).toBe(false)
			expect(canResume("2.1.284", runtime.identity)).toBe(false)
		} finally {
			await runtime.close()
		}
	})

	it.each([
		["2.1.284", true],
		["2.1.284 / SDK 0.3.284", true],
		["2.1.283 / SDK 0.3.283", false],
	])("resumes a session saved by runtime %s: %s", async (saved, expected) => {
		const { route } = await workspace()
		const runtime = await openClaude(route)
		try {
			expect(canResume(saved, runtime.identity)).toBe(expected)
		} finally {
			await runtime.close()
		}
	})
})

describe("claudeApprovalDetail", () => {
	it.each([
		["a command", { command: "npm test", description: "Run tests" }, "npm test"],
		["a file", { file_path: "/w/a.ts", content: "x" }, "/w/a.ts"],
		["a notebook", { notebook_path: "/w/a.ipynb" }, "/w/a.ipynb"],
		[
			"a fetched URL",
			{ url: "https://example.invalid/?q=secret", prompt: "Summarize" },
			"https://example.invalid/?q=secret",
		],
		["a web search", { query: "dory code" }, "dory code"],
		["a search in a folder", { pattern: "TODO", path: "/w/src" }, "TODO in /w/src"],
		["a search pattern", { pattern: "**/*.ts" }, "**/*.ts"],
		["an unknown input", { value: 1, command: " " }, "One use of this tool"],
	])("shows %s", (_label, parameters, detail) => {
		expect(claudeApprovalDetail(parameters)).toBe(detail)
	})
})

describe("assertDirectClaudeProject", () => {
	const directories: string[] = []
	afterEach(async () => {
		await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
	})

	async function project(settings?: string) {
		const cwd = await realpath(await mkdtemp(path.join(tmpdir(), "dory-claude-project-")))
		directories.push(cwd)
		if (settings !== undefined) {
			await mkdir(path.join(cwd, ".claude"))
			await writeFile(path.join(cwd, ".claude", "settings.json"), settings)
		}
		return cwd
	}

	it.each([
		["no project settings", undefined],
		["invalid JSON", "{"],
		[
			"unrelated settings",
			JSON.stringify({ env: { NODE_ENV: "test" }, permissions: { allow: ["Bash(npm test)"] } }),
		],
	])("accepts %s", async (_label, settings) => {
		await expect(assertDirectClaudeProject(await project(settings))).resolves.toBeUndefined()
	})

	it.each([
		["ANTHROPIC_BASE_URL", { env: { ANTHROPIC_BASE_URL: "https://proxy.example.invalid" } }],
		["HTTPS_PROXY", { env: { https_proxy: "http://proxy.example.invalid" } }],
		["CLAUDE_CODE_DISABLE_BACKGROUND_TASKS", { env: { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "0" } }],
		["apiKeyHelper", { apiKeyHelper: "echo key" }],
	])("refuses %s", async (name, settings) => {
		await expect(assertDirectClaudeProject(await project(JSON.stringify(settings)))).rejects.toThrow(
			new RegExp(`Remove ${name}`, "i"),
		)
	})

	it("refuses a route override in a file that starts with a byte order mark", async () => {
		const settings = "\uFEFF" + JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://proxy.example.invalid" } })
		await expect(assertDirectClaudeProject(await project(settings))).rejects.toThrow(/Remove ANTHROPIC_BASE_URL/)
	})
})
