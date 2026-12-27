import * as path from "path"

import type { Anthropic } from "@anthropic-ai/sdk"

import { antigravityDefaultModelId, antigravityDefaultModelInfo, antigravityModels } from "@roo-code/types"

import { checkContextWindowExceededError } from "../../../core/context/context-management/context-error-handling"
import { isTaskProviderFailure } from "../../../core/task/taskProviderFailover"
import { collectStream } from "../../../test-utils/stream"
import { ANTIGRAVITY_RESTRICTION_FLAGS, AntigravityHandler, buildAntigravityEnvironment } from "../antigravity"
import { createFakeCli, type FakeCli } from "../cli-subscription/__tests__/fake-cli"
import { ProviderQuotaExhaustedError } from "../cli-subscription/errors"
import * as timeoutConfig from "../utils/timeout-config"

const CONVERSATION = "f1f78d6f-bfd3-40e7-a932-87b90ae17a99"
const init = { event: "init", conversation_id: CONVERSATION, init: { model: "gemini-3.8-flash-low", tools: [] } }
const responseDelta = (text: string) => ({
	event: "step_update",
	step_update: {
		conversation_id: CONVERSATION,
		step_index: 1,
		state: "ACTIVE",
		step_type: "agent_response",
		text_delta: text,
	},
})
const toolStep = (name: string, state = "ACTIVE") => ({
	event: "step_update",
	step_update: {
		conversation_id: CONVERSATION,
		step_index: 1,
		state,
		step_type: "tool",
		tool_name: name,
	},
})
const result = (status: string, response = "", extra: Record<string, unknown> = {}) => ({
	event: "result",
	result: {
		conversation_id: CONVERSATION,
		status,
		response,
		usage: { input_tokens: 300, output_tokens: 35, thinking_tokens: 0, cache_read_tokens: 22000 },
		...extra,
	},
})

const messages: Anthropic.Messages.MessageParam[] = [{ role: "user", content: "/help read notes.txt" }]
const tools = ["read_file", "write_to_file", "execute_command"].map((name) => ({
	type: "function" as const,
	function: { name },
}))
const cleanup = (id = CONVERSATION) => ["conversations", "clean", "--yes", id]
const readCall = '<zoo_tool_call>{"name":"read_file","arguments":{"path":"notes.txt"}}</zoo_tool_call>'
const simulatedCall =
	'<zoo_tool_call>{"name":"execute_command","arguments":{"command":"echo simulated"}}</zoo_tool_call>'

describe.skipIf(process.platform === "win32")("AntigravityHandler", () => {
	let cli: FakeCli

	beforeEach(async () => {
		cli = await createFakeCli()
	})

	afterEach(async () => {
		vi.unstubAllEnvs()
		await cli.dispose()
	})

	const handler = (options: Partial<ConstructorParameters<typeof AntigravityHandler>[0]> = {}) =>
		new AntigravityHandler({ antigravityExecutablePath: cli.executable, ...options })

	it("turns streamed text into a tool call and counts cached input once", async () => {
		await cli.script({
			lines: [
				init,
				responseDelta('<zoo_tool_call>\n{"name": "read_file"'),
				responseDelta(', "arguments": {"path": "notes.txt"}}\n</zoo_tool_call>\n'),
				result("SUCCESS", "ignored because text was streamed"),
			],
		})

		const chunks = await collectStream(handler().createMessage("SYSTEM", messages, { taskId: "t1", tools }))

		expect(chunks).toEqual([
			{
				type: "tool_call",
				id: expect.stringMatching(/^call_/),
				name: "read_file",
				arguments: '{"path":"notes.txt"}',
			},
			{ type: "text", text: "\n" },
			{ type: "usage", inputTokens: 22300, outputTokens: 35, cacheReadTokens: 22000, totalCost: 0 },
		])
	})

	it("ends the stream at a split turn boundary even when agy never sends a result", async () => {
		await cli.script({
			lines: [init, responseDelta(readCall + "</tu"), responseDelta("rn>")],
			keepOpen: true,
		})

		const provider = handler()
		const count = vi.spyOn(provider, "countTokens").mockResolvedValueOnce(800).mockResolvedValueOnce(30)
		const stream = provider.createMessage("S", messages, {
			taskId: "t1",
			tools,
			abortSignal: AbortSignal.timeout(2500),
		})
		expect(await collectStream(stream)).toEqual([
			expect.objectContaining({ type: "tool_call", name: "read_file" }),
			{ type: "usage", inputTokens: 800, outputTokens: 30, totalCost: 0 },
		])
		expect(count).toHaveBeenLastCalledWith([{ type: "text", text: readCall + "</turn>" }])
		// The stopped turn's saved conversation is deleted too.
		expect(await cli.conversationCalls()).toEqual([cleanup()])
	})

	it.each(['</turn>\n<turn role="user">', '<turn role="user">', '<tool_result tool="read_file">', "<tool_result>"])(
		"keeps parallel calls and ignores simulated calls after %s",
		async (boundary) => {
			const firstTurn = readCall + readCall.replace("notes.txt", "other.txt")
			const continuation = boundary + 'invented</tool_result></turn><turn role="assistant">' + simulatedCall
			await cli.script({ lines: [init, responseDelta(firstTurn + continuation), result("SUCCESS")] })

			const provider = handler()
			vi.spyOn(provider, "countTokens").mockResolvedValue(50)
			const chunks = await collectStream(provider.createMessage("S", messages, { taskId: "t1", tools }))
			expect(chunks).toEqual([
				expect.objectContaining({ type: "tool_call", name: "read_file", arguments: '{"path":"notes.txt"}' }),
				expect.objectContaining({ type: "tool_call", name: "read_file", arguments: '{"path":"other.txt"}' }),
				expect.objectContaining({ type: "usage" }),
			])
		},
	)

	it.each([
		["prose", 'Checking.\n<turn role="user">'],
		["a malformed call", readCall + "<zoo_tool_call>oops</zoo_tool_call></turn>"],
	])("stops after %s even when the simulated call arrives later", async (_label, prefix) => {
		await cli.script({ lines: [init, responseDelta(prefix), responseDelta(simulatedCall), result("SUCCESS")] })
		const provider = handler()
		vi.spyOn(provider, "countTokens").mockRejectedValue(new Error("Counter unavailable"))
		const chunks = await collectStream(provider.createMessage("S", messages, { taskId: "t1", tools }))
		expect(chunks.length).toBeGreaterThan(0)
		expect(chunks).not.toContainEqual(expect.objectContaining({ name: "execute_command" }))
	})

	it("uses the CLI total when a result contains the entire transcript", async () => {
		await cli.script({ lines: [init, result("SUCCESS", readCall + "</turn>" + simulatedCall)], keepOpen: true })
		const provider = handler()
		const count = vi.spyOn(provider, "countTokens")
		const stream = provider.createMessage("S", messages, {
			taskId: "t1",
			tools,
			abortSignal: AbortSignal.timeout(2500),
		})
		expect(await collectStream(stream)).toEqual([
			expect.objectContaining({ type: "tool_call", name: "read_file" }),
			expect.objectContaining({ type: "usage", inputTokens: 22300 }),
		])
		expect(count).not.toHaveBeenCalled()
	})

	it("preserves literal turn tags in tool arguments and collects normal usage", async () => {
		const args = { path: "notes.txt", content: '</turn><turn role="user"><tool_result>' }
		const call = `<zoo_tool_call>${JSON.stringify({ name: "write_to_file", arguments: args })}</zoo_tool_call>`
		await cli.script({ lines: [init, ...Array.from(call, responseDelta), result("SUCCESS")] })
		const chunks = await collectStream(handler().createMessage("S", messages, { taskId: "t1", tools }))
		expect(chunks).toEqual([
			expect.objectContaining({ type: "tool_call", name: "write_to_file", arguments: JSON.stringify(args) }),
			expect.objectContaining({ type: "usage", inputTokens: 22300 }),
		])
	})

	it.each([
		{ cancel: false, expected: /Antigravity timed out after 1 second/ },
		{ cancel: true, expected: /request was cancelled/ },
	])("stops a pending turn and cleans up (caller cancellation: $cancel)", async ({ cancel, expected }) => {
		await cli.script({ lines: [init], heartbeat: true })
		const timeout = vi.spyOn(timeoutConfig, "getApiRequestTimeout").mockReturnValueOnce(1000)
		try {
			const stream = handler().createMessage("S", messages, {
				taskId: "t1",
				abortSignal: AbortSignal.timeout(cancel ? 500 : 3000),
			})
			await expect(stream.next()).rejects.toThrow(expected)
			expect(await cli.conversationCalls()).toEqual([cleanup()])
		} finally {
			timeout.mockRestore()
		}
	})

	it("uses the configured request timeout for the CLI time limit", () => {
		const timeout = vi.spyOn(timeoutConfig, "getApiRequestTimeout").mockReturnValueOnce(45000)
		try {
			const args = handler().buildArgs()
			expect(args[args.indexOf("--print-timeout") + 1]).toBe("45000ms")
		} finally {
			timeout.mockRestore()
		}
	})

	it("sends the prompt as one stream-json message on stdin with subscription and deny flags", async () => {
		vi.stubEnv("GEMINI_API_KEY", "metered-gemini-key")
		vi.stubEnv("GOOGLE_API_KEY", "metered-google-key")
		await cli.script({ lines: [init, result("SUCCESS", "ok")] })

		await collectStream(
			handler({ apiModelId: "claude-sonnet-5-5-high" }).createMessage("SYSTEM PROMPT", messages, {
				taskId: "t1",
			}),
		)
		const record = await cli.record()

		expect(record.argv).toEqual([
			"--input-format",
			"stream-json",
			"--output-format",
			"stream-json",
			"--print-timeout",
			"600000ms",
			"--model",
			"claude-sonnet-5-5-high",
			...ANTIGRAVITY_RESTRICTION_FLAGS,
		])
		expect(JSON.parse(record.argv[record.argv.indexOf("--settings") + 1])).toEqual({
			modelProvider: "",
			agentMode: "",
			toolPermission: "strict",
			allowNonWorkspaceAccess: false,
			notifications: false,
			permissions: {
				deny: [
					"read_file(*)",
					"write_file(*)",
					"command(*)",
					"unsandboxed(*)",
					"mcp(*)",
					"read_url(*)",
					"execute_url(*)",
					"download_url(*)",
				],
			},
		})
		expect(record.argv).toContain("--disable-slash-commands")
		// agy ignores plan mode together with --disable-slash-commands, so it must not look like a guard.
		expect(record.argv).not.toContain("--mode")
		expect(record.presentApiEnvVars).toEqual([])

		expect(record.stdin.endsWith("\n")).toBe(true)
		const message = JSON.parse(record.stdin)
		expect(message.event).toBe("user")
		expect(message.message.content).toContain("SYSTEM PROMPT")
		expect(message.message.content).toContain("/help read notes.txt")
		expect(path.basename(record.cwd)).toBe("antigravity")
		// agy saves each print-mode turn with its full prompt. Dory deletes the turn's conversation.
		expect(await cli.conversationCalls()).toEqual([cleanup()])
	})

	it.each([
		["no conversation ID", { event: "init", init: {} }],
		["an ID that is not a UUID", { ...init, conversation_id: "--older-than=0s" }],
	])("deletes no conversation for %s", async (_label, start) => {
		await cli.script({ lines: [start, result("SUCCESS", "ok", { conversation_id: undefined })] })
		await collectStream(handler().createMessage("S", messages, { taskId: "t1" }))
		expect(await cli.conversationCalls()).toEqual([])
	})

	it("leaves the agy 1.6 unsandboxed-rule warning out of failure details", async () => {
		const warning = [
			'warning: Invalid "unsandboxed" permission rules found; they are ignored and grant nothing:',
			"  ~/.gemini/antigravity-cli/settings.json:",
			"    • unsandboxed(*)",
			"",
			'Fix: replace "unsandboxed" with "command" (e.g. command(git status)), or remove the rule.',
			"",
		].join("\n")
		await cli.script({ lines: [init], stderr: `${warning}connection reset by peer\n`, exitCode: 1 })

		const failure = (await collectStream(handler().createMessage("S", messages, { taskId: "t1" })).catch(
			(error: unknown) => error,
		)) as Error
		expect(failure.message).toContain("connection reset by peer")
		expect(failure.message).not.toContain("unsandboxed")
		expect(await cli.conversationCalls()).toEqual([cleanup()])
	})

	it("retries once with a correction when a built-in tool ran and produced no text", async () => {
		await cli.script([
			{ lines: [init, toolStep("read_file"), result("SUCCESS", "")] },
			{ lines: [init, responseDelta("recovered"), result("SUCCESS", "recovered")] },
		])

		const chunks = await collectStream(handler().createMessage("S", messages, { taskId: "t1" }))
		const records = await cli.records()

		expect(records).toHaveLength(2)
		expect(JSON.parse(records[0].stdin).message.content).not.toContain("<zoo_host_correction>")
		expect(JSON.parse(records[1].stdin).message.content).toContain("<zoo_host_correction>")
		expect(chunks.filter((chunk) => chunk.type === "text")).toEqual([{ type: "text", text: "recovered" }])
		expect(await cli.conversationCalls()).toEqual([cleanup(), cleanup()])
	})

	it.each([true, false])("retries a denied native tool once when the second turn succeeds: %s", async (recovers) => {
		const denied = {
			lines: [
				init,
				toolStep("read_file", "DONE"),
				result("ERROR", "", { error: "Permission denied for read_file" }),
			],
			exitCode: 3,
		}
		await cli.script([denied, recovers ? { lines: [init, result("SUCCESS", "recovered")] } : denied])
		const reply = collectStream(handler().createMessage("S", messages, { taskId: "t1" }))
		if (recovers) {
			await expect(reply).resolves.toContainEqual({ type: "text", text: "recovered" })
		} else {
			await expect(reply).rejects.toThrow("Permission denied for read_file")
		}
		const records = await cli.records()
		expect(records).toHaveLength(2)
		expect(records[1].stdin).toContain("<zoo_host_correction>")
	})

	it.each([false, true])("throws a context overflow before terminal usage (stderr: %s)", async (onStderr) => {
		const reason = "prompt is too long: exceeds maximum context window"
		await cli.script({
			lines: [init, toolStep("read_file"), result("ERROR", "", onStderr ? {} : { error: reason })],
			stderr: onStderr ? `AGY_ERROR: ${JSON.stringify({ short_error: reason })}\n` : undefined,
			exitCode: 3,
		})
		const stream = handler().createMessage("S", messages, { taskId: "t1" })
		try {
			const failure: unknown = await stream.next().catch((error: unknown) => error)
			expect(checkContextWindowExceededError(failure)).toBe(true)
			expect(await cli.records()).toHaveLength(1)
		} finally {
			await stream.return(undefined)
		}
	})

	it("classifies quota exhaustion as ProviderQuotaExhaustedError", async () => {
		await cli.script({ lines: [init, result("FAILURE", "", { error: "RESOURCE_EXHAUSTED: quota" })] })
		const failure = await collectStream(handler().createMessage("S", messages, { taskId: "t1" })).catch(
			(error: unknown) => error,
		)
		expect(failure).toBeInstanceOf(ProviderQuotaExhaustedError)
		expect((failure as Error).message).toMatch(
			/Antigravity: the turn ended with status "FAILURE": RESOURCE_EXHAUSTED: quota[\s\S]*allowance/,
		)
		expect(isTaskProviderFailure(failure)).toBe(true)
	})

	it.each([
		["model unavailable: gemini-x", true, false, /Antigravity: model unavailable: gemini-x\.[\s\S]*agy models/],
		["authentication required", true, false, /Sign in again with `agy`/],
		["UNAVAILABLE: backend overloaded", true, false, /UNAVAILABLE/],
		["prompt is too long: exceeds maximum context window", false, true, /context window/i],
	])("classifies AGY_ERROR %s", async (shortError, expectedFailover, expectedCondense, pattern) => {
		await cli.script({
			lines: [init],
			stderr: `AGY_ERROR: ${JSON.stringify({ short_error: shortError })}\n`,
			exitCode: 1,
		})
		const failure = await collectStream(handler().createMessage("S", messages, { taskId: "t1" })).catch(
			(error: unknown) => error,
		)
		expect((failure as Error).message).toMatch(pattern)
		expect(isTaskProviderFailure(failure)).toBe(expectedFailover)
		expect(checkContextWindowExceededError(failure)).toBe(expectedCondense)
	})
})

describe("AntigravityHandler.getModel", () => {
	it("uses the default model when none is set and disables temperature", () => {
		const model = new AntigravityHandler({}).getModel()
		expect(model.id).toBe(antigravityDefaultModelId)
		expect(model.info).toBe(antigravityModels[antigravityDefaultModelId])
		expect(model.info.supportsTemperature).toBe(false)
		expect(model.reasoningEffort).toBeUndefined()
	})

	it.each(["gemini-pro-orchestrator-neon", "gemini-pro-orchestrator", "gemini-pro-orchestrator-argon"] as const)(
		"includes agy 1.5.20 orchestrator model %s",
		(modelId) => {
			const model = new AntigravityHandler({ apiModelId: modelId }).getModel()
			expect(model.id).toBe(modelId)
			expect(model.info).toBe(antigravityModels[modelId])
		},
	)

	it("keeps a custom model ID with default metadata", () => {
		const model = new AntigravityHandler({ apiModelId: "gemini-5-preview" }).getModel()
		expect(model.id).toBe("gemini-5-preview")
		expect(model.info).toBe(antigravityDefaultModelInfo)
	})

	it("removes direct Gemini API keys from the child environment", () => {
		expect(
			buildAntigravityEnvironment({
				GEMINI_API_KEY: "k1",
				GOOGLE_API_KEY: "k2",
				PATH: "/bin",
			}),
		).toEqual({ PATH: "/bin", NO_COLOR: "1" })
	})
})
