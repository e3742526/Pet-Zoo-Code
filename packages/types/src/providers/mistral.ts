import { z } from "zod"

import { type ModelInfo } from "../model.js"
import { providerIdentifiers } from "../provider-identifiers.js"
import {
	API_MODEL_ID_FIELD,
	apiModelIdProviderModelShape,
	createModelIdAccessor,
	createProviderDefinition,
} from "./common.js"

// https://docs.mistral.ai/getting-started/models/models_overview/
export type MistralModelId = keyof typeof mistralModels

// Mistral bills cached prompt tokens at 10% of the standard input price
// (https://docs.mistral.ai/studio-api/conversations/advanced/prompt-caching),
// so entries below carry `cacheReadsPrice` at one tenth of their own `inputPrice`,
// unless the pricing page lists a specific cache price (the Mistral 5 models). Reporting cache reads without this price would bill them at $0
// instead of 0.1x.
export const mistralDefaultModelId: MistralModelId = "mistral-large-latest"

export const mistralModels = {
	"mistral-large-latest": {
		maxTokens: 8192,
		contextWindow: 1_048_576,
		supportsImages: true,
		supportsPromptCache: false,
		inputPrice: 0.7,
		outputPrice: 2.1,
		cacheReadsPrice: 0.07,
	},
	"mistral-medium-latest": {
		// Mistral retires this model on 2027-04-30.
		deprecated: true,
		maxTokens: 8192,
		contextWindow: 262_144,
		supportsImages: true,
		supportsPromptCache: false,
		inputPrice: 1.5,
		outputPrice: 7.5,
		cacheReadsPrice: 0.15,
	},
	"mistral-small-latest": {
		maxTokens: 8192,
		contextWindow: 262_144,
		supportsImages: true,
		supportsPromptCache: false,
		inputPrice: 0.15,
		outputPrice: 0.6,
		cacheReadsPrice: 0.015,
	},
	"mistral-5-flash": {
		maxTokens: 8192,
		contextWindow: 1_048_576,
		supportsImages: true,
		supportsPromptCache: false,
		inputPrice: 0.21,
		outputPrice: 0.6,
		cacheReadsPrice: 0.025,
	},
	"mistral-5-nano": {
		maxTokens: 8192,
		contextWindow: 1_048_576,
		supportsImages: true,
		supportsPromptCache: false,
		inputPrice: 0.105,
		outputPrice: 0.3,
		cacheReadsPrice: 0.0125,
	},
	"ministral-8b-latest": {
		maxTokens: 8192,
		contextWindow: 262_144,
		supportsImages: true,
		supportsPromptCache: false,
		inputPrice: 0.15,
		outputPrice: 0.15,
		cacheReadsPrice: 0.015,
	},
	"ministral-3b-latest": {
		maxTokens: 8192,
		contextWindow: 131_072,
		supportsImages: true,
		supportsPromptCache: false,
		inputPrice: 0.1,
		outputPrice: 0.1,
		cacheReadsPrice: 0.01,
	},
	"codestral-latest": {
		// Mistral retires this model on 2026-12-31 and gives no replacement.
		deprecated: true,
		maxTokens: 8192,
		contextWindow: 256_000,
		supportsImages: false,
		supportsPromptCache: false,
		inputPrice: 0.3,
		outputPrice: 0.9,
		cacheReadsPrice: 0.03,
	},
	"magistral-medium-latest": {
		// Mistral retired this model on 2026-07-31.
		deprecated: true,
		maxTokens: 8192,
		contextWindow: 128_000,
		supportsImages: true,
		supportsPromptCache: false,
		inputPrice: 2.0,
		outputPrice: 5.0,
		cacheReadsPrice: 0.2,
	},
	"devstral-medium-latest": {
		// Mistral retired this model on 2026-07-31.
		deprecated: true,
		maxTokens: 8192,
		contextWindow: 131_000,
		supportsImages: true,
		supportsPromptCache: false,
		inputPrice: 0.4,
		outputPrice: 2.0,
		cacheReadsPrice: 0.04,
	},
	"pixtral-large-latest": {
		// Mistral retired this model on 2026-05-31.
		deprecated: true,
		maxTokens: 8192,
		contextWindow: 131_000,
		supportsImages: true,
		supportsPromptCache: false,
		inputPrice: 2.0,
		outputPrice: 6.0,
		cacheReadsPrice: 0.2,
	},
} as const satisfies Record<string, ModelInfo>

export const MISTRAL_DEFAULT_TEMPERATURE = 1

export const mistralProviderDefinition = createProviderDefinition({
	apiProvider: providerIdentifiers.mistral,
	modelIdKey: API_MODEL_ID_FIELD,
	getModelId: createModelIdAccessor(API_MODEL_ID_FIELD),
	getDefaultModelId: () => mistralDefaultModelId,
	schema: {
		...apiModelIdProviderModelShape,
		mistralApiKey: z.string().optional(),
		mistralCodestralUrl: z.string().optional(),
	},
})
