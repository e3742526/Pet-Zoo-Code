import { z } from "zod"

import { type ModelInfo } from "../model.js"
import { providerIdentifiers } from "../provider-identifiers.js"
import {
	API_MODEL_ID_FIELD,
	apiModelIdProviderModelShape,
	createModelIdAccessor,
	createProviderDefinition,
} from "./common.js"

// Mistral Vibe runs through the locally installed, subscription-authenticated `vibe` CLI. Mistral
// counts a Vibe key that other tools use against the API allowance, so a Dory Code profile for the
// Vibe subscription has to run the CLI. The `mistral` provider is the direct API route.
//
// Each model ID is the name that the Vibe CLI sends to Mistral. All of these answered through
// Vibe 2.26.1. The context windows come from the Vibe model catalog; the output limit is a
// conservative estimate. Users can enter any other model name that Mistral accepts from Vibe.
// The Mistral 5 IDs come from the Vibe 3.2.7 model catalog. They were not tested with a prompt.

export const MISTRAL_VIBE_DEFAULT_EXECUTABLE = "vibe"

export const mistralVibeReasoningEfforts = ["disable", "high"] as const

const mistralVibeBaseModelInfo = {
	maxTokens: 32_768,
	contextWindow: 1_048_576,
	supportsImages: false,
	supportsPromptCache: false,
	defaultTemperature: 1,
	supportsReasoningEffort: ["high"],
	reasoningEffort: "high",
	inputPrice: 0,
	outputPrice: 0,
	cacheReadsPrice: 0,
	cacheWritesPrice: 0,
} as const satisfies ModelInfo

const vibe = (description: string, contextWindow: number = mistralVibeBaseModelInfo.contextWindow): ModelInfo => ({
	...mistralVibeBaseModelInfo,
	contextWindow,
	description,
})

export const mistralVibeModels = {
	"mistral-vibe-cli-latest": {
		...vibe("Mistral Medium 3.5 via your Mistral subscription.", 262_144),
		supportsReasoningEffort: [...mistralVibeReasoningEfforts],
	},
	"mistral-large-4": vibe("Mistral Large 4 (recommended flagship) via your Mistral subscription."),
	"mistral-5-0-flash": vibe("Mistral 5 Flash (preview) via your Mistral subscription."),
	"mistral-5-0-nano": vibe("Mistral 5 Nano (preview) via your Mistral subscription."),
	"zai-glm-5-3": vibe("GLM 5.3 (Mistral hosted) via your Mistral subscription."),
	"zai-glm-5-3-flash": vibe("GLM 5.3 Flash (Mistral hosted) via your Mistral subscription."),
	"zai-glm-5-3-flash-vibe-free": vibe(
		"GLM 5.3 Flash (Mistral hosted, free tier window) via your Mistral subscription.",
		262_144,
	),
	"deepseek-v4-1-flash-1017": vibe("DeepSeek V4.1 Flash (Mistral hosted) via your Mistral subscription."),
} as const satisfies Record<string, ModelInfo>

export type MistralVibeModelId = keyof typeof mistralVibeModels

export const mistralVibeDefaultModelId: MistralVibeModelId = "mistral-vibe-cli-latest"

export const mistralVibeDefaultModelInfo: ModelInfo = mistralVibeModels[mistralVibeDefaultModelId]

/** Vibe sets the default thinking level for custom model IDs. */
export const mistralVibeCustomModelInfo: ModelInfo = {
	...mistralVibeDefaultModelInfo,
	supportsReasoningEffort: false,
	reasoningEffort: undefined,
}

export const mistralVibeProviderDefinition = createProviderDefinition({
	apiProvider: providerIdentifiers.mistralVibe,
	modelIdKey: API_MODEL_ID_FIELD,
	getModelId: createModelIdAccessor(API_MODEL_ID_FIELD),
	getDefaultModelId: () => mistralVibeDefaultModelId,
	schema: {
		...apiModelIdProviderModelShape,
		mistralVibeExecutablePath: z.string().optional(),
	},
})
