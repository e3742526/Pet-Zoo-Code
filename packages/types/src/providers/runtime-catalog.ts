import type { ModelInfo } from "../model.js"
import { anthropicModels } from "./anthropic.js"
import { antigravityModels } from "./antigravity.js"
import { openAiNativeModels } from "./openai-native-models.js"
import { openAiCodexModels } from "./openai-codex.js"
import { xaiModels } from "./xai.js"

const prefixes = { claude: "claude-", codex: "gpt-", agy: "gemini-", grok: "grok-" } as const
type Adapter = keyof typeof prefixes
type Row = { id: string; adapter: Adapter; context: number; window: number; output?: number | null }

function decodeCatalog(text: string): Row[] {
	if (!text || text.length > 262144) return []
	try {
		const { schema, models } = JSON.parse(text)
		if (schema !== 1 || !Array.isArray(models) || models.length > 1024) return []
		const rows: Row[] = []
		const seen = new Set<string>()
		for (const item of models) {
			const { id, adapter, context, window, output } = item as Row
			if (
				typeof adapter !== "string" ||
				!Object.hasOwn(prefixes, adapter) ||
				typeof id !== "string" ||
				!id.startsWith(prefixes[adapter]) ||
				!/^[a-z][a-z0-9.-]{1,95}$/.test(id) ||
				seen.has(id) ||
				!Number.isSafeInteger(context) ||
				context > 100000000 ||
				!Number.isSafeInteger(window) ||
				window < 1 ||
				window > context ||
				(output != null && (!Number.isSafeInteger(output) || output < 1 || output > context))
			)
				return []
			rows.push({ id, adapter, context, window, output })
			seen.add(id)
		}
		return rows
	} catch {
		return []
	}
}

// The host and webview have separate copies of these registries. Keep their
// object identities so existing consumers see updates without reimporting.
const additions: Array<() => void> = []
let current = ""

export function applyLocalModels(text: string): string {
	if (text === current) return current
	const rows = decodeCatalog(text)
	const normalized = rows.length ? JSON.stringify({ schema: 1, models: rows }) : ""
	if (normalized === current) return current
	for (const remove of additions.splice(0)) remove()
	for (const { id, adapter, context, window, output } of rows) {
		function add(models: Record<string, ModelInfo>, contextWindow: number, maxTokens?: number | null) {
			if (Object.hasOwn(models, id)) return
			const info: ModelInfo = {
				contextWindow,
				supportsPromptCache: false,
				// Current Claude and GPT models reject a request that sets the temperature. The
				// catalog does not record this, so a model that it adds must not send one.
				...(adapter === "claude" || adapter === "codex" ? { supportsTemperature: false } : {}),
				...(maxTokens ? { maxTokens } : {}),
			}
			models[id] = info
			additions.push(() => {
				if (models[id] === info) delete models[id]
			})
		}
		switch (adapter) {
			case "codex":
				add(openAiNativeModels, context, output)
				add(openAiCodexModels, window, output)
				break
			case "claude":
				add(anthropicModels, context, output)
				break
			case "agy":
				add(antigravityModels, Math.min(window, 1000000), Math.min(output ?? 32768, 32768))
				break
			case "grok":
				add(xaiModels, context, output)
				break
		}
	}
	current = normalized
	return current
}
