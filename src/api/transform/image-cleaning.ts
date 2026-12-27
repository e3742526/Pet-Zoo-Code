import { ApiMessage } from "../../core/task-persistence/apiMessages"

import { ApiHandler } from "../index"

/* Removes image blocks from messages if they are not supported by the Api Handler */
export function maybeRemoveImageBlocks(
	messages: ApiMessage[],
	apiHandler: ApiHandler,
	modelInfo = apiHandler.getModel().info,
): ApiMessage[] {
	// Check model capability ONCE instead of for every message
	const supportsImages = modelInfo.supportsImages

	if (supportsImages) return messages

	// Tool results can contain screenshots from an earlier, vision-capable model.
	const placeholder = () => ({ type: "text" as const, text: "[Referenced image in conversation]" })
	return messages.map((message) => {
		if (!Array.isArray(message.content)) return message
		const content = message.content.map((block) => {
			if (block.type === "image") return placeholder()
			if (block.type === "tool_result" && Array.isArray(block.content)) {
				return {
					...block,
					content: block.content.map((part) => (part.type === "image" ? placeholder() : part)),
				}
			}
			return block
		})
		return { ...message, content }
	})
}
