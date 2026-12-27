import { ProviderQuotaExhaustedError } from "../../api/providers/cli-subscription/errors"
import { CliProcessError } from "../../api/providers/cli-subscription/process"
import { getNumericHttpStatus } from "../../api/providers/utils/error-handler"
import type { ApiMessage } from "../task-persistence/apiMessages"

const recoverableStatuses = new Set([401, 402, 404, 408, 410, 429])
const recoverableCodes = new Set([
	"model_not_found",
	"model_unavailable",
	"model_not_available",
	"invalid_model",
	"insufficient_quota",
	"server_error",
	"econnrefused",
	"econnreset",
	"etimedout",
	"enotfound",
	"eai_again",
	"und_err_socket",
	"und_err_connect_timeout",
])
const connectionErrorNames = new Set(["TimeoutError", "APIConnectionError", "APIConnectionTimeoutError"])

/** Use structured provider failures. Generic request or tool errors keep their existing recovery path. */
export function isTaskProviderFailure(error: unknown): boolean {
	let current = error
	for (let depth = 0; depth < 5 && current && typeof current === "object"; depth++) {
		if (current instanceof ProviderQuotaExhaustedError) return true
		if (current instanceof CliProcessError) return current.reason === "inactive"
		const details = current as {
			cause?: unknown
			error?: unknown
			name?: unknown
			code?: unknown
			errorCode?: unknown
		}
		if (details.name === "AbortError") return false
		const status =
			getNumericHttpStatus(current) ?? (typeof details.errorCode === "number" ? details.errorCode : undefined)
		if (status !== undefined && (recoverableStatuses.has(status) || (status >= 500 && status < 600))) return true
		if (typeof details.name === "string" && connectionErrorNames.has(details.name)) return true
		if (typeof details.code === "string" && recoverableCodes.has(details.code.toLowerCase())) return true
		current = details.cause ?? details.error
	}
	return false
}

const providerReasoningBlocks = new Set(["reasoning", "thinking", "redacted_thinking", "thoughtSignature"])

/** Remove the previous provider's opaque data from the request copy. Keep tool calls and their results. */
export function portableFailoverHistory(
	messages: ApiMessage[],
	previousMessages: ReadonlySet<string | ApiMessage>,
): ApiMessage[] {
	return messages.flatMap((message) => {
		if (!previousMessages.has(message.messageId ?? message)) return [message]
		if (message.type === "reasoning") return []
		if (message.role !== "assistant") return [message]

		const {
			id: _id,
			assistantContentProvider: _provider,
			reasoningProvider: _reasoningProvider,
			reasoningOrigin: _reasoningOrigin,
			reasoning_details: _details,
			reasoning_content: _reasoning,
			...portable
		} = message
		if (!Array.isArray(portable.content)) return [portable]
		const content = portable.content.filter((block) => !providerReasoningBlocks.has(block.type))
		return content.length > 0 ? [{ ...portable, content }] : []
	})
}
