import type { ModelInfo } from "../model.js"
import { catalog } from "./control-hooks.generated.js"

// Keep the native order, literal keys, capabilities and product budgets. A new
// maintained ID is available offline until a richer native entry replaces it.
export function withCatalog<K extends keyof typeof catalog, N extends Record<string, ModelInfo>>(
	provider: K,
	native: N,
): N & Omit<(typeof catalog)[K], keyof N> {
	const fallback: Record<string, ModelInfo> = catalog[provider]
	return Object.assign({}, native, fallback, native) as N & Omit<(typeof catalog)[K], keyof N>
}
