import type { ModelInfo } from "@roo-code/types"

/** Match the editing tools of the direct providers without changing the cached catalog. */
export function applyRouterToolPreferences(modelId: string, info: ModelInfo): ModelInfo {
	const family = modelId.toLowerCase()
	let preferred: string
	if (family.startsWith("openai/")) preferred = "apply_patch"
	else if (family.startsWith("google/gemini-")) preferred = "edit"
	else if (family.startsWith("x-ai/grok-") || family.startsWith("xai/grok-")) preferred = "search_replace"
	else return info

	const excluded = new Set(info.excludedTools)
	excluded.add("apply_diff")
	if (preferred === "apply_patch") excluded.add("write_to_file")
	const included = new Set(info.includedTools)
	if (!excluded.has(preferred)) included.add(preferred)
	return { ...info, excludedTools: [...excluded], includedTools: [...included] }
}
