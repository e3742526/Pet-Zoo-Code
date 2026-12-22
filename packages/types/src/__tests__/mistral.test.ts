import type { ModelInfo } from "../model.js"
import { mistralDefaultModelId, mistralModels } from "../providers/mistral.js"

const modelEntries: [string, ModelInfo][] = Object.entries(mistralModels)

describe("mistral registry cache pricing", () => {
	it("covers all eleven catalog entries", () => {
		expect(modelEntries).toHaveLength(11)
	})

	it.each([
		["mistral-5-flash", 0.025],
		["mistral-5-nano", 0.0125],
	] as const)("%s uses its listed cache price", (id, price) => {
		expect(mistralModels[id].cacheReadsPrice).toBe(price)
	})

	it.each(modelEntries.filter(([id]) => !id.startsWith("mistral-5-")))(
		"%s bills cache reads at 10%% of its input price",
		(id, info) => {
			expect(id).toBeTruthy()
			expect(info.inputPrice).toBeGreaterThan(0)
			expect(info.cacheReadsPrice).toBeDefined()
			// Mistral bills cached prompt tokens at 10% of the standard input price.
			expect(info.cacheReadsPrice).toBeCloseTo((info.inputPrice as number) * 0.1, 10)
		},
	)

	it.each(modelEntries)("%s keeps the request-side cache marker off", (id, info) => {
		// Mistral takes no cache_control markers in the request body, so the flag
		// that gates marker insertion stays false even though reads are reported.
		expect(id).toBeTruthy()
		expect(info.supportsPromptCache).toBe(false)
	})
})

describe("mistral model lifecycle", () => {
	it("uses an active default model", () => {
		expect(mistralDefaultModelId).toBe("mistral-large-latest")
		expect(mistralModels[mistralDefaultModelId]).not.toHaveProperty("deprecated")
	})

	it.each([
		"codestral-latest",
		"mistral-medium-latest",
		"magistral-medium-latest",
		"devstral-medium-latest",
		"pixtral-large-latest",
	] as const)("marks %s as deprecated", (id) => {
		expect(mistralModels[id].deprecated).toBe(true)
	})
})
