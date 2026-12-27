import type OpenAI from "openai"
import { readReplayableResponsesReasoning } from "./responses-api-reasoning"
import { Anthropic } from "@anthropic-ai/sdk"

export type ResponsesApiMessage = Anthropic.Messages.MessageParam | OpenAI.Responses.ResponseReasoningItem

type UserPart = { type: "input_text"; text: string } | { type: "input_image"; image_url: string; detail?: "auto" }
type UserItem =
	{ role: "user"; content: UserPart[] } | { type: "function_call_output"; call_id: string; output: string }

/** Keep parallel function outputs together. Send their screenshots with the following user content. */
export function formatResponsesUserContent(
	content: Anthropic.MessageParam["content"],
	options: { normalizeCallId?: (id: string) => string; imageDetail?: "auto" } = {},
): UserItem[] {
	if (typeof content === "string") return [{ role: "user", content: [{ type: "input_text", text: content }] }]

	const items: UserItem[] = []
	let pending: UserPart[] = []
	const screenshots: UserPart[] = []
	function imagePart(image: Anthropic.ImageBlockParam): UserPart | undefined {
		if (image.source.type !== "base64") return undefined
		return {
			type: "input_image",
			image_url: "data:" + image.source.media_type + ";base64," + image.source.data,
			...(options.imageDetail && { detail: options.imageDetail }),
		}
	}

	for (const part of content) {
		if (part.type === "text") pending.push({ type: "input_text", text: part.text })
		else if (part.type === "image") {
			const image = imagePart(part)
			if (image) pending.push(image)
		} else if (part.type === "tool_result") {
			if (pending.length > 0) {
				items.push({ role: "user", content: pending })
				pending = []
			}
			const lines: string[] = []
			if (typeof part.content === "string") lines.push(part.content)
			else
				for (const block of part.content ?? []) {
					if (block.type === "text") lines.push(block.text)
					if (block.type !== "image") continue
					const image = imagePart(block)
					if (image) {
						screenshots.push(image)
						lines.push("(see following user message for image)")
					}
				}
			items.push({
				type: "function_call_output",
				call_id: options.normalizeCallId?.(part.tool_use_id) ?? part.tool_use_id,
				output: lines.join("\n") || "(empty)",
			})
		}
	}
	if (screenshots.length || pending.length) items.push({ role: "user", content: [...screenshots, ...pending] })
	return items
}

/**
 * Converts Anthropic-format messages to the OpenAI Responses API input format.
 *
 * Key differences from Chat Completions format:
 * - Content parts use { type: "input_text" } instead of { type: "text" }
 * - Images use { type: "input_image" } instead of { type: "image_url" }
 * - Tool results use { type: "function_call_output", call_id } instead of { role: "tool", tool_call_id }
 * - Tool uses become { type: "function_call", call_id, name, arguments } items
 * - System prompt goes via the `instructions` parameter, not as a message
 *
 * @param messages - Array of Anthropic MessageParam objects
 * @returns Array of Responses API input items
 */
export function convertToResponsesApiInput(messages: ResponsesApiMessage[], reasoningScope?: string): any[] {
	const input: any[] = []

	for (const message of messages) {
		const reasoning = readReplayableResponsesReasoning(message, reasoningScope)
		if (reasoning) {
			input.push(reasoning)
			continue
		}
		if (!("role" in message)) continue
		if (
			message.role === "assistant" &&
			"reasoning_details" in message &&
			Array.isArray(message.reasoning_details)
		) {
			for (const detail of message.reasoning_details) {
				const item = readReplayableResponsesReasoning(detail, reasoningScope)
				if (item) input.push(item)
			}
		}
		if (typeof message.content === "string") {
			if (message.role === "assistant") {
				// Assistant messages use output_text in the Responses API format
				input.push({
					type: "message",
					role: "assistant",
					content: [{ type: "output_text", text: message.content }],
				})
			} else {
				input.push({
					role: message.role,
					content: [{ type: "input_text", text: message.content }],
				})
			}
			continue
		}

		if (message.role === "assistant") {
			for (const part of message.content) {
				switch (part.type) {
					case "text":
						input.push({
							type: "message",
							role: "assistant",
							content: [{ type: "output_text", text: part.text }],
						})
						break
					case "tool_use":
						input.push({
							type: "function_call",
							call_id: part.id,
							name: part.name,
							arguments: typeof part.input === "string" ? part.input : JSON.stringify(part.input ?? {}),
						})
						break
					case "thinking":
						// Include reasoning if it has content
						if ((part as any).thinking && (part as any).thinking.trim().length > 0) {
							input.push({
								type: "message",
								role: "assistant",
								content: [{ type: "output_text", text: `[Thinking] ${(part as any).thinking}` }],
							})
						}
						break
				}
			}
		} else {
			input.push(...formatResponsesUserContent(message.content, { imageDetail: "auto" }))
		}
	}

	return input
}
