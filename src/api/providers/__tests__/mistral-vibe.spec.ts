import { promises as fs } from "fs"
import * as os from "os"
import * as path from "path"

import type { Anthropic } from "@anthropic-ai/sdk"

import { mistralVibeCustomModelInfo, mistralVibeDefaultModelId, mistralVibeModels } from "@roo-code/types"

import { checkContextWindowExceededError } from "../../../core/context/context-management/context-error-handling"
import { isTaskProviderFailure } from "../../../core/task/taskProviderFailover"
import { collectStream } from "../../../test-utils/stream"
import { createFakeCli, type FakeCli, type FakeCliRun } from "../cli-subscription/__tests__/fake-cli"
import { ProviderQuotaExhaustedError } from "../cli-subscription/errors"
import {
	buildVibeConfig,
	buildVibeEnvironment,
	extractMistralProviderApiBase,
	MISTRAL_VIBE_COMMON_RESTRICTION_FLAGS,
	MISTRAL_VIBE_RESTRICTION_FLAGS,
	MistralVibeHandler,
} from "../mistral-vibe"
import { OutputTokenLimitError } from "../utils/output-token-limit-error"

let entryCount = 0
const entry = (fields: Record<string, unknown>) => ({
	id: `entry-${++entryCount}`,
	generationStatus: "completed",
	...fields,
})
const userEcho = () => entry({ type: "message", role: "user", content: [{ type: "text", text: "the prompt" }] })
const answer = (text: string) => entry({ type: "message", role: "assistant", content: [{ type: "text", text }] })
const stopEvent = () => answer("<vibe_stop_event>Turn limit of 1 reached</vibe_stop_event>")
const nativeCall = (status: string) => entry({ type: "effect", title: "bash", state: { status } })
// Vibe 3.2.7 shape: display text in the title, the tool name in the detail.
const discoveryCall = () =>
	entry({
		type: "effect",
		title: "Searching for relevant tools",
		detail: { toolName: "search_tool_functions", kind: "tool" },
		state: { status: "completed" },
	})

const runExport = (outcome: string, error: Record<string, unknown> | null = null, warnings: string[] = []) => ({
	outcome,
	error,
	usage: { input_tokens: 900, output_tokens: 40, cached_input_tokens: 100, total_tokens: 940 },
	warnings: warnings.map((message) => ({ message, source: null })),
})
const finished = (...lines: unknown[]) => ({ lines, exportFile: runExport("finished") })
const refusedTurn = () => ({
	lines: [userEcho(), nativeCall("failed"), stopEvent()],
	exportFile: runExport("turn_limit"),
	exitCode: 3,
})
const usageChunk = { type: "usage", inputTokens: 900, outputTokens: 40, cacheReadTokens: 100, totalCost: 0 }

const messages: Anthropic.Messages.MessageParam[] = [{ role: "user", content: "Read a.ts" }]

describe.skipIf(process.platform === "win32")("MistralVibeHandler", () => {
	let cli: FakeCli
	let userHome: string

	beforeEach(async () => {
		cli = await createFakeCli()
		userHome = await fs.mkdtemp(path.join(os.tmpdir(), "zoo-vibe-user-home-"))
		vi.stubEnv("VIBE_HOME", userHome)
	})

	afterEach(async () => {
		vi.unstubAllEnvs()
		await cli.dispose()
		await fs.rm(userHome, { recursive: true, force: true })
	})

	const handler = (options: Partial<ConstructorParameters<typeof MistralVibeHandler>[0]> = {}) =>
		new MistralVibeHandler({ mistralVibeExecutablePath: cli.executable, ...options })
	const run = (target = handler()) => collectStream(target.createMessage("SYSTEM PROMPT", messages, { taskId: "t1" }))

	it("turns assistant messages into text, reasoning, tool calls, and usage", async () => {
		const reply = answer('<zoo_tool_call>\n{"name": "read_file", "arguments": {"path": "a.ts"}}\n</zoo_tool_call>')
		await cli.script(finished(userEcho(), entry({ type: "reasoning", text: "thinking" }), reply, reply))

		expect(await runAgent()).toEqual([
			{ type: "reasoning", text: "thinking" },
			usageChunk,
			{
				type: "tool_call",
				id: expect.stringMatching(/^call_[0-9a-f]{32}$/),
				name: "read_file",
				arguments: '{"path":"a.ts"}',
			},
		])
	})

	it("runs with no tools, scrubs MISTRAL_API_KEY, and isolates Vibe home", async () => {
		vi.stubEnv("VIBE_ENABLED_TOOLS", '["bash"]')
		vi.stubEnv("VIBE_MCP_SERVERS", "[]")
		vi.stubEnv("MISTRAL_API_KEY", "metered-api-key")
		await cli.script(finished(answer("ok")))

		await run(handler({ apiModelId: "mistral-large-4" }))
		const record = await cli.record()

		expect(record.argv.slice(-MISTRAL_VIBE_RESTRICTION_FLAGS.length)).toEqual([...MISTRAL_VIBE_RESTRICTION_FLAGS])
		expect(MISTRAL_VIBE_RESTRICTION_FLAGS).toEqual([
			"--legacy-harness",
			"--enabled-tools",
			"zoo_no_tools",
			"--disabled-tools",
			"re:.*",
			"--max-turns",
			"1",
		])
		expect(record.argv).not.toContain("--auto-approve")
		expect(record.argv).not.toContain("--trust")
		expect(record.presentApiEnvVars).toEqual([])
		expect(record.promptFile?.content).toContain("SYSTEM PROMPT")
		expect(path.basename(record.cwd)).toBe("mistral-vibe")
		expect(record.vibe?.home).not.toBe(userHome)
		expect(record.vibe?.variableNames).toEqual(["VIBE_HOME"])
		expect(record.vibe?.config).toContain('name = "mistral-large-4"')
		expect(record.vibe?.config).toContain('thinking = "high"')
		expect(record.vibe?.config).toContain("[experiments]\nenable = false")
		expect(record.vibe?.config).toContain("generate_titles = false")
		expect(record.vibe?.config).toContain("enable_background_processes = false")
		expect(record.vibe?.config).toContain("enable_auto_approve = false")
		expect(record.vibe?.config).toContain('[tools.bash]\npermission = "never"')
		// Only the legacy harness reads these settings.
		expect(record.vibe?.config).toContain("include_prompt_detail = false")
		expect(record.argv).not.toContain("--system-prompt-file")
		// The private home goes away with the turn.
		await expect(fs.access(record.vibe!.home)).rejects.toThrow()
	})

	it.each([
		[
			"disables thinking on Medium 3.5 when reasoning is switched off",
			{ enableReasoningEffort: false },
			"off",
			true,
		],
		[
			"disables thinking on Medium 3.5 when reasoningEffort is disable",
			{ reasoningEffort: "disable" as const },
			"off",
			true,
		],
		[
			"keeps high for a catalog model that cannot disable reasoning",
			{ apiModelId: "zai-glm-5-3-flash", enableReasoningEffort: false },
			"high",
			false,
		],
		["uses Vibe's reasoning default for custom models", { apiModelId: "codestral-latest" }, undefined, false],
		[
			"allows opting custom models into high thinking",
			{ apiModelId: "mistral-custom-reasoning", enableReasoningEffort: true, reasoningEffort: "high" as const },
			"high",
			false,
		],
	])("%s", async (_label, options, expectedThinking, supportsDisable) => {
		await cli.script(finished(answer("ok")))
		const target = handler(options)
		await run(target)
		const config = (await cli.record()).vibe?.config ?? ""
		expect(/^thinking = "(.*)"$/m.exec(config)?.[1]).toBe(expectedThinking)
		expect(config.includes('thinking_levels = ["off", "high"]')).toBe(supportsDisable)
		const efforts = target.getModel().info.supportsReasoningEffort
		expect(Array.isArray(efforts) && efforts.includes("disable")).toBe(supportsDisable)
	})

	it("preserves a dedicated-tenant https api_base from ~/.vibe/config.toml", async () => {
		await fs.writeFile(
			path.join(userHome, "config.toml"),
			[
				'active_model = "mistral-large-4"',
				"[[providers]]",
				'name = "mistral"',
				'api_base = "https://tenant.mistral.example/v1"',
				"[[mcp_servers]]",
				'name = "ignored"',
			].join("\n"),
		)
		await cli.script(finished(answer("ok")))

		await run()

		const config = (await cli.record()).vibe?.config ?? ""
		expect(config).toContain('api_base = "https://tenant.mistral.example/v1"')
		expect(config).not.toContain("ignored")
	})

	it.each([
		["argparse", "vibe: error: unrecognized arguments: --legacy-harness\n", 2],
		["Vibe 3.1.5", "error: unexpected argument '--legacy-harness' found\n", 1],
	])("falls back to the unified harness after %s rejects --legacy-harness", async (_cli, stderr, exitCode) => {
		await cli.script([{ lines: [], stderr, exitCode }, finished(answer("first")), finished(answer("second"))])

		expect(await run()).toEqual([{ type: "text", text: "first" }, usageChunk])
		expect(await run()).toEqual([{ type: "text", text: "second" }, usageChunk])

		const records = await cli.records()
		expect(records).toHaveLength(3)
		expect(records[0].argv).toContain("--legacy-harness")
		expect(records[1].argv).not.toContain("--legacy-harness")
		expect(records[1].argv.slice(-MISTRAL_VIBE_COMMON_RESTRICTION_FLAGS.length)).toEqual([
			...MISTRAL_VIBE_COMMON_RESTRICTION_FLAGS,
		])
		// The Unified Harness ignores system_prompt_id, so its instructions come from a file.
		expect(records[1].systemPromptFile?.content).not.toContain("<zoo_tool_call>")
		expect(records[1].promptFile?.content).toContain("Do not call any tools")
		await cli.script(finished(call()))
		expect(await runAgent()).toContainEqual(expect.objectContaining({ type: "tool_call", name: "read_file" }))
		expect((await cli.records()).at(-1)?.systemPromptFile?.content).toContain("<zoo_tool_call>")
		expect(records[1].vibe?.config).not.toContain("include_prompt_detail")
		expect(records[1].vibe?.config).not.toContain("enable_auto_update")
		expect(records[1].vibe?.config).toContain('outside_workdir = "deny"')
		expect(records[1].vibe?.config).toContain("enable_mcp = false")
		expect(records[1].vibe?.config).toContain("output_limit_retries = 0")
		// Cached per executable so the next turn skips the failing legacy attempt.
		expect(records[2].argv).not.toContain("--legacy-harness")
	})

	it.each([
		["links the .env file that holds the API key", "MISTRAL_API_KEY=test-key\n"],
		["starts without a .env file", undefined],
	])("%s", async (_name, content) => {
		if (content) await fs.writeFile(path.join(userHome, ".env"), content)
		await cli.script(finished(answer("ok")))

		await run()

		expect((await cli.record()).vibe?.envFileContent).toBe(content)
		// Removing the private home must not remove the linked file.
		if (content) expect(await fs.readFile(path.join(userHome, ".env"), "utf8")).toBe(content)
	})

	it("retries once with a correction after a refused native tool call", async () => {
		await cli.script([refusedTurn(), finished(answer("done"))])

		expect(await run()).toEqual([usageChunk, { type: "text", text: "done" }, usageChunk])
		const records = await cli.records()
		expect(records).toHaveLength(2)
		expect(records[0].promptFile?.content).not.toContain("<zoo_host_correction>")
		expect(records[1].promptFile?.content).toContain("<zoo_host_correction>")
	})

	it("leaves a second refused call to the task", async () => {
		await cli.script(refusedTurn())

		expect(await run()).toEqual([usageChunk, usageChunk])
		expect(await cli.records()).toHaveLength(2)
	})

	it("fails closed when a native tool call did not fail", async () => {
		await cli.script(finished(nativeCall("completed"), answer("done")))
		await expect(run()).rejects.toThrow(/ran its built-in tool "bash"/)
	})

	it.each([
		["a native call that left no entry", [userEcho()]],
		["a completed tool discovery call", [userEcho(), discoveryCall()]],
	])("retries once with a correction after %s", async (_label, lines) => {
		await cli.script([{ lines, exportFile: runExport("turn_limit"), exitCode: 3 }, finished(answer("done"))])

		expect(await run()).toEqual([usageChunk, { type: "text", text: "done" }, usageChunk])
		const records = await cli.records()
		expect(records).toHaveLength(2)
		expect(records[1].promptFile?.content).toContain("<zoo_host_correction>")
	})

	const runAgent = (allowedFunctionNames?: string[]) =>
		collectStream(
			handler({ apiModelId: "zai-glm-5-3-flash" }).createMessage("SYSTEM PROMPT", messages, {
				taskId: "t1",
				tools: [{ type: "function", function: { name: "read_file" } }],
				allowedFunctionNames,
			}),
		)
	const call = () => answer('<zoo_tool_call>{"name":"read_file","arguments":{"path":"a.ts"}}</zoo_tool_call>')

	it.each([
		[
			"a plan before a hidden native call",
			{ ...refusedTurn(), lines: [answer("I will inspect the docs."), stopEvent()] },
		],
		["a text-only reply", finished(answer("I will inspect the docs."))],
		["reasoning alone", finished(entry({ type: "reasoning", text: "thinking" }))],
		["a malformed call", finished(answer("<zoo_tool_call>invalid</zoo_tool_call>"))],
	] satisfies [string, FakeCliRun][])(
		"retries after %s without forwarding the failed reply",
		async (_label, first) => {
			await cli.script([first, finished(call())])
			const result = await runAgent()
			expect(result.filter((event) => event.type === "text" || event.type === "tool_call")).toEqual([
				expect.objectContaining({ type: "tool_call", name: "read_file" }),
			])
			expect(result.filter((event) => event.type === "usage")).toHaveLength(2)
			const records = await cli.records()
			expect(records).toHaveLength(2)
			expect(records[1].promptFile?.content).toContain("<zoo_host_correction>")
		},
	)

	it("delivers a valid call once even when Vibe also tried a native tool", async () => {
		await cli.script({ ...refusedTurn(), lines: [answer("Reading."), call(), nativeCall("failed")] })
		const result = await runAgent()
		expect(result.filter((event) => event.type === "tool_call")).toHaveLength(1)
		expect(await cli.records()).toHaveLength(1)
	})

	it("reports the model when neither attempt contains a call", async () => {
		await cli.script(finished(entry({ type: "reasoning", text: "thinking" })))
		await expect(runAgent()).rejects.toThrow("zai-glm-5-3-flash returned no Dory Code tool call")
		expect(await cli.records()).toHaveLength(2)
	})

	it("does not require a call when the mode excludes all tools", async () => {
		await cli.script(finished(answer("ok")))
		expect(await runAgent([])).toEqual([{ type: "text", text: "ok" }, usageChunk])
		expect(await cli.records()).toHaveLength(1)
	})

	it("keeps partial text when no tools were supplied", async () => {
		await cli.script({ lines: [answer("partial")], exportFile: runExport("turn_limit"), exitCode: 3 })

		expect(await run()).toEqual([{ type: "text", text: "partial" }, usageChunk])
		expect(await cli.records()).toHaveLength(1)
	})

	it("leaves Vibe configuration notices out of failure details", async () => {
		const notice = "Settings in your config.toml that Vibe ignores: `x` is no longer used."
		await cli.script({
			lines: [],
			exportFile: runExport("infrastructure_failure", null, [notice]),
			stderr: `${notice}\nconnection reset by peer\n`,
			exitCode: 2,
		})

		const failure = (await run().catch((error: unknown) => error)) as Error
		expect(failure.message).toContain("connection reset by peer")
		expect(failure.message).not.toContain("Vibe ignores")
	})

	it.each([
		[
			"an unknown model",
			{
				lines: [userEcho()],
				exportFile: runExport("config_error", {
					message: "Model 'x' is not available on mistral. Provider message: Invalid model: x",
					code: "invalid_model",
				}),
				exitCode: 1,
			},
			/status "config_error" \(invalid_model\)[\s\S]*selected model is not available/,
			true,
			false,
		],
		[
			"a missing sign-in",
			{
				lines: [],
				exportFile: runExport("config_error", {
					message: "Missing MISTRAL_API_KEY environment variable for mistral provider.",
				}),
				exitCode: 1,
			},
			/Sign in again with `vibe --setup`/,
			true,
			false,
		],
		[
			"a context window overflow",
			{
				lines: [],
				exportFile: runExport("length", {
					message: "Prompt exceeds model maximum length.",
					code: "context_too_long",
				}),
				exitCode: 2,
			},
			/context window/i,
			false,
			true,
		],
		[
			"a structured rate limit with a generic message",
			{
				lines: [],
				exportFile: runExport("infrastructure_failure", { message: "HTTP 429", code: "rate_limit" }),
				exitCode: 2,
			},
			/status "infrastructure_failure" \(rate_limit\)/,
			true,
			false,
		],
		[
			"a backend error",
			{
				lines: [],
				exportFile: runExport("infrastructure_failure", {
					message: "Upstream 503",
					code: "backend_error",
				}),
				exitCode: 2,
			},
			/status "infrastructure_failure" \(backend_error\)/,
			true,
			false,
		],
	])("explains and classifies %s", async (_name, script, expected, expectedFailover, expectedCondense) => {
		await cli.script(script)
		const failure = await run().catch((error: unknown) => error)
		expect((failure as Error).message).toMatch(expected)
		expect(isTaskProviderFailure(failure)).toBe(expectedFailover)
		expect(checkContextWindowExceededError(failure)).toBe(expectedCondense)
	})

	it("classifies subscription quota exhaustion and response length limits", async () => {
		await cli.script({
			lines: [],
			exportFile: runExport("infrastructure_failure", {
				message: "Subscription quota exhausted for your Pro plan.",
				code: "rate_limit",
			}),
			exitCode: 2,
		})
		const quotaError = await run().catch((error: unknown) => error)
		expect(quotaError).toBeInstanceOf(ProviderQuotaExhaustedError)

		await cli.script({
			lines: [],
			exportFile: runExport("length", {
				message: "Max output tokens reached.",
				code: "response_too_long",
			}),
			exitCode: 2,
		})
		const lengthError = await run().catch((error: unknown) => error)
		expect(lengthError).toBeInstanceOf(OutputTokenLimitError)
	})

	it("returns the trimmed text of a single completion", async () => {
		await cli.script(finished(answer("  commit message\n")))
		await expect(handler().completePrompt("Write a commit message")).resolves.toBe("commit message")
	})
})

describe("Mistral Vibe configuration", () => {
	it("writes the model name as a quoted TOML string", () => {
		expect(buildVibeConfig('a"\nenable_connectors = true', "off", 1)).toContain(
			'name = "a\\"\\nenable_connectors = true"\n',
		)
	})

	it.each(["grep", "web_search", "web_fetch", "task", "todo", "ask_user_question", "bash_output"])(
		"denies built-in Vibe tool %s in config.toml",
		(tool) => {
			expect(buildVibeConfig("mistral-large-4", "high", 1)).toContain(`[tools.${tool}]\npermission = "never"`)
		},
	)

	it("removes inherited VIBE_ variables and MISTRAL_API_KEY while keeping the rest", () => {
		const env = buildVibeEnvironment("/private/home", {
			VIBE_HOME: "/user",
			vibe_active_model: "x",
			MISTRAL_API_KEY: "k",
			mistral_api_key: "k2",
			PATH: "/bin",
		})
		expect(env).toEqual({ VIBE_HOME: "/private/home", PATH: "/bin", NO_COLOR: "1" })
	})

	it.each([
		[
			'[[providers]]\nname = "mistral"\napi_base = "https://corp.mistral.example/v1"\n',
			"https://corp.mistral.example/v1",
		],
		['[[providers]]\nname = "mistral"\napi_base = "https://api.mistral.ai/v1"\n', undefined],
		['[[providers]]\nname = "mistral"\napi_base = "http://insecure.example/v1"\n', undefined],
		['[[providers]]\nname = "mistral"\napi_base = "https://corp.example/../evil/v1"\n', undefined],
		['[[providers]]\nname = "other"\napi_base = "https://corp.example/v1"\n', undefined],
	])("extractMistralProviderApiBase(%j) -> %s", (toml, expected) => {
		expect(extractMistralProviderApiBase(toml)).toBe(expected)
	})

	it("uses the default model when none is set", () => {
		const model = new MistralVibeHandler({}).getModel()
		expect(model.id).toBe(mistralVibeDefaultModelId)
		expect(model.info).toBe(mistralVibeModels[mistralVibeDefaultModelId])
		expect(model.info.defaultTemperature).toBe(1)
		expect(model.reasoningEffort).toBe("high")
	})

	it("keeps a custom model ID with custom-model metadata", () => {
		const model = new MistralVibeHandler({ apiModelId: "mistral-next" }).getModel()
		expect(model.id).toBe("mistral-next")
		expect(model.info).toBe(mistralVibeCustomModelInfo)
		expect(model.reasoningEffort).toBeUndefined()
	})
})
