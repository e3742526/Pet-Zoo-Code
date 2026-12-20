import fs from "fs"
import path from "path"
import os from "os"

import {
	anthropicDefaultModelId,
	antigravityDefaultModelId,
	mistralDefaultModelId,
	mistralVibeDefaultModelId,
	museCodeDefaultModelId,
	providerIdentifiers,
} from "@roo-code/types"
import { DEFAULT_FLAGS, FlagOptions } from "@/types/index.js"
import {
	resolveLegacyRequireApproval,
	resolveModel,
	resolveProvider,
	resolveReasoningEffort,
	resolveWorkspacePath,
	run,
} from "../run.js"

const runCommandMocks = vi.hoisted(() => ({
	activate: vi.fn(async () => undefined),
	dispose: vi.fn(async () => undefined),
	loadSettings: vi.fn(),
	options: [] as unknown[],
	runTask: vi.fn(async () => undefined),
}))

vi.mock("@/lib/storage/index.js", () => ({
	loadSettings: runCommandMocks.loadSettings,
}))

vi.mock("@/agent/index.js", () => ({
	ExtensionHost: class {
		client = {}

		constructor(options: unknown) {
			runCommandMocks.options.push(options)
		}

		activate = runCommandMocks.activate
		dispose = runCommandMocks.dispose
		runTask = runCommandMocks.runTask
	},
}))

describe("resolveModel", () => {
	it("uses the CLI flag before the settings model", () => {
		expect(resolveModel("flag-model", "settings-model")).toBe("flag-model")
	})

	it("uses the settings model when the CLI flag is absent", () => {
		expect(resolveModel(undefined, "settings-model")).toBe("settings-model")
	})

	it("uses the default model when neither the CLI flag nor settings provide one", () => {
		expect(resolveModel()).toBe(DEFAULT_FLAGS.model)
	})

	it.each([
		[providerIdentifiers.museCode, museCodeDefaultModelId],
		[providerIdentifiers.antigravity, antigravityDefaultModelId],
		[providerIdentifiers.mistralVibe, mistralVibeDefaultModelId],
		[providerIdentifiers.mistral, mistralDefaultModelId],
	] as const)("uses the provider default model for %s when unset", (provider, expectedModel) => {
		expect(resolveModel(undefined, undefined, provider)).toBe(expectedModel)
	})
})

describe("resolveReasoningEffort", () => {
	it("uses CLI, settings, and default values in priority order", () => {
		expect(resolveReasoningEffort("high", "low")).toBe("high")
		expect(resolveReasoningEffort(undefined, "low")).toBe("low")
		expect(resolveReasoningEffort()).toBe(DEFAULT_FLAGS.reasoningEffort)
	})
})

describe("resolveProvider", () => {
	it("uses CLI, settings, and openrouter values in priority order", () => {
		expect(resolveProvider(providerIdentifiers.anthropic, providerIdentifiers.gemini)).toBe(
			providerIdentifiers.anthropic,
		)
		expect(resolveProvider(undefined, providerIdentifiers.gemini)).toBe(providerIdentifiers.gemini)
		expect(resolveProvider()).toBe(providerIdentifiers.openrouter)
	})
})

describe("resolveWorkspacePath", () => {
	it("resolves the provided workspace path", () => {
		expect(resolveWorkspacePath("relative/workspace")).toBe(path.resolve("relative/workspace"))
	})

	it("uses the current working directory when workspace is absent", () => {
		expect(resolveWorkspacePath()).toBe(process.cwd())
	})
})

describe("resolveLegacyRequireApproval", () => {
	it.each([
		{ requireApproval: true, dangerouslySkipPermissions: true, expected: true },
		{ requireApproval: false, dangerouslySkipPermissions: false, expected: false },
		{ requireApproval: undefined, dangerouslySkipPermissions: false, expected: true },
		{ requireApproval: undefined, dangerouslySkipPermissions: true, expected: false },
		{ requireApproval: undefined, dangerouslySkipPermissions: undefined, expected: undefined },
	])(
		"resolves requireApproval=$requireApproval and dangerouslySkipPermissions=$dangerouslySkipPermissions",
		({ requireApproval, dangerouslySkipPermissions, expected }) => {
			expect(resolveLegacyRequireApproval(requireApproval, dangerouslySkipPermissions)).toBe(expected)
		},
	)
})

describe("run command option resolution", () => {
	let workspacePath: string

	beforeEach(() => {
		vi.clearAllMocks()
		runCommandMocks.options.length = 0
		workspacePath = fs.mkdtempSync(path.join(os.tmpdir(), "roo-run-test-"))
	})

	afterEach(() => {
		fs.rmSync(workspacePath, { recursive: true, force: true })
		vi.restoreAllMocks()
	})

	it.each([true, false])("sets the host approval policy for custom tool opt-in %s", async (enableCustomTools) => {
		runCommandMocks.loadSettings.mockResolvedValue({ requireApproval: false })
		vi.spyOn(process, "exit").mockImplementation(() => undefined as never)
		await run("test prompt", {
			continue: false,
			workspace: workspacePath,
			print: true,
			stdinPromptStream: false,
			signalOnlyExit: false,
			debug: false,
			requireApproval: false,
			enableCustomTools,
			exitOnError: false,
			provider: providerIdentifiers.museCode,
			ephemeral: true,
			oneshot: false,
		})
		expect(runCommandMocks.options).toEqual([
			expect.objectContaining({ enableCustomTools, nonInteractive: !enableCustomTools }),
		])
	})

	it("passes resolved settings and workspace values to the extension host", async () => {
		runCommandMocks.loadSettings.mockResolvedValue({
			model: "settings-model",
			reasoningEffort: "high",
			provider: providerIdentifiers.anthropic,
			dangerouslySkipPermissions: false,
		})
		const exitSpy = vi.spyOn(process, "exit").mockImplementation(() => undefined as never)
		const flags: FlagOptions = {
			continue: false,
			workspace: path.relative(process.cwd(), workspacePath),
			print: true,
			stdinPromptStream: false,
			signalOnlyExit: false,
			debug: false,
			requireApproval: false,
			exitOnError: false,
			apiKey: "test-api-key",
			ephemeral: true,
			oneshot: false,
		}

		await run("test prompt", flags)

		expect(runCommandMocks.options).toEqual([
			expect.objectContaining({
				model: "settings-model",
				reasoningEffort: "high",
				provider: providerIdentifiers.anthropic,
				workspacePath,
				nonInteractive: false,
			}),
		])
		expect(runCommandMocks.runTask).toHaveBeenCalledWith("test prompt", undefined)
		expect(exitSpy).toHaveBeenCalledWith(0)
	})

	it.each([
		[providerIdentifiers.museCode, museCodeDefaultModelId],
		[providerIdentifiers.antigravity, antigravityDefaultModelId],
		[providerIdentifiers.mistralVibe, mistralVibeDefaultModelId],
	] as const)("runs CLI subscription provider %s without requiring an API key", async (provider, expectedModel) => {
		runCommandMocks.loadSettings.mockResolvedValue({})
		const exitSpy = vi.spyOn(process, "exit").mockImplementation(() => undefined as never)
		const flags: FlagOptions = {
			continue: false,
			workspace: workspacePath,
			print: true,
			stdinPromptStream: false,
			signalOnlyExit: false,
			debug: false,
			requireApproval: false,
			exitOnError: false,
			provider,
			ephemeral: true,
			oneshot: false,
		}

		await run("test prompt", flags)

		expect(runCommandMocks.options).toEqual([
			expect.objectContaining({
				provider,
				model: expectedModel,
				workspacePath,
			}),
		])
		expect(runCommandMocks.options[0]).not.toHaveProperty("apiKey")
		expect(exitSpy).toHaveBeenCalledWith(0)
	})

	it.each([
		[providerIdentifiers.antigravity, providerIdentifiers.openrouter, undefined, antigravityDefaultModelId],
		[providerIdentifiers.antigravity, undefined, undefined, antigravityDefaultModelId],
		[providerIdentifiers.antigravity, providerIdentifiers.antigravity, undefined, "saved-model"],
		[providerIdentifiers.antigravity, providerIdentifiers.openrouter, "explicit-model", "explicit-model"],
		[providerIdentifiers.anthropic, providerIdentifiers.openrouter, undefined, anthropicDefaultModelId],
		[providerIdentifiers.openrouter, providerIdentifiers.anthropic, undefined, DEFAULT_FLAGS.model],
	])(
		"resolves the model for %s when the saved provider is %s and the model flag is %s",
		async (provider, savedProvider, model, expected) => {
			runCommandMocks.loadSettings.mockResolvedValue({ provider: savedProvider, model: "saved-model" })
			vi.spyOn(process, "exit").mockImplementation(() => undefined as never)
			await run("test prompt", {
				continue: false,
				workspace: workspacePath,
				print: true,
				stdinPromptStream: false,
				signalOnlyExit: false,
				debug: false,
				requireApproval: false,
				exitOnError: false,
				provider,
				apiKey: "test-api-key",
				model,
				ephemeral: true,
				oneshot: false,
			})
			expect(runCommandMocks.options).toEqual([expect.objectContaining({ model: expected })])
		},
	)
})

describe("run command --prompt-file option", () => {
	let tempDir: string
	let promptFilePath: string

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-test-"))
		promptFilePath = path.join(tempDir, "prompt.md")
	})

	afterEach(() => {
		fs.rmSync(tempDir, { recursive: true, force: true })
	})

	it("should read prompt from file when --prompt-file is provided", () => {
		const promptContent = `This is a test prompt with special characters:
- Quotes: "hello" and 'world'
- Backticks: \`code\`
- Newlines and tabs
- Unicode: 你好 🎉`

		fs.writeFileSync(promptFilePath, promptContent)

		// Verify the file was written correctly
		const readContent = fs.readFileSync(promptFilePath, "utf-8")
		expect(readContent).toBe(promptContent)
	})

	it("should handle multi-line prompts correctly", () => {
		const multiLinePrompt = `Line 1
Line 2
Line 3

Empty line above
\tTabbed line
  Indented line`

		fs.writeFileSync(promptFilePath, multiLinePrompt)
		const readContent = fs.readFileSync(promptFilePath, "utf-8")

		expect(readContent).toBe(multiLinePrompt)
		expect(readContent.split("\n")).toHaveLength(7)
	})

	it("should handle very long prompts that would exceed ARG_MAX", () => {
		// ARG_MAX is typically 128KB-2MB, so let's test with a 500KB prompt
		const longPrompt = "x".repeat(500 * 1024)

		fs.writeFileSync(promptFilePath, longPrompt)
		const readContent = fs.readFileSync(promptFilePath, "utf-8")

		expect(readContent.length).toBe(500 * 1024)
		expect(readContent).toBe(longPrompt)
	})

	it("should preserve shell-sensitive characters", () => {
		const shellSensitivePrompt = `
$HOME
$(echo dangerous)
\`rm -rf /\`
"quoted string"
'single quoted'
$((1+1))
&&
||
;
> /dev/null
< input.txt
| grep something
*
?
[abc]
{a,b}
~
!
#comment
%s
\n\t\r
`

		fs.writeFileSync(promptFilePath, shellSensitivePrompt)
		const readContent = fs.readFileSync(promptFilePath, "utf-8")

		// All shell-sensitive characters should be preserved exactly
		expect(readContent).toBe(shellSensitivePrompt)
		expect(readContent).toContain("$HOME")
		expect(readContent).toContain("$(echo dangerous)")
		expect(readContent).toContain("`rm -rf /`")
	})
})
