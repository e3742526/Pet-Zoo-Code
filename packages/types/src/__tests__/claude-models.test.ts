import type { ModelInfo } from "../model.js"
import { anthropicDefaultModelId, anthropicModels } from "../providers/anthropic.js"
import {
	BEDROCK_GLOBAL_INFERENCE_MODEL_IDS,
	BEDROCK_THINKING_DISABLE_MODEL_IDS,
	bedrockModels,
} from "../providers/bedrock.js"
import { vertexModels } from "../providers/vertex.js"

const anthropic: Record<string, ModelInfo> = anthropicModels
const bedrock: Record<string, ModelInfo> = bedrockModels
const vertex: Record<string, ModelInfo> = vertexModels

// https://platform.claude.com/docs/en/about-claude/pricing
const currentModels = [
	["claude-opus-5-6", 4, 20, 5, 0.2],
	["claude-sonnet-5-6", 2, 10, 2.5, 0.1],
	["claude-fable-5-2", 8, 40, 10, 0.2],
] as const

describe.each(currentModels)("%s", (id, inputPrice, outputPrice, cacheWritesPrice, cacheReadsPrice) => {
	it.each([
		["Anthropic", anthropic[id]],
		["Vertex AI", vertex[id]],
		["Amazon Bedrock", bedrock[`anthropic.${id}`]],
	])("has the documented limits and prices on %s", (_provider, info) => {
		expect(info).toMatchObject({
			maxTokens: 128_000,
			contextWindow: 1_000_000,
			supportsImages: true,
			supportsPromptCache: true,
			supportsReasoningBinary: true,
			supportsTemperature: false,
			inputPrice,
			outputPrice,
			cacheWritesPrice,
			cacheReadsPrice,
		})
	})

	it("uses global inference on Bedrock and does not accept disabled thinking", () => {
		expect(BEDROCK_GLOBAL_INFERENCE_MODEL_IDS).toContain(`anthropic.${id}`)
		expect(BEDROCK_THINKING_DISABLE_MODEL_IDS).not.toContain(`anthropic.${id}`)
	})
})

describe("1M context prices", () => {
	it.each([
		["Anthropic Sonnet 4.6", anthropic["claude-sonnet-4-6"]],
		["Anthropic Opus 4.6", anthropic["claude-opus-4-6"]],
		["Vertex AI Sonnet 4.6", vertex["claude-sonnet-4-6"]],
		["Vertex AI Opus 4.6", vertex["claude-opus-4-6"]],
		["Vertex AI Opus 4.7", vertex["claude-opus-4-7"]],
		["Vertex AI Opus 4.8", vertex["claude-opus-4-8"]],
		["Bedrock Sonnet 4.6", bedrock["anthropic.claude-sonnet-4-6"]],
		["Bedrock Opus 4.6", bedrock["anthropic.claude-opus-4-6-v1"]],
		["Bedrock Opus 4.7", bedrock["anthropic.claude-opus-4-7"]],
		["Bedrock Opus 4.8", bedrock["anthropic.claude-opus-4-8"]],
	])("%s costs the same with the 1M window", (_name, info) => {
		const tier = info?.tiers?.[0]
		expect(tier?.contextWindow).toBe(1_000_000)
		expect(tier).toMatchObject({
			inputPrice: info?.inputPrice,
			outputPrice: info?.outputPrice,
			cacheWritesPrice: info?.cacheWritesPrice,
			cacheReadsPrice: info?.cacheReadsPrice,
		})
		expect(tier?.cacheWritesPrice1h).toBe(info?.cacheWritesPrice1h)
	})
})

describe("Anthropic model lifecycle", () => {
	it("uses an active default model", () => {
		expect(anthropic[anthropicDefaultModelId]?.deprecated).toBeUndefined()
	})

	it.each([
		"claude-sonnet-4-5",
		"claude-sonnet-4-20250514",
		"claude-opus-4-5-20251101",
		"claude-opus-4-1-20250805",
		"claude-opus-4-20250514",
		"claude-3-7-sonnet-20250219:thinking",
		"claude-3-7-sonnet-20250219",
		"claude-3-5-sonnet-20241022",
		"claude-3-5-haiku-20241022",
		"claude-3-opus-20240229",
		"claude-3-haiku-20240307",
	])("marks %s as deprecated", (id) => {
		expect(anthropic[id]?.deprecated).toBe(true)
	})
})
