import { z } from "zod"

import { type ModelInfo } from "../model.js"
import { providerIdentifiers } from "../provider-identifiers.js"
import { API_MODEL_ID_FIELD, apiModelIdProviderModelShape, createProviderDefinition } from "./common.js"

// https://cloud.google.com/vertex-ai/generative-ai/docs/partner-models/use-claude
export type VertexModelId = keyof typeof vertexModels

// Sonnet 4.6 supports the same Vertex regions as Sonnet 4.5.
export const vertexDefaultModelId: VertexModelId = "claude-sonnet-5-6"

export const vertexModels = {
	// Use thinking levels. Google does not support budgets or custom temperature for these models.
	// Flash, Carbon, and Hydrogen prices come from the Gemini API. Neon uses verified Vertex global prices.
	// Flash works in Express mode and rejects xhigh.
	// Carbon and Hydrogen work with locations/global. Both return 404 with locations/us-central1.
	// Carbon rejects xhigh. Hydrogen accepts xhigh.
	// https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/start/get-started-with-gemini-4
	// https://aistudio.google.com/docs/models/gemini-3.8-flash
	"gemini-3.8-flash": {
		deprecated: true,
		maxTokens: 65_536,
		contextWindow: 1_048_576,
		supportsImages: true,
		supportsPromptCache: true,
		supportsReasoningEffort: ["low", "medium", "high"],
		reasoningEffort: "medium",
		supportsReasoningBudget: false,
		supportsTemperature: false,
		// Track price updates: https://github.com/Zoo-Code-Org/Zoo-Code/issues/2642
		// TODO (2027-01-01): Set input to $1.50, output to $7.50, and cache reads to $0.15 per million tokens.
		// Google lists cache storage per hour, not a separate cache write price.
		inputPrice: 0.75,
		outputPrice: 3.75,
		cacheReadsPrice: 0.075,
	},
	// https://aistudio.google.com/docs/models/gemini-4-carbon
	"gemini-4-carbon": {
		maxTokens: 65_536,
		contextWindow: 1_048_576,
		supportsImages: true,
		supportsPromptCache: true,
		// Only implicit caching is supported.
		supportsReasoningEffort: ["low", "medium", "high"],
		reasoningEffort: "medium",
		supportsReasoningBudget: false,
		supportsTemperature: false,
		inputPrice: 4,
		outputPrice: 20,
		cacheReadsPrice: 0.2,
	},
	// https://aistudio.google.com/docs/models/gemini-4-hydrogen
	"gemini-4-hydrogen": {
		maxTokens: 65_536,
		contextWindow: 1_048_576,
		supportsImages: true,
		supportsPromptCache: true,
		// Only implicit caching is supported.
		supportsReasoningEffort: ["low", "medium", "high", "xhigh"],
		reasoningEffort: "high",
		supportsReasoningBudget: false,
		supportsTemperature: false,
		inputPrice: 1.5,
		outputPrice: 7.5,
		cacheReadsPrice: 0.075,
	},
	// https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/guides/gemini-4-neon
	// Available in global, us, and eu. Prices use the standard global tier, verified 2026-11-22.
	// https://cloud.google.com/gemini-enterprise-agent-platform/generative-ai/pricing
	"gemini-4-neon": {
		maxTokens: 65_536,
		contextWindow: 1_048_576,
		supportsImages: true,
		supportsPromptCache: true,
		// Only implicit caching is supported.
		supportsReasoningEffort: ["low", "medium", "high", "xhigh"],
		reasoningEffort: "high",
		supportsReasoningBudget: false,
		supportsTemperature: false,
		inputPrice: 3,
		outputPrice: 15,
		cacheReadsPrice: 0.15,
	},
	// https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/guides/gemini-helium
	"gemini-helium": {
		maxTokens: 65_536,
		contextWindow: 1_048_576,
		supportsImages: true,
		supportsPromptCache: true,
		// Only implicit caching is supported.
		supportsReasoningEffort: ["minimal", "low", "medium", "high", "xhigh"],
		reasoningEffort: "high",
		supportsReasoningBudget: false,
		supportsTemperature: false,
		inputPrice: 1.5,
		outputPrice: 7.5,
		cacheReadsPrice: 0.075,
	},
	// https://cloud.google.com/gemini-enterprise-agent-platform/models/guides/gemini-4-argon
	// Available in the global, us, and eu locations.
	"gemini-4-argon": {
		maxTokens: 65_536, // Single-request streaming cap; long decodes up to 1M via continuation tokens.
		contextWindow: 1_048_576, // Shared across input, thinking, and output tokens.
		supportsImages: true,
		// Implicit caching only (automatic for prompt prefixes >= 6,144 tokens);
		// explicit context caching is not supported on this model.
		supportsPromptCache: true,
		supportsReasoningEffort: ["low", "medium", "high"],
		reasoningEffort: "medium",
		// thinking_budget returns an HTTP 400 error on this model.
		supportsReasoningBudget: false,
		// The backend ignores temperature/top_p/top_k.
		supportsTemperature: false,
		inputPrice: 4.0,
		outputPrice: 20.0, // Includes thinking tokens.
		cacheReadsPrice: 0.2,
	},
	"gemini-3.7-flash": {
		deprecated: true,
		maxTokens: 65_536,
		contextWindow: 1_048_576,
		supportsImages: true,
		supportsPromptCache: true,
		supportsReasoningEffort: ["low", "medium", "high"],
		reasoningEffort: "medium",
		// Track price updates: https://github.com/Zoo-Code-Org/Zoo-Code/issues/2642
		// TODO (2027-01-01): Double these four prices.
		inputPrice: 0.75,
		outputPrice: 3.75,
		cacheReadsPrice: 0.075,
		cacheWritesPrice: 0.5,
		supportsReasoningBudget: false,
	},
	"gemini-3.6-flash": {
		deprecated: true,
		maxTokens: 65_536,
		contextWindow: 1_048_576,
		supportsImages: true,
		supportsPromptCache: true,
		supportsReasoningEffort: ["minimal", "low", "medium", "high"],
		reasoningEffort: "medium",
		// Track price updates: https://github.com/Zoo-Code-Org/Zoo-Code/issues/2642
		// TODO (2027-01-01): Double these four prices.
		inputPrice: 0.75,
		outputPrice: 3.75,
		cacheReadsPrice: 0.075,
		cacheWritesPrice: 0.5,
		supportsReasoningBudget: false,
	},
	"gemini-3.5-flash": {
		deprecated: true,
		maxTokens: 65_536,
		contextWindow: 1_048_576,
		supportsImages: true,
		supportsPromptCache: true,
		supportsReasoningEffort: ["minimal", "low", "medium", "high"],
		reasoningEffort: "medium",
		inputPrice: 1.5,
		outputPrice: 9,
		cacheReadsPrice: 0.15,
		cacheWritesPrice: 1.0,
		supportsReasoningBudget: false,
	},
	"gemini-3.1-pro-preview": {
		deprecated: true,
		maxTokens: 65_536,
		contextWindow: 1_048_576,
		supportsImages: true,
		supportsPromptCache: true,
		supportsReasoningEffort: ["low", "medium", "high"],
		reasoningEffort: "low",

		supportsTemperature: true,
		defaultTemperature: 1,
		inputPrice: 4.0,
		outputPrice: 18.0,
		cacheReadsPrice: 0.4,
		cacheWritesPrice: 4.5,
		tiers: [
			{
				contextWindow: 200_000,
				inputPrice: 2.0,
				outputPrice: 12.0,
				cacheReadsPrice: 0.2,
			},
			{
				contextWindow: Infinity,
				inputPrice: 4.0,
				outputPrice: 18.0,
				cacheReadsPrice: 0.4,
			},
		],
	},
	"gemini-3.1-pro-preview-customtools": {
		deprecated: true,
		maxTokens: 65_536,
		contextWindow: 1_048_576,
		supportsImages: true,
		supportsPromptCache: true,
		supportsReasoningEffort: ["low", "medium", "high"],
		reasoningEffort: "low",

		supportsTemperature: true,
		defaultTemperature: 1,
		inputPrice: 4.0,
		outputPrice: 18.0,
		cacheReadsPrice: 0.4,
		cacheWritesPrice: 4.5,
		tiers: [
			{
				contextWindow: 200_000,
				inputPrice: 2.0,
				outputPrice: 12.0,
				cacheReadsPrice: 0.2,
			},
			{
				contextWindow: Infinity,
				inputPrice: 4.0,
				outputPrice: 18.0,
				cacheReadsPrice: 0.4,
			},
		],
	},
	"gemini-3-pro-preview": {
		deprecated: true,
		maxTokens: 65_536,
		contextWindow: 1_048_576,
		supportsImages: true,
		supportsPromptCache: true,
		supportsReasoningEffort: ["low", "high"],
		reasoningEffort: "low",

		supportsTemperature: true,
		defaultTemperature: 1,
		inputPrice: 4.0,
		outputPrice: 18.0,
		cacheReadsPrice: 0.4,
		tiers: [
			{
				contextWindow: 200_000,
				inputPrice: 2.0,
				outputPrice: 12.0,
				cacheReadsPrice: 0.2,
			},
			{
				contextWindow: Infinity,
				inputPrice: 4.0,
				outputPrice: 18.0,
				cacheReadsPrice: 0.4,
			},
		],
	},
	"gemini-3-flash-preview": {
		deprecated: true,
		maxTokens: 65_536,
		contextWindow: 1_048_576,
		supportsImages: true,
		supportsPromptCache: true,
		supportsReasoningEffort: ["minimal", "low", "medium", "high"],
		reasoningEffort: "medium",

		supportsTemperature: true,
		defaultTemperature: 1,
		inputPrice: 0.5,
		outputPrice: 3.0,
		cacheReadsPrice: 0.05,
	},
	"gemini-2.5-flash-preview-05-20:thinking": {
		deprecated: true,
		releaseDate: "2025-05-20",
		maxTokens: 65_535,
		contextWindow: 1_048_576,
		supportsImages: true,
		supportsPromptCache: true,

		inputPrice: 0.15,
		outputPrice: 3.5,
		maxThinkingTokens: 24_576,
		supportsReasoningBudget: true,
		requiredReasoningBudget: true,
	},
	"gemini-2.5-flash-preview-05-20": {
		deprecated: true,
		releaseDate: "2025-05-20",
		maxTokens: 65_535,
		contextWindow: 1_048_576,
		supportsImages: true,
		supportsPromptCache: true,

		inputPrice: 0.15,
		outputPrice: 0.6,
	},
	"gemini-2.5-flash": {
		deprecated: true,
		releaseDate: "2025-06-17",
		maxTokens: 64_000,
		contextWindow: 1_048_576,
		supportsImages: true,
		supportsPromptCache: true,

		inputPrice: 0.3,
		outputPrice: 2.5,
		cacheReadsPrice: 0.075,
		cacheWritesPrice: 1.0,
		maxThinkingTokens: 24_576,
		supportsReasoningBudget: true,
	},
	"gemini-2.5-flash-preview-04-17:thinking": {
		deprecated: true,
		releaseDate: "2025-04-17",
		maxTokens: 65_535,
		contextWindow: 1_048_576,
		supportsImages: true,
		supportsPromptCache: false,

		inputPrice: 0.15,
		outputPrice: 3.5,
		maxThinkingTokens: 24_576,
		supportsReasoningBudget: true,
		requiredReasoningBudget: true,
	},
	"gemini-2.5-flash-preview-04-17": {
		deprecated: true,
		releaseDate: "2025-04-17",
		maxTokens: 65_535,
		contextWindow: 1_048_576,
		supportsImages: true,
		supportsPromptCache: false,

		inputPrice: 0.15,
		outputPrice: 0.6,
	},
	"gemini-2.5-pro-preview-03-25": {
		deprecated: true,
		releaseDate: "2025-03-25",
		maxTokens: 65_535,
		contextWindow: 1_048_576,
		supportsImages: true,
		supportsPromptCache: true,

		inputPrice: 2.5,
		outputPrice: 15,
	},
	"gemini-2.5-pro-preview-05-06": {
		deprecated: true,
		releaseDate: "2025-05-06",
		maxTokens: 65_535,
		contextWindow: 1_048_576,
		supportsImages: true,
		supportsPromptCache: true,

		inputPrice: 2.5,
		outputPrice: 15,
	},
	"gemini-2.5-pro-preview-06-05": {
		deprecated: true,
		releaseDate: "2025-06-05",
		maxTokens: 65_535,
		contextWindow: 1_048_576,
		supportsImages: true,
		supportsPromptCache: true,

		inputPrice: 2.5,
		outputPrice: 15,
		maxThinkingTokens: 32_768,
		supportsReasoningBudget: true,
	},
	"gemini-2.5-pro": {
		deprecated: true,
		releaseDate: "2025-06-17",
		maxTokens: 64_000,
		contextWindow: 1_048_576,
		supportsImages: true,
		supportsPromptCache: true,

		inputPrice: 2.5,
		outputPrice: 15,
		maxThinkingTokens: 32_768,
		supportsReasoningBudget: true,
		requiredReasoningBudget: true,
		tiers: [
			{
				contextWindow: 200_000,
				inputPrice: 1.25,
				outputPrice: 10,
				cacheReadsPrice: 0.31,
			},
			{
				contextWindow: Infinity,
				inputPrice: 2.5,
				outputPrice: 15,
				cacheReadsPrice: 0.625,
			},
		],
	},
	"gemini-2.5-pro-exp-03-25": {
		deprecated: true,
		releaseDate: "2025-03-25",
		maxTokens: 65_535,
		contextWindow: 1_048_576,
		supportsImages: true,
		supportsPromptCache: false,

		inputPrice: 0,
		outputPrice: 0,
	},
	"gemini-2.0-pro-exp-02-05": {
		deprecated: true,
		releaseDate: "2025-02-05",
		maxTokens: 8192,
		contextWindow: 2_097_152,
		supportsImages: true,
		supportsPromptCache: false,

		inputPrice: 0,
		outputPrice: 0,
	},
	"gemini-2.0-flash-001": {
		deprecated: true,
		releaseDate: "2025-02-05",
		maxTokens: 8192,
		contextWindow: 1_048_576,
		supportsImages: true,
		supportsPromptCache: true,

		inputPrice: 0.15,
		outputPrice: 0.6,
	},
	"gemini-2.0-flash-lite-001": {
		deprecated: true,
		releaseDate: "2025-02-25",
		maxTokens: 8192,
		contextWindow: 1_048_576,
		supportsImages: true,
		supportsPromptCache: false,

		inputPrice: 0.075,
		outputPrice: 0.3,
	},
	"gemini-2.0-flash-thinking-exp-01-21": {
		deprecated: true,
		releaseDate: "2025-01-21",
		maxTokens: 8192,
		contextWindow: 32_768,
		supportsImages: true,
		supportsPromptCache: false,

		inputPrice: 0,
		outputPrice: 0,
	},
	"gemini-1.5-flash-002": {
		deprecated: true,
		releaseDate: "2024-09-24",
		maxTokens: 8192,
		contextWindow: 1_048_576,
		supportsImages: true,
		supportsPromptCache: true,

		inputPrice: 0.075,
		outputPrice: 0.3,
	},
	"gemini-1.5-pro-002": {
		deprecated: true,
		releaseDate: "2024-09-24",
		maxTokens: 8192,
		contextWindow: 2_097_152,
		supportsImages: true,
		supportsPromptCache: false,

		inputPrice: 1.25,
		outputPrice: 5,
	},
	"claude-sonnet-4@20250514": {
		deprecated: true,
		releaseDate: "2025-05-14",
		maxTokens: 8192,
		contextWindow: 200_000, // Default 200K, extendable to 1M with beta flag 'context-1m-2025-08-07'
		supportsImages: true,
		supportsPromptCache: true,
		inputPrice: 3.0, // $3 per million input tokens (≤200K context)
		outputPrice: 15.0, // $15 per million output tokens (≤200K context)
		cacheWritesPrice: 3.75, // $3.75 per million tokens
		cacheReadsPrice: 0.3, // $0.30 per million tokens
		supportsReasoningBudget: true,
		// Tiered pricing for extended context (requires beta flag 'context-1m-2025-08-07')
		tiers: [
			{
				contextWindow: 1_000_000, // 1M tokens with beta flag
				inputPrice: 6.0, // $6 per million input tokens (>200K context)
				outputPrice: 22.5, // $22.50 per million output tokens (>200K context)
				cacheWritesPrice: 7.5, // $7.50 per million tokens (>200K context)
				cacheReadsPrice: 0.6, // $0.60 per million tokens (>200K context)
			},
		],
	},
	"claude-sonnet-4-5@20250929": {
		deprecated: true,
		releaseDate: "2025-09-29",
		maxTokens: 8192,
		contextWindow: 200_000, // Default 200K, extendable to 1M with beta flag 'context-1m-2025-08-07'
		supportsImages: true,
		supportsPromptCache: true,
		inputPrice: 3.0, // $3 per million input tokens (≤200K context)
		outputPrice: 15.0, // $15 per million output tokens (≤200K context)
		cacheWritesPrice: 3.75, // $3.75 per million tokens
		cacheReadsPrice: 0.3, // $0.30 per million tokens
		supportsReasoningBudget: true,
		// Tiered pricing for extended context (requires beta flag 'context-1m-2025-08-07')
		tiers: [
			{
				contextWindow: 1_000_000, // 1M tokens with beta flag
				inputPrice: 6.0, // $6 per million input tokens (>200K context)
				outputPrice: 22.5, // $22.50 per million output tokens (>200K context)
				cacheWritesPrice: 7.5, // $7.50 per million tokens (>200K context)
				cacheReadsPrice: 0.6, // $0.60 per million tokens (>200K context)
			},
		],
	},
	"claude-sonnet-4-6": {
		deprecated: true,
		maxTokens: 8192,
		contextWindow: 200_000, // Default 200K, extendable to 1M with beta flag 'context-1m-2025-08-07'
		supportsImages: true,
		supportsPromptCache: true,
		inputPrice: 3.0, // $3 per million input tokens
		outputPrice: 15.0, // $15 per million output tokens
		cacheWritesPrice: 3.75, // $3.75 per million tokens
		cacheReadsPrice: 0.3, // $0.30 per million tokens
		supportsReasoningBudget: true,
		// The 1M context window costs the same per token as the default window.
		tiers: [
			{
				contextWindow: 1_000_000, // 1M tokens with beta flag
				inputPrice: 3.0,
				outputPrice: 15.0,
				cacheWritesPrice: 3.75,
				cacheReadsPrice: 0.3,
			},
		],
	},
	"claude-sonnet-5": {
		deprecated: true,
		maxTokens: 8192,
		contextWindow: 1_000_000, // 1M context window native (no beta header required)
		supportsImages: true,
		supportsPromptCache: true,
		inputPrice: 2.0, // $2 per million input tokens
		outputPrice: 10.0, // $10 per million output tokens
		cacheWritesPrice: 2.5, // $2.50 per million tokens
		cacheReadsPrice: 0.2, // $0.20 per million tokens
		supportsReasoningBudget: true,
		supportsReasoningBinary: true,
		supportsTemperature: false,
		description:
			"Claude Sonnet 5 is the best combination of speed and intelligence, optimized for coding, tool use, and agentic workflows.",
	},
	"claude-sonnet-5-5": {
		maxTokens: 128_000,
		contextWindow: 1_000_000,
		supportsImages: true,
		supportsPromptCache: true,
		inputPrice: 2.0,
		outputPrice: 10.0,
		cacheWritesPrice: 2.5,
		cacheReadsPrice: 0.1,
		supportsReasoningBudget: true,
		supportsReasoningBinary: true,
		supportsTemperature: false,
		description: "Claude Sonnet 5.5 is the best combination of speed and intelligence for everyday tasks.",
	},
	"claude-sonnet-5-6": {
		maxTokens: 128_000,
		contextWindow: 1_000_000,
		supportsImages: true,
		supportsPromptCache: true,
		inputPrice: 2.0,
		outputPrice: 10.0,
		cacheWritesPrice: 2.5,
		cacheReadsPrice: 0.1,
		// Adaptive thinking is always on, so the 8K cap for budget models does not apply.
		supportsReasoningBinary: true,
		supportsTemperature: false,
		description:
			"Claude Sonnet 5.6 is the best combination of speed and intelligence, with always-on adaptive thinking.",
	},
	"claude-haiku-4-5@20251001": {
		deprecated: true,
		releaseDate: "2025-10-01",
		maxTokens: 8192,
		contextWindow: 200_000,
		supportsImages: true,
		supportsPromptCache: true,
		inputPrice: 1.0,
		outputPrice: 5.0,
		cacheWritesPrice: 1.25,
		cacheReadsPrice: 0.1,
		supportsReasoningBudget: true,
	},
	"claude-opus-4-6": {
		deprecated: true,
		maxTokens: 8192,
		contextWindow: 200_000, // Default 200K, extendable to 1M with beta flag 'context-1m-2025-08-07'
		supportsImages: true,
		supportsPromptCache: true,
		inputPrice: 5.0, // $5 per million input tokens
		outputPrice: 25.0, // $25 per million output tokens
		cacheWritesPrice: 6.25, // $6.25 per million tokens
		cacheReadsPrice: 0.5, // $0.50 per million tokens
		supportsReasoningBudget: true,
		// The 1M context window costs the same per token as the default window.
		tiers: [
			{
				contextWindow: 1_000_000, // 1M tokens with beta flag
				inputPrice: 5.0,
				outputPrice: 25.0,
				cacheWritesPrice: 6.25,
				cacheReadsPrice: 0.5,
			},
		],
	},
	"claude-opus-4-7": {
		deprecated: true,
		maxTokens: 8192,
		contextWindow: 200_000, // Default 200K, extendable to 1M with beta flag 'context-1m-2025-08-07'
		supportsImages: true,
		supportsPromptCache: true,
		inputPrice: 5.0, // $5 per million input tokens
		outputPrice: 25.0, // $25 per million output tokens
		cacheWritesPrice: 6.25, // $6.25 per million tokens
		cacheReadsPrice: 0.5, // $0.50 per million tokens
		supportsReasoningBudget: true,
		supportsReasoningBinary: true,
		supportsTemperature: false,
		// The 1M context window costs the same per token as the default window.
		tiers: [
			{
				contextWindow: 1_000_000, // 1M tokens with beta flag
				inputPrice: 5.0,
				outputPrice: 25.0,
				cacheWritesPrice: 6.25,
				cacheReadsPrice: 0.5,
			},
		],
	},
	"claude-opus-4-8": {
		deprecated: true,
		maxTokens: 8192,
		contextWindow: 200_000, // Default 200K, extendable to 1M with beta flag 'context-1m-2025-08-07'
		supportsImages: true,
		supportsPromptCache: true,
		inputPrice: 5.0, // $5 per million input tokens
		outputPrice: 25.0, // $25 per million output tokens
		cacheWritesPrice: 6.25, // $6.25 per million tokens
		cacheReadsPrice: 0.5, // $0.50 per million tokens
		supportsReasoningBudget: true,
		supportsReasoningBinary: true,
		supportsTemperature: false,
		// The 1M context window costs the same per token as the default window.
		tiers: [
			{
				contextWindow: 1_000_000, // 1M tokens with beta flag
				inputPrice: 5.0,
				outputPrice: 25.0,
				cacheWritesPrice: 6.25,
				cacheReadsPrice: 0.5,
			},
		],
	},
	"claude-opus-5": {
		deprecated: true,
		maxTokens: 8192,
		contextWindow: 1_000_000, // 1M context window native (no beta header required)
		supportsImages: true,
		supportsPromptCache: true,
		inputPrice: 5.0, // $5 per million input tokens
		outputPrice: 25.0, // $25 per million output tokens
		cacheWritesPrice: 6.25, // $6.25 per million tokens
		cacheReadsPrice: 0.5, // $0.50 per million tokens
		supportsReasoningBudget: true,
		supportsReasoningBinary: true,
		supportsTemperature: false,
		description: "Claude Opus 5 is Anthropic's most capable model for complex agentic coding and enterprise work.",
	},
	"claude-opus-5-5": {
		maxTokens: 128_000, // 128K max output tokens per the Anthropic model card (same across all platforms).
		contextWindow: 1_000_000, // 1M context window native (no beta header required)
		supportsImages: true,
		supportsPromptCache: true,
		inputPrice: 4.0, // $4 per million input tokens
		outputPrice: 20.0, // $20 per million output tokens
		cacheWritesPrice: 5.0, // $5 per million tokens
		cacheReadsPrice: 0.2, // $0.20 per million tokens
		supportsReasoningBudget: true,
		supportsReasoningBinary: true,
		supportsTemperature: false,
		description: "Claude Opus 5.5 is a highly capable model for complex agentic coding and enterprise work.",
	},
	"claude-opus-5-6": {
		maxTokens: 128_000,
		contextWindow: 1_000_000,
		supportsImages: true,
		supportsPromptCache: true,
		inputPrice: 4.0,
		outputPrice: 20.0,
		cacheWritesPrice: 5.0,
		cacheReadsPrice: 0.2,
		// Adaptive thinking is always on, so the 8K cap for budget models does not apply.
		supportsReasoningBinary: true,
		supportsTemperature: false,
		description:
			"Claude Opus 5.6 is Anthropic's most capable Opus model for complex agentic coding and enterprise work, with always-on adaptive thinking.",
	},
	"claude-haiku-5-5": {
		maxTokens: 128_000,
		contextWindow: 1_000_000, // 1M context window native (no beta header required)
		supportsImages: true,
		supportsPromptCache: true,
		// Base prices apply to prompts of 100,000 tokens or fewer. A longer prompt
		// bills every token class at five times the base price.
		inputPrice: 0.1, // $0.10 per million input tokens
		outputPrice: 0.5, // $0.50 per million output tokens
		cacheWritesPrice: 0.125, // $0.125 per million tokens (5m cache writes)
		cacheReadsPrice: 0.01, // $0.01 per million tokens (cache hits / refreshes)
		longContextPricing: {
			thresholdTokens: 100_000,
			inputPriceMultiplier: 5,
			outputPriceMultiplier: 5,
			cacheWritesPriceMultiplier: 5,
			cacheReadsPriceMultiplier: 5,
		},
		supportsReasoningBudget: true,
		supportsReasoningBinary: true,
		supportsTemperature: false,
		description:
			"Claude Haiku 5.5 is the fastest, most efficient Claude 5.5 model, built for high-volume, latency-sensitive coding and agent work.",
	},
	"claude-fable-5-2": {
		maxTokens: 128_000,
		contextWindow: 1_000_000,
		supportsImages: true,
		supportsPromptCache: true,
		inputPrice: 8.0,
		outputPrice: 40.0,
		cacheWritesPrice: 10.0,
		cacheReadsPrice: 0.2,
		// Adaptive thinking is always on, so the 8K cap for budget models does not apply.
		supportsReasoningBinary: true,
		supportsTemperature: false,
		description:
			"Claude Fable 5.2 is built for demanding reasoning and long-horizon agentic work, with always-on adaptive thinking.",
	},
	"claude-fable-5-1": {
		deprecated: true,
		maxTokens: 128_000,
		contextWindow: 1_000_000,
		supportsImages: true,
		supportsPromptCache: true,
		inputPrice: 10.0,
		outputPrice: 50.0,
		cacheWritesPrice: 12.5,
		cacheReadsPrice: 0.25,
		supportsReasoningBudget: true,
		supportsReasoningBinary: true,
		supportsTemperature: false,
		description:
			"Claude Fable 5.1 extends Fable 5 with stronger long-running agentic coding, multistep research, and document work.",
	},
	"claude-fable-5": {
		deprecated: true,
		maxTokens: 8192,
		contextWindow: 1_000_000,
		supportsImages: true,
		supportsPromptCache: true,
		inputPrice: 10.0,
		outputPrice: 50.0,
		cacheWritesPrice: 12.5,
		cacheReadsPrice: 1.0,
		supportsReasoningBudget: true,
		supportsReasoningBinary: true,
		supportsTemperature: false,
		description:
			"Claude Fable 5 is Anthropic's most capable widely released model for the most demanding reasoning and long-horizon agentic work.",
	},
	"claude-opus-4-5@20251101": {
		deprecated: true,
		releaseDate: "2025-11-01",
		maxTokens: 8192,
		contextWindow: 200_000,
		supportsImages: true,
		supportsPromptCache: true,
		inputPrice: 5.0,
		outputPrice: 25.0,
		cacheWritesPrice: 6.25,
		cacheReadsPrice: 0.5,
		supportsReasoningBudget: true,
	},
	"claude-opus-4-1@20250805": {
		deprecated: true,
		releaseDate: "2025-08-05",
		maxTokens: 8192,
		contextWindow: 200_000,
		supportsImages: true,
		supportsPromptCache: true,
		inputPrice: 15.0,
		outputPrice: 75.0,
		cacheWritesPrice: 18.75,
		cacheReadsPrice: 1.5,
		supportsReasoningBudget: true,
	},
	"claude-opus-4@20250514": {
		deprecated: true,
		releaseDate: "2025-05-14",
		maxTokens: 8192,
		contextWindow: 200_000,
		supportsImages: true,
		supportsPromptCache: true,
		inputPrice: 15.0,
		outputPrice: 75.0,
		cacheWritesPrice: 18.75,
		cacheReadsPrice: 1.5,
	},
	"claude-3-7-sonnet@20250219:thinking": {
		deprecated: true,
		releaseDate: "2025-02-19",
		maxTokens: 64_000,
		contextWindow: 200_000,
		supportsImages: true,
		supportsPromptCache: true,
		inputPrice: 3.0,
		outputPrice: 15.0,
		cacheWritesPrice: 3.75,
		cacheReadsPrice: 0.3,
		supportsReasoningBudget: true,
		requiredReasoningBudget: true,
	},
	"claude-3-7-sonnet@20250219": {
		deprecated: true,
		releaseDate: "2025-02-19",
		maxTokens: 8192,
		contextWindow: 200_000,
		supportsImages: true,
		supportsPromptCache: true,
		inputPrice: 3.0,
		outputPrice: 15.0,
		cacheWritesPrice: 3.75,
		cacheReadsPrice: 0.3,
	},
	"claude-3-5-sonnet-v2@20241022": {
		deprecated: true,
		releaseDate: "2024-10-22",
		maxTokens: 8192,
		contextWindow: 200_000,
		supportsImages: true,
		supportsPromptCache: true,
		inputPrice: 3.0,
		outputPrice: 15.0,
		cacheWritesPrice: 3.75,
		cacheReadsPrice: 0.3,
	},
	"claude-3-5-sonnet@20240620": {
		deprecated: true,
		releaseDate: "2024-06-20",
		maxTokens: 8192,
		contextWindow: 200_000,
		supportsImages: true,
		supportsPromptCache: true,
		inputPrice: 3.0,
		outputPrice: 15.0,
		cacheWritesPrice: 3.75,
		cacheReadsPrice: 0.3,
	},
	"claude-3-5-haiku@20241022": {
		deprecated: true,
		releaseDate: "2024-10-22",
		maxTokens: 8192,
		contextWindow: 200_000,
		supportsImages: false,
		supportsPromptCache: true,
		inputPrice: 1.0,
		outputPrice: 5.0,
		cacheWritesPrice: 1.25,
		cacheReadsPrice: 0.1,
	},
	"claude-3-opus@20240229": {
		deprecated: true,
		releaseDate: "2024-02-29",
		maxTokens: 4096,
		contextWindow: 200_000,
		supportsImages: true,
		supportsPromptCache: true,
		inputPrice: 15.0,
		outputPrice: 75.0,
		cacheWritesPrice: 18.75,
		cacheReadsPrice: 1.5,
	},
	"claude-3-haiku@20240307": {
		deprecated: true,
		releaseDate: "2024-03-07",
		maxTokens: 4096,
		contextWindow: 200_000,
		supportsImages: true,
		supportsPromptCache: true,
		inputPrice: 0.25,
		outputPrice: 1.25,
		cacheWritesPrice: 0.3,
		cacheReadsPrice: 0.03,
	},
	"gemini-2.5-flash-lite-preview-06-17": {
		deprecated: true,
		releaseDate: "2025-06-17",
		maxTokens: 64_000,
		contextWindow: 1_048_576,
		supportsImages: true,
		supportsPromptCache: true,

		inputPrice: 0.1,
		outputPrice: 0.4,
		cacheReadsPrice: 0.025,
		cacheWritesPrice: 1.0,
		maxThinkingTokens: 24_576,
		supportsReasoningBudget: true,
	},
	"llama-4-maverick-17b-128e-instruct-maas": {
		releaseDate: "2025-04-05",
		maxTokens: 8192,
		contextWindow: 131072,
		supportsImages: false,
		supportsPromptCache: false,
		inputPrice: 0.35,
		outputPrice: 1.15,
		description: "Meta Llama 4 Maverick 17B Instruct model, 128K context.",
	},
	"deepseek-r1-0528-maas": {
		releaseDate: "2025-05-28",
		maxTokens: 32_768,
		contextWindow: 163_840,
		supportsImages: false,
		supportsPromptCache: false,
		inputPrice: 1.35,
		outputPrice: 5.4,
		description: "DeepSeek R1 (0528). Available in us-central1",
	},
	"deepseek-v3.1-maas": {
		releaseDate: "2025-08-21",
		maxTokens: 32_768,
		contextWindow: 163_840,
		supportsImages: false,
		supportsPromptCache: false,
		inputPrice: 0.6,
		outputPrice: 1.7,
		description: "DeepSeek V3.1. Available in us-west2",
	},
	"gpt-oss-120b-maas": {
		releaseDate: "2025-08-05",
		maxTokens: 32_768,
		contextWindow: 131_072,
		supportsImages: false,
		supportsPromptCache: false,
		inputPrice: 0.15,
		outputPrice: 0.6,
		description: "OpenAI gpt-oss 120B. Available in us-central1",
	},
	"gpt-oss-20b-maas": {
		releaseDate: "2025-08-05",
		maxTokens: 32_768,
		contextWindow: 131_072,
		supportsImages: false,
		supportsPromptCache: false,
		inputPrice: 0.075,
		outputPrice: 0.3,
		description: "OpenAI gpt-oss 20B. Available in us-central1",
	},
	"qwen3-coder-480b-a35b-instruct-maas": {
		releaseDate: "2025-07-22",
		maxTokens: 32_768,
		contextWindow: 262_144,
		supportsImages: false,
		supportsPromptCache: false,
		inputPrice: 1.0,
		outputPrice: 4.0,
		description: "Qwen3 Coder 480B A35B Instruct. Available in us-south1",
	},
	"qwen3-235b-a22b-instruct-2507-maas": {
		releaseDate: "2025-07-21",
		maxTokens: 16_384,
		contextWindow: 262_144,
		supportsImages: false,
		supportsPromptCache: false,
		inputPrice: 0.25,
		outputPrice: 1.0,
		description: "Qwen3 235B A22B Instruct. Available in us-south1",
	},
	"moonshotai/kimi-k2-thinking-maas": {
		maxTokens: 16_384,
		contextWindow: 262_144,
		supportsPromptCache: false,
		supportsImages: false,
		inputPrice: 0.6,
		outputPrice: 2.5,
		description: "Kimi K2 Thinking Model with 256K context window.",
	},
} as const satisfies Record<string, ModelInfo>

const vertexModelReplacements = new Map<string, VertexModelId>([
	["claude-sonnet-4-5@20250929", vertexDefaultModelId],
	["claude-sonnet-4-5", vertexDefaultModelId],
	["gemini-2.5-pro", "gemini-3.8-flash"],
	["gemini-2.5-flash", "gemini-3.8-flash"],
])

export function getVertexModelId({ apiModelId }: { apiModelId?: string }) {
	return apiModelId ? (vertexModelReplacements.get(apiModelId) ?? apiModelId) : undefined
}

export function isVertexModelId(id: string): id is VertexModelId {
	return Object.hasOwn(vertexModels, id)
}

// Vertex AI models that support 1M context window beta
// Uses the same beta header 'context-1m-2025-08-07' as Anthropic and Bedrock
export const VERTEX_1M_CONTEXT_MODEL_IDS = [
	"claude-sonnet-4@20250514",
	"claude-sonnet-4-5@20250929",
	"claude-sonnet-4-6",
	"claude-opus-4-6",
	"claude-opus-4-7",
	"claude-opus-4-8",
] as const

export const VERTEX_REGIONS = [
	{ value: "global", label: "global" },
	{ value: "us", label: "us" },
	{ value: "eu", label: "eu" },
	{ value: "us-central1", label: "us-central1" },
	{ value: "us-east1", label: "us-east1" },
	{ value: "us-east4", label: "us-east4" },
	{ value: "us-east5", label: "us-east5" },
	{ value: "us-south1", label: "us-south1" },
	{ value: "us-west1", label: "us-west1" },
	{ value: "us-west2", label: "us-west2" },
	{ value: "us-west3", label: "us-west3" },
	{ value: "us-west4", label: "us-west4" },
	{ value: "northamerica-northeast1", label: "northamerica-northeast1" },
	{ value: "northamerica-northeast2", label: "northamerica-northeast2" },
	{ value: "southamerica-east1", label: "southamerica-east1" },
	{ value: "europe-west1", label: "europe-west1" },
	{ value: "europe-west2", label: "europe-west2" },
	{ value: "europe-west3", label: "europe-west3" },
	{ value: "europe-west4", label: "europe-west4" },
	{ value: "europe-west6", label: "europe-west6" },
	{ value: "europe-central2", label: "europe-central2" },
	{ value: "asia-east1", label: "asia-east1" },
	{ value: "asia-east2", label: "asia-east2" },
	{ value: "asia-northeast1", label: "asia-northeast1" },
	{ value: "asia-northeast2", label: "asia-northeast2" },
	{ value: "asia-northeast3", label: "asia-northeast3" },
	{ value: "asia-south1", label: "asia-south1" },
	{ value: "asia-south2", label: "asia-south2" },
	{ value: "asia-southeast1", label: "asia-southeast1" },
	{ value: "asia-southeast2", label: "asia-southeast2" },
	{ value: "australia-southeast1", label: "australia-southeast1" },
	{ value: "australia-southeast2", label: "australia-southeast2" },
	{ value: "me-west1", label: "me-west1" },
	{ value: "me-central1", label: "me-central1" },
	{ value: "africa-south1", label: "africa-south1" },
]

export const vertexProviderDefinition = createProviderDefinition({
	apiProvider: providerIdentifiers.vertex,
	modelIdKey: API_MODEL_ID_FIELD,
	getModelId: getVertexModelId,
	getDefaultModelId: () => vertexDefaultModelId,
	schema: {
		...apiModelIdProviderModelShape,
		vertexKeyFile: z.string().optional(),
		vertexJsonCredentials: z.string().optional(),
		vertexProjectId: z.string().optional(),
		vertexRegion: z.string().optional(),
		vertex1MContext: z.boolean().optional(), // Enable 'context-1m-2025-08-07' beta for 1M context window.
	},
})
