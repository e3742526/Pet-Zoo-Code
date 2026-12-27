import { z } from "zod"

import { type ModelInfo, type ModelRecord } from "../model.js"
import { providerIdentifiers } from "../provider-identifiers.js"
import { baseProviderSettingsShape, createModelIdAccessor, createProviderDefinition } from "./common.js"

// https://openrouter.ai/models?order=newest&supported_parameters=tools
export const openRouterDefaultModelId = "anthropic/claude-sonnet-5.6"

export const OPENROUTER_API_BASE_URL = "https://openrouter.ai/api/v1"

export function canSignInToOpenRouter(baseUrl?: string): boolean {
	const configuredUrl = baseUrl?.trim()
	return !configuredUrl || configuredUrl.replace(/\/+$/, "") === OPENROUTER_API_BASE_URL
}

export const openRouterDefaultModelInfo: ModelInfo = {
	maxTokens: 128_000,
	contextWindow: 1_000_000,
	supportsImages: true,
	supportsPromptCache: true,
	supportsReasoningEffort: true,
	supportsTemperature: false,
	inputPrice: 2,
	outputPrice: 10,
	cacheWritesPrice: 2.5,
	cacheReadsPrice: 0.1,
	description: "Claude Sonnet 5.6 supports coding, tool use, and long tasks.",
}

export const OPENROUTER_DEFAULT_PROVIDER_NAME = "[default]"

/** Resolve the selected route consistently while discovery is pending or incomplete. */
export function resolveOpenRouterModelInfo(
	id: string,
	models: ModelRecord | undefined,
	provider: string | undefined,
	endpoints: ModelRecord,
): ModelInfo {
	const model = models && Object.hasOwn(models, id) ? models[id] : undefined
	const endpoint =
		provider && provider !== OPENROUTER_DEFAULT_PROVIDER_NAME && Object.hasOwn(endpoints, provider)
			? endpoints[provider]
			: undefined
	// Endpoint records can omit capabilities provided by the model catalog.
	if (endpoint) return model ? { ...model, ...endpoint } : endpoint
	if (model) return model
	if (id === openRouterDefaultModelId) return openRouterDefaultModelInfo
	// Keep the previous fallback limits without assigning another model's prices.
	return { maxTokens: 8192, contextWindow: 200_000, supportsImages: true, supportsPromptCache: false }
}

export const OPEN_ROUTER_PROMPT_CACHING_MODELS = new Set([
	"anthropic/claude-3-haiku",
	"anthropic/claude-3-haiku:beta",
	"anthropic/claude-3-opus",
	"anthropic/claude-3-opus:beta",
	"anthropic/claude-3-sonnet",
	"anthropic/claude-3-sonnet:beta",
	"anthropic/claude-3.5-haiku",
	"anthropic/claude-3.5-haiku-20241022",
	"anthropic/claude-3.5-haiku-20241022:beta",
	"anthropic/claude-3.5-haiku:beta",
	"anthropic/claude-3.5-sonnet",
	"anthropic/claude-3.5-sonnet-20240620",
	"anthropic/claude-3.5-sonnet-20240620:beta",
	"anthropic/claude-3.5-sonnet:beta",
	"anthropic/claude-3.7-sonnet",
	"anthropic/claude-3.7-sonnet:beta",
	"anthropic/claude-3.7-sonnet:thinking",
	"anthropic/claude-sonnet-4",
	"anthropic/claude-sonnet-4.5",
	"anthropic/claude-sonnet-4.6",
	"anthropic/claude-sonnet-5",
	"anthropic/claude-sonnet-5.5",
	"anthropic/claude-sonnet-5.6",
	"anthropic/claude-opus-4",
	"anthropic/claude-opus-4.1",
	"anthropic/claude-opus-4.5",
	"anthropic/claude-opus-4.6",
	"anthropic/claude-opus-4.7",
	"anthropic/claude-opus-4.8",
	"anthropic/claude-opus-5",
	"anthropic/claude-opus-5.5",
	"anthropic/claude-opus-5.6",
	"anthropic/claude-fable-5.2",
	"anthropic/claude-mythos-5.2",
	"anthropic/claude-fable-5.1",
	"anthropic/claude-fable-5",
	"anthropic/claude-haiku-4.5",
	"anthropic/claude-haiku-5.5",
	"google/gemini-2.5-flash-preview",
	"google/gemini-2.5-flash-preview:thinking",
	"google/gemini-2.5-flash-preview-05-20",
	"google/gemini-2.5-flash-preview-05-20:thinking",
	"google/gemini-2.5-flash",
	"google/gemini-2.5-flash-lite-preview-06-17",
	"google/gemini-2.0-flash-001",
	"google/gemini-flash-1.5",
	"google/gemini-flash-1.5-8b",
])

// When we first launched these models we didn't have support for
// enabling/disabling the reasoning budget for hybrid models. Now that we
// do support this we should give users the option to enable/disable it
// whenever possible. However these particular (virtual) model ids with the
// `:thinking` suffix always require the reasoning budget to be enabled, so
// for backwards compatibility we should still require it.
// We should *not* be adding new models to this set.
export const OPEN_ROUTER_REQUIRED_REASONING_BUDGET_MODELS = new Set([
	"anthropic/claude-3.7-sonnet:thinking",
	"google/gemini-2.5-pro",
	"google/gemini-2.5-flash-preview-05-20:thinking",
])

// Do not add newer adaptive-only Claude models here. The catalog gives them effort
// levels, and a reasoning budget would replace those levels with an on/off control.
export const OPEN_ROUTER_REASONING_BUDGET_MODELS = new Set([
	"anthropic/claude-3.7-sonnet:beta",
	"anthropic/claude-opus-4",
	"anthropic/claude-opus-4.1",
	"anthropic/claude-opus-4.5",
	"anthropic/claude-opus-4.6",
	"anthropic/claude-opus-5",
	"anthropic/claude-fable-5.1",
	"anthropic/claude-fable-5",
	"anthropic/claude-sonnet-4",
	"anthropic/claude-sonnet-4.5",
	"anthropic/claude-sonnet-4.6",
	"anthropic/claude-sonnet-5",
	"anthropic/claude-sonnet-5.5",
	"anthropic/claude-haiku-4.5",
	"anthropic/claude-haiku-5.5",
	"google/gemini-2.5-pro-preview",
	"google/gemini-2.5-pro",
	"google/gemini-2.5-flash-preview-05-20",
	"google/gemini-2.5-flash",
	"google/gemini-2.5-flash-lite-preview-06-17",
	// Also include the models that require the reasoning budget to be enabled
	// even though `OPEN_ROUTER_REQUIRED_REASONING_BUDGET_MODELS` takes precedence.
	"anthropic/claude-3.7-sonnet:thinking",
	"google/gemini-2.5-flash-preview-05-20:thinking",
])

export const OPEN_ROUTER_MODEL_ID_FIELD = "openRouterModelId"

export const openRouterProviderDefinition = createProviderDefinition({
	apiProvider: providerIdentifiers.openrouter,
	modelIdKey: OPEN_ROUTER_MODEL_ID_FIELD,
	getModelId: createModelIdAccessor(OPEN_ROUTER_MODEL_ID_FIELD),
	getDefaultModelId: () => openRouterDefaultModelId,
	schema: {
		...baseProviderSettingsShape,
		openRouterApiKey: z.string().optional(),
		[OPEN_ROUTER_MODEL_ID_FIELD]: z.string().optional(),
		openRouterBaseUrl: z.string().optional(),
		openRouterSpecificProvider: z.string().optional(),
	},
})
