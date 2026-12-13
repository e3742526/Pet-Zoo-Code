import type Anthropic from "@anthropic-ai/sdk"
import type { ApiHandler, ApiHandlerCreateMessageMetadata } from "../../api"
import { detachOnAbort } from "../../api/providers/utils/abort-signal"

const marker = "\n[... omitted for summary ...]\n"

// Only the summary request is shortened. The persisted history remains available for rewind.
export function summaryExcerpt(text: string, limit: number): string {
	if (text.length <= limit) return text
	const keep = Math.max(0, limit - marker.length)
	const left = text.slice(0, Math.ceil(keep / 2)).replace(/[\uD800-\uDBFF]$/, "")
	const right = text.slice(text.length - Math.floor(keep / 2)).replace(/^[\uDC00-\uDFFF]/, "")
	return left + marker + right
}

type Message = Anthropic.MessageParam

function shorten(messages: Message[], limit: number): Message[] {
	return messages.map(({ role, content }) => ({
		role,
		content:
			typeof content === "string"
				? summaryExcerpt(content, limit)
				: content.map((block) =>
						block.type === "text" ? { ...block, text: summaryExcerpt(block.text, limit) } : block,
					),
	}))
}

/** Keep every turn and the complete summary instructions. Reduce long blocks first.
 * Provider framing varies, so leave headroom and check the actual counter before dispatch.
 */
export async function fitSummaryRequest(
	history: Message[],
	instructions: Message,
	prompt: string,
	handler: ApiHandler,
	metadata?: ApiHandlerCreateMessageMetadata,
): Promise<Message[] | undefined> {
	const model = handler.getModel?.()?.info
	const window = handler.getCondenseContextWindow?.() ?? model?.contextWindow ?? 128_000
	const reserve = Math.min(model?.maxTokens && model.maxTokens > 0 ? model.maxTokens : 4096, Math.floor(window / 2))
	const budget = Math.floor(window * 0.9) - reserve - 8 * (history.length + 2)
	if (!Number.isFinite(budget) || budget <= 0) return undefined
	const fixed = [
		{ type: "text" as const, text: prompt },
		...(metadata?.tools?.length ? [{ type: "text" as const, text: JSON.stringify(metadata.tools) }] : []),
	]
	const signal = metadata?.abortSignal
	let limit = Math.max(128, Math.min(100_000, budget * 3))
	for (let pass = 0; pass < 5; pass++) {
		if (signal?.aborted) return undefined
		const request = [...shorten(history, limit), instructions]
		const blocks = request.flatMap(({ content }) =>
			typeof content === "string" ? [{ type: "text" as const, text: content }] : content,
		)
		const count = handler.countTokens([...fixed, ...blocks])
		const tokens = await (signal ? detachOnAbort(count, signal) : count)
		if (tokens >= 0 && tokens <= budget) return request
		if (!Number.isFinite(tokens) || limit <= 128) return undefined
		limit = Math.max(128, Math.floor(limit * Math.min(0.5, budget / tokens)))
	}
	return undefined
}
