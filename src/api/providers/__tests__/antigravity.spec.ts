import * as path from "path"

import type { Anthropic } from "@anthropic-ai/sdk"

import { antigravityDefaultModelId, antigravityDefaultModelInfo, antigravityModels } from "@roo-code/types"

import { checkContextWindowExceededError } from "../../../core/context/context-management/context-error-handling"
import { isTaskProviderFailure } from "../../../core/task/taskProviderFailover"
import { collectStream } from "../../../test-utils/stream"
import { ANTIGRAVITY_RESTRICTION_FLAGS, AntigravityHandler, buildAntigravityEnvironment } from "../antigravity"
import { createFakeCli, type FakeCli } from "../cli-subscription/__tests__/fake-cli"
import { ProviderQuotaExhaustedError } from "../cli-subscription/errors"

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

		const chunks = await collectStream(handler().createMessage("SYSTEM", messages, { taskId: "t1" }))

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
			"--model",
			"claude-sonnet-5-5-high",
			...ANTIGRAVITY_RESTRICTION_FLAGS,
		])
		expect(JSON.parse(record.argv[record.argv.indexOf("--settings") + 1])).toEqual({
			modelProvider: "",
			toolPermission: "request-review",
			allowNonWorkspaceAccess: false,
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
