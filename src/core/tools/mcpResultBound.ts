import type { Task } from "../task/Task"

export function mcpResultBudget(task: Task): number {
	const window = task.cachedStreamingModel?.info.contextWindow
	if (!window || !Number.isFinite(window)) return MAX_MCP_RESULT_CHARS
	const remaining = window - (task.getTokenUsage().contextTokens ?? 0)
	// Limit this result to half the remaining token count in characters. Tokenization varies by model.
	return Math.min(MAX_MCP_RESULT_CHARS, Math.max(512, Math.floor(remaining / 2)))
}

export const MAX_MCP_RESULT_CHARS = 100_000

export interface BoundedMcpResult {
	text: string
	truncated: boolean
	originalChars: number
	retainedChars: number
}

/** Keep both ends and mark the omitted range. The full output stays in chat. */
export function boundMcpResultText(text: string, maxChars: number = MAX_MCP_RESULT_CHARS): BoundedMcpResult {
	const originalChars = text.length
	if (originalChars <= maxChars) {
		return { text, truncated: false, originalChars, retainedChars: originalChars }
	}

	const buildMarker = (retained: number) =>
		`\n\n[... MCP tool result truncated: showing ${retained.toLocaleString("en-US")} of ${originalChars.toLocaleString("en-US")} characters. See the full result in the chat or request a smaller range. ...]`

	// The retained number inside the marker has at most as many digits as
	// the original size. Building the marker with the original size gives
	// the longest possible marker, so the final text stays within maxChars.
	const keep = Math.max(0, maxChars - buildMarker(originalChars).length)

	let head = text.slice(0, Math.ceil(keep / 2))
	let tail = text.slice(text.length - Math.floor(keep / 2))
	// Never split a surrogate pair at either cut.
	if (head.length > 0 && (head.charCodeAt(head.length - 1) & 0xfc00) === 0xd800) {
		head = head.slice(0, -1)
	}
	if (tail.length > 0 && (tail.charCodeAt(0) & 0xfc00) === 0xdc00) {
		tail = tail.slice(1)
	}

	const retainedChars = head.length + tail.length
	const bounded = `${head}${buildMarker(retainedChars)}${tail}`
	return { text: bounded, truncated: true, originalChars, retainedChars }
}
