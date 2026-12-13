import type OpenAI from "openai"

const CODEBASE_SEARCH_DESCRIPTION = `Find code by meaning. Use locations for up to 10 ranked ranges in saved files. Dory combines current index matches with local text and structural matches when allowed. Use full for indexed snippets. Use an English query.`

const QUERY_PARAMETER_DESCRIPTION = `Meaning-based search query describing the information you need`

const PATH_PARAMETER_DESCRIPTION = `Optional subdirectory (relative to the workspace) to limit the search scope`

export default {
	type: "function",
	function: {
		name: "codebase_search",
		description: CODEBASE_SEARCH_DESCRIPTION,
		strict: true,
		parameters: {
			type: "object",
			properties: {
				mode: {
					type: "string",
					enum: ["locations", "full"],
					description: "Use locations for navigation or full for source text.",
				},
				query: {
					type: "string",
					description: QUERY_PARAMETER_DESCRIPTION,
				},
				path: {
					type: ["string", "null"],
					description: PATH_PARAMETER_DESCRIPTION,
				},
			},
			required: ["mode", "query", "path"],
			additionalProperties: false,
		},
	},
} satisfies OpenAI.Chat.ChatCompletionTool
