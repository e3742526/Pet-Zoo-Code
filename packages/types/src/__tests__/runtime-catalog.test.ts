import type { ModelInfo } from "../model.js"
import {
	anthropicModels,
	applyLocalModels,
	openAiNativeModels,
	openAiCodexModels,
	xaiModels,
} from "../providers/index.js"

it("separates provider limits, ignores untrusted fields and preserves native entries", () => {
	const original = openAiCodexModels["gpt-6-astra"]
	const row = { id: "gpt-9-test", adapter: "codex", context: 800, window: 400, output: 80, url: "ignored" }
	const normalized = applyLocalModels(JSON.stringify({ schema: 1, models: [row, { ...row, id: "gpt-6-astra" }] }))
	expect(normalized).not.toContain("ignored")
	expect(openAiNativeModels).toHaveProperty([row.id, "contextWindow"], 800)
	expect(openAiCodexModels).toHaveProperty([row.id, "contextWindow"], 400)
	expect(openAiCodexModels["gpt-6-astra"]).toBe(original)
	applyLocalModels("{")
	expect(openAiCodexModels).not.toHaveProperty(row.id)
})

it.each([
	{ adapter: "claude", id: "claude-test-9", models: () => [anthropicModels], supportsTemperature: false },
	{
		adapter: "codex",
		id: "gpt-9-test",
		models: () => [openAiNativeModels, openAiCodexModels],
		supportsTemperature: false,
	},
	{ adapter: "grok", id: "grok-9-test", models: () => [xaiModels], supportsTemperature: undefined },
])("records whether an added $adapter model accepts a temperature", ({ adapter, id, models, supportsTemperature }) => {
	try {
		applyLocalModels(JSON.stringify({ schema: 1, models: [{ id, adapter, context: 800, window: 400 }] }))
		for (const registry of models()) {
			const info: ModelInfo | undefined = Object.entries(registry).find(([key]) => key === id)?.[1]
			expect(info).toBeDefined()
			expect(info?.supportsTemperature).toBe(supportsTemperature)
		}
	} finally {
		applyLocalModels("")
	}
})
