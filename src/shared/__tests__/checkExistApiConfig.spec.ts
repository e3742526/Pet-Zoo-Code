// npx vitest run src/shared/__tests__/checkExistApiConfig.spec.ts

import {
	isSecretStateKey,
	providerIdentifiers,
	retiredProviderIdentifiers,
	type ProviderSettings,
} from "@roo-code/types"

import { checkExistKey } from "../checkExistApiConfig"

describe("checkExistKey", () => {
	it.each([
		{ key: "test-key", ready: true },
		{ key: undefined, ready: false },
	])("checks the MiMo key in secret storage (ready=$ready)", ({ key, ready }) => {
		expect(isSecretStateKey("mimoApiKey")).toBe(true)
		expect(checkExistKey({ apiProvider: providerIdentifiers.mimo, mimoApiKey: key })).toBe(ready)
	})

	it("should return false for undefined config", () => {
		expect(checkExistKey(undefined)).toBe(false)
	})

	it("should return false for empty config", () => {
		const config: ProviderSettings = {}
		expect(checkExistKey(config)).toBe(false)
	})

	it("should return true when one key is defined", () => {
		const config: ProviderSettings = {
			apiKey: "test-key",
		}
		expect(checkExistKey(config)).toBe(true)
	})

	it("should return true when multiple keys are defined", () => {
		const config: ProviderSettings = {
			apiKey: "test-key",
			openRouterApiKey: "openrouter-key",
		}
		expect(checkExistKey(config)).toBe(true)
	})

	it("should return true when only non-key fields are undefined", () => {
		const config: ProviderSettings = {
			apiKey: "test-key",
			apiProvider: undefined,
			anthropicBaseUrl: undefined,
			modelMaxThinkingTokens: undefined,
		}
		expect(checkExistKey(config)).toBe(true)
	})

	it("should return false when all key fields are undefined", () => {
		const config: ProviderSettings = {
			apiKey: undefined,
			openRouterApiKey: undefined,
			awsRegion: undefined,
			vertexProjectId: undefined,
			openAiApiKey: undefined,
			ollamaModelId: undefined,
			lmStudioModelId: undefined,
			geminiApiKey: undefined,
			openAiNativeApiKey: undefined,
			deepSeekApiKey: undefined,
			moonshotApiKey: undefined,
			mistralApiKey: undefined,
			vsCodeLmModelSelector: undefined,
			requestyApiKey: undefined,
		}
		expect(checkExistKey(config)).toBe(false)
	})

	it("should return true for fake-ai provider without API key", () => {
		const config: ProviderSettings = {
			apiProvider: providerIdentifiers.fakeAi,
		}
		expect(checkExistKey(config)).toBe(true)
	})

	it("recognizes keyless providers through their canonical identifiers", () => {
		expect(checkExistKey({ apiProvider: providerIdentifiers.fakeAi })).toBe(true)
	})

	it("should return true for openai-codex provider without API key", () => {
		const config: ProviderSettings = {
			apiProvider: providerIdentifiers.openaiCodex,
		}
		expect(checkExistKey(config)).toBe(true)
	})

	it("should return true for qwen-code provider without API key", () => {
		const config: ProviderSettings = {
			apiProvider: providerIdentifiers.qwenCode,
		}
		expect(checkExistKey(config)).toBe(true)
	})

	it("should return false for roo provider without API key", () => {
		const config: ProviderSettings = {
			apiProvider: retiredProviderIdentifiers.roo,
		}
		expect(checkExistKey(config)).toBe(false)
	})

	it("should return true for kimi-code provider with OAuth auth method", () => {
		const config: ProviderSettings = {
			apiProvider: providerIdentifiers.kimiCode,
			kimiCodeAuthMethod: "oauth",
		}
		expect(checkExistKey(config)).toBe(true)
	})

	it("recognizes OAuth authentication through the canonical Kimi Code identifier", () => {
		expect(checkExistKey({ apiProvider: providerIdentifiers.kimiCode, kimiCodeAuthMethod: "oauth" })).toBe(true)
	})

	it("should return true for kimi-code provider without auth method (defaults to OAuth)", () => {
		const config: ProviderSettings = {
			apiProvider: providerIdentifiers.kimiCode,
		}
		expect(checkExistKey(config)).toBe(true)
	})

	it("should return true for kimi-code provider with api-key auth and key present", () => {
		const config: ProviderSettings = {
			apiProvider: providerIdentifiers.kimiCode,
			kimiCodeAuthMethod: "api-key",
			kimiCodeApiKey: "test-key",
		}
		expect(checkExistKey(config)).toBe(true)
	})

	it("should return false for kimi-code provider with api-key auth but no key", () => {
		const config: ProviderSettings = {
			apiProvider: providerIdentifiers.kimiCode,
			kimiCodeAuthMethod: "api-key",
		}
		expect(checkExistKey(config)).toBe(false)
	})

	it("treats a retired Zoo Gateway profile as unavailable even with other provider credentials", () => {
		expect(checkExistKey({ apiProvider: retiredProviderIdentifiers.zooGateway, apiKey: "unused" })).toBe(false)
	})
})
