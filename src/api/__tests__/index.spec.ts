// npx vitest run src/api/__tests__/index.spec.ts

// Mock vscode first to avoid import errors
vitest.mock("vscode", () => ({
	workspace: {
		getConfiguration: () => ({
			get: (_key: string, defaultValue?: unknown) => defaultValue,
		}),
	},
}))

// Replace handlers with inert classes (no-op constructors) that keep the real prototype
// chain, so tests exercise routing and can still inspect methods such as fetchModels.
const { inertClass } = vitest.hoisted(() => ({
	inertClass: (actual: unknown): unknown => {
		if (typeof actual !== "function" || !actual.prototype) {
			return actual
		}
		const Inert = class {
			constructor(readonly options: unknown) {}
		}
		Object.setPrototypeOf(Inert.prototype, actual.prototype)
		return Inert
	},
}))

vitest.mock("../providers", async () => {
	const providers = await vitest.importActual<Record<string, unknown>>("../providers")

	return Object.fromEntries(Object.entries(providers).map(([name, actual]) => [name, inertClass(actual)]))
})

vitest.mock("../providers/native-ollama", async () => {
	const actual = await vitest.importActual<typeof import("../providers/native-ollama")>("../providers/native-ollama")

	return { NativeOllamaHandler: inertClass(actual.NativeOllamaHandler) }
})

import {
	dynamicProviders,
	localProviders,
	providerIdentifiers,
	retiredProviderIdentifiers,
	type ProviderName,
	type ProviderNameWithRetired,
} from "@roo-code/types"

import type { RouterName } from "../../shared/api"

import { buildApiHandler, disposeApiHandler, type ApiHandler } from "../index"
import {
	AnthropicHandler,
	AnthropicVertexHandler,
	AwsBedrockHandler,
	BasetenHandler,
	DeepSeekHandler,
	FakeAIHandler,
	FireworksHandler,
	FriendliHandler,
	GeminiHandler,
	KenariHandler,
	KimiCodeHandler,
	LiteLLMHandler,
	LmStudioHandler,
	MiniMaxHandler,
	MimoHandler,
	MistralHandler,
	MoonshotHandler,
	NanoGptHandler,
	OpenAiCodexHandler,
	OpenAiHandler,
	OpenAiNativeHandler,
	OpencodeGoHandler,
	OpenRouterHandler,
	PoeHandler,
	QwenCodeHandler,
	MuseCodeHandler,
	AntigravityHandler,
	MistralVibeHandler,
	RequestyHandler,
	SambaNovaHandler,
	UnboundHandler,
	VercelAiGatewayHandler,
	VertexHandler,
	VsCodeLmHandler,
	GitHubCopilotHandler,
	XAIHandler,
	ZAiHandler,
} from "../providers"
import { NativeOllamaHandler } from "../providers/native-ollama"

type HandlerConstructor = new (...args: never[]) => object

const expectedHandlers = {
	[providerIdentifiers.anthropic]: AnthropicHandler,
	[providerIdentifiers.openrouter]: OpenRouterHandler,
	[providerIdentifiers.bedrock]: AwsBedrockHandler,
	[providerIdentifiers.openai]: OpenAiHandler,
	[providerIdentifiers.ollama]: NativeOllamaHandler,
	[providerIdentifiers.lmstudio]: LmStudioHandler,
	[providerIdentifiers.gemini]: GeminiHandler,
	[providerIdentifiers.openaiCodex]: OpenAiCodexHandler,
	[providerIdentifiers.openaiNative]: OpenAiNativeHandler,
	[providerIdentifiers.deepseek]: DeepSeekHandler,
	[providerIdentifiers.qwenCode]: QwenCodeHandler,
	[providerIdentifiers.museCode]: MuseCodeHandler,
	[providerIdentifiers.antigravity]: AntigravityHandler,
	[providerIdentifiers.mistralVibe]: MistralVibeHandler,
	[providerIdentifiers.moonshot]: MoonshotHandler,
	[providerIdentifiers.kimiCode]: KimiCodeHandler,
	[providerIdentifiers.vscodeLm]: VsCodeLmHandler,
	[providerIdentifiers.githubCopilot]: GitHubCopilotHandler,
	[providerIdentifiers.mistral]: MistralHandler,
	[providerIdentifiers.requesty]: RequestyHandler,
	[providerIdentifiers.unbound]: UnboundHandler,
	[providerIdentifiers.fakeAi]: FakeAIHandler,
	[providerIdentifiers.xai]: XAIHandler,
	[providerIdentifiers.litellm]: LiteLLMHandler,
	[providerIdentifiers.sambanova]: SambaNovaHandler,
	[providerIdentifiers.mimo]: MimoHandler,
	[providerIdentifiers.zai]: ZAiHandler,
	[providerIdentifiers.fireworks]: FireworksHandler,
	[providerIdentifiers.friendli]: FriendliHandler,
	[providerIdentifiers.vercelAiGateway]: VercelAiGatewayHandler,
	[providerIdentifiers.opencodeGo]: OpencodeGoHandler,
	[providerIdentifiers.kenari]: KenariHandler,
	[providerIdentifiers.nanogpt]: NanoGptHandler,
	[providerIdentifiers.minimax]: MiniMaxHandler,
	[providerIdentifiers.baseten]: BasetenHandler,
	[providerIdentifiers.poe]: PoeHandler,
} satisfies Record<
	Exclude<ProviderName, typeof providerIdentifiers.vertex | typeof providerIdentifiers.geminiCli>,
	HandlerConstructor
>

const expectedHandlerEntries = Object.entries(expectedHandlers) as Array<
	[
		Exclude<ProviderName, typeof providerIdentifiers.vertex | typeof providerIdentifiers.geminiCli>,
		HandlerConstructor,
	]
>

describe("disposeApiHandler", () => {
	const baseHandler = () => buildApiHandler({ apiProvider: providerIdentifiers.fakeAi })

	it("calls dispose on a handler that owns resources", () => {
		const dispose = vi.fn()
		const handler: ApiHandler = Object.assign(Object.create(baseHandler()), { dispose })

		disposeApiHandler(handler)

		expect(dispose).toHaveBeenCalledOnce()
	})

	it("ignores handlers without dispose, a non-function dispose, and a missing handler", () => {
		expect(() => disposeApiHandler(undefined)).not.toThrow()
		expect(() => disposeApiHandler(Object.create(baseHandler()))).not.toThrow()
		expect(() => disposeApiHandler(Object.assign(Object.create(baseHandler()), { dispose: true }))).not.toThrow()
	})
})

describe("buildApiHandler", () => {
	it.each(expectedHandlerEntries)("returns the expected handler for %s", (apiProvider, Handler) => {
		const handler = buildApiHandler({ apiProvider })

		expect(handler).toBeInstanceOf(Handler)
	})

	it("keeps the generic VS Code LM provider free of Copilot-specific behavior", () => {
		expect(buildApiHandler({ apiProvider: providerIdentifiers.vscodeLm })).not.toBeInstanceOf(GitHubCopilotHandler)
	})

	it.each([
		[undefined, AnthropicVertexHandler, "claude-sonnet-4-6"],
		["", AnthropicVertexHandler, "claude-sonnet-4-6"],
		["claude-sonnet-4-5@20250929", AnthropicVertexHandler, "claude-sonnet-4-6"],
		["claude-sonnet-5-5", AnthropicVertexHandler, "claude-sonnet-5-5"],
		["gemini-3.8-flash", VertexHandler, "gemini-3.8-flash"],
		["gemini-2.5-pro", VertexHandler, "gemini-3.8-flash"],
	] as const)("routes Vertex model %s and resolves its request model", (apiModelId, Handler, expectedModel) => {
		const handler = buildApiHandler({
			apiProvider: providerIdentifiers.vertex,
			apiModelId,
		})

		expect(handler).toBeInstanceOf(Handler)
		expect(handler.getModel().id).toBe(expectedModel)
	})

	it.each(["gemini-unlisted", "claude-unlisted", "__proto__"])("rejects unknown Vertex model %s", (apiModelId) => {
		expect(() => buildApiHandler({ apiProvider: providerIdentifiers.vertex, apiModelId })).toThrow(
			"Unknown Vertex AI model",
		)
	})

	it.each([undefined, "gemini-3.8-flash"])("rejects a Gemini CLI profile with model %s", (apiModelId) => {
		expect(() => buildApiHandler({ apiProvider: providerIdentifiers.geminiCli, apiModelId })).toThrow(
			"Zoo Code has no Gemini CLI adapter",
		)
	})

	it("preserves the dedicated removal error for the retired Roo provider", () => {
		expect(() =>
			buildApiHandler({
				apiProvider: retiredProviderIdentifiers.roo,
			}),
		).toThrow("Roo Code Router has been removed")
	})

	it("reads the model on a saved Zoo Gateway profile and rejects inference", async () => {
		const modelId = "anthropic/claude-sonnet-4"
		const handler = buildApiHandler({
			apiProvider: retiredProviderIdentifiers.zooGateway,
			zooGatewayModelId: modelId,
		})

		expect(handler.getModel().id).toBe(modelId)
		expect(handler.fetchModels).toBeUndefined()
		expect(() => handler.createMessage("", [])).toThrow("Zoo Gateway has been retired")
		if (!("completePrompt" in handler) || typeof handler.completePrompt !== "function") {
			throw new Error("The retired provider must reject auxiliary prompts too")
		}
		await expect(handler.completePrompt("Summarize this task")).rejects.toThrow("Zoo Gateway has been retired")
	})

	it("rejects other retired providers", () => {
		expect(() =>
			buildApiHandler({
				apiProvider: retiredProviderIdentifiers.cerebras,
			}),
		).toThrow("this provider is no longer supported")
	})

	it("falls back to Anthropic for an unsupported provider value", () => {
		const handler = buildApiHandler({
			apiProvider: "unsupported-provider" as ProviderNameWithRetired,
		})

		expect(handler).toBeInstanceOf(AnthropicHandler)
	})
})

// fetchModels is optional on ApiHandler, so this replaces the old fetcher switch's
// exhaustiveness check: every RouterName must build a handler that implements it.
describe("buildApiHandler model catalog coverage", () => {
	const routerNames: RouterName[] = [...dynamicProviders, ...localProviders]

	it("covers at least one router", () => {
		expect(routerNames.length).toBeGreaterThan(0)
	})

	it.each(routerNames)("returns a handler implementing fetchModels for %s", (apiProvider) => {
		const handler = buildApiHandler({ apiProvider })

		expect(handler).not.toBeInstanceOf(AnthropicHandler)
		expect(typeof handler.fetchModels).toBe("function")
		expect(typeof handler.getModelCacheScope).toBe("function")
	})

	it("does not expose fetchModels on the default fallback handler", () => {
		const handler = buildApiHandler({
			apiProvider: "unsupported-provider" as ProviderNameWithRetired,
		})

		expect(handler.fetchModels).toBeUndefined()
	})
})
