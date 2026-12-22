import type { ModelInfo } from "../model.js"
import { xaiDefaultModelId, xaiModels } from "../providers/xai.js"

const models: Record<string, ModelInfo> = xaiModels

describe("xAI catalog", () => {
	it("uses an active default model", () => {
		expect(models[xaiDefaultModelId]?.deprecated).toBeUndefined()
	})

	// xAI serves the retired IDs with grok-4.3 and bills them at grok-4.3 rates.
	// https://docs.x.ai/developers/migration/may-15-retirement
	it.each([
		["grok-4.3", undefined],
		["grok-4.20", undefined],
		["grok-4-1-fast-reasoning", true],
		["grok-4-1-fast-non-reasoning", true],
		["grok-4-fast-reasoning", true],
		["grok-4-fast-non-reasoning", true],
		["grok-4-0709", true],
		["grok-3", true],
	])("bills %s at the grok-4.3 rates", (id, deprecated) => {
		expect(models[id]).toMatchObject({
			inputPrice: 1.25,
			outputPrice: 2.5,
			cacheReadsPrice: 0.2,
			longContextPricing: {
				thresholdTokens: 199_999,
				inputPriceMultiplier: 2,
				outputPriceMultiplier: 2,
				cacheReadsPriceMultiplier: 2,
			},
		})
		expect(models[id]?.contextWindow).toBeLessThanOrEqual(1_000_000)
		expect(models[id]?.deprecated).toBe(deprecated)
	})

	it.each(["grok-code-fast-1", "grok-build-0.1", "grok-3-mini"])("marks %s as deprecated", (id) => {
		expect(models[id]?.deprecated).toBe(true)
	})
})
