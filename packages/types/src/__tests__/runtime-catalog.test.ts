import { applyLocalModels, openAiNativeModels, openAiCodexModels } from "../providers/index.js"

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
