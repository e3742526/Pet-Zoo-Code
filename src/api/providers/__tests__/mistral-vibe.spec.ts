import { promises as fs } from "fs"
import * as os from "os"
import * as path from "path"

import type { Anthropic } from "@anthropic-ai/sdk"

import { mistralVibeDefaultModelId, mistralVibeDefaultModelInfo, mistralVibeModels } from "@roo-code/types"

import { collectStream } from "../../../test-utils/stream"
import { createFakeCli, type FakeCli } from "../cli-subscription/__tests__/fake-cli"
import {
	buildVibeConfig,
	buildVibeEnvironment,
	MISTRAL_VIBE_RESTRICTION_FLAGS,
	MistralVibeHandler,
} from "../mistral-vibe"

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

const runExport = (outcome: string, error: Record<string, unknown> | null = null) => ({
	outcome,
	error,
	usage: { input_tokens: 900, output_tokens: 40, cached_input_tokens: 100, total_tokens: 940 },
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

		expect(await run()).toEqual([
			{ type: "reasoning", text: "thinking" },
			{
				type: "tool_call",
				id: expect.stringMatching(/^call_[0-9a-f]{32}$/),
				name: "read_file",
				arguments: '{"path":"a.ts"}',
			},
			usageChunk,
		])
	})

	it("runs with no tools, a private prompt file, and an isolated Vibe home", async () => {
		vi.stubEnv("VIBE_ENABLED_TOOLS", '["bash"]')
		vi.stubEnv("VIBE_MCP_SERVERS", "[]")
		await cli.script(finished(answer("ok")))

		await run(handler({ apiModelId: "mistral-large-4" }))
		const record = await cli.record()

		expect(record.argv.slice(-MISTRAL_VIBE_RESTRICTION_FLAGS.length)).toEqual([...MISTRAL_VIBE_RESTRICTION_FLAGS])
		expect(MISTRAL_VIBE_RESTRICTION_FLAGS).toEqual([
			"--legacy-harness",
			"--enabled-tools",
			"zoo_no_tools",
			"--max-turns",
			"1",
		])
		expect(record.argv).not.toContain("--auto-approve")
		expect(record.argv).not.toContain("--trust")
		expect(record.promptFile?.content).toContain("SYSTEM PROMPT")
		expect(path.basename(record.cwd)).toBe("mistral-vibe")
		expect(record.vibe?.home).not.toBe(userHome)
		expect(record.vibe?.variableNames).toEqual(["VIBE_HOME"])
		expect(record.vibe?.config).toContain('name = "mistral-large-4"')
		expect(record.vibe?.config).toContain('thinking = "high"')
		// The private home goes away with the turn.
		await expect(fs.access(record.vibe!.home)).rejects.toThrow()
	})

	it("sends no reasoning setting for a model outside the catalog", async () => {
		await cli.script(finished(answer("ok")))
		await run(handler({ apiModelId: "codestral-latest" }))
		expect((await cli.record()).vibe?.config).toContain('thinking = "off"')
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
		],
		[
			"a turn limit without a refused call",
			{ lines: [answer("partial")], exportFile: runExport("turn_limit"), exitCode: 3 },
			/status "turn_limit"/,
		],
		[
			"a CLI release without the legacy harness",
			{ lines: [], stderr: "vibe: error: unrecognized arguments: --legacy-harness\n", exitCode: 1 },
			/exited \(code 1\) without a result[\s\S]*--legacy-harness/,
		],
	])("explains %s", async (_name, script, expected) => {
		await cli.script(script)
		await expect(run()).rejects.toThrow(expected)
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

	it("removes inherited VIBE_ variables and keeps the rest", () => {
		const env = buildVibeEnvironment("/private/home", {
			VIBE_HOME: "/user",
			vibe_active_model: "x",
			MISTRAL_API_KEY: "k",
			PATH: "/bin",
		})
		expect(env).toEqual({ VIBE_HOME: "/private/home", MISTRAL_API_KEY: "k", PATH: "/bin", NO_COLOR: "1" })
	})

	it("uses the default model when none is set", () => {
		const model = new MistralVibeHandler({}).getModel()
		expect(model.id).toBe(mistralVibeDefaultModelId)
		expect(model.info).toBe(mistralVibeModels[mistralVibeDefaultModelId])
		expect(model.reasoningEffort).toBeUndefined()
	})

	it("keeps a custom model ID with default metadata", () => {
		const model = new MistralVibeHandler({ apiModelId: "mistral-next" }).getModel()
		expect(model.id).toBe("mistral-next")
		expect(model.info).toBe(mistralVibeDefaultModelInfo)
	})
})
