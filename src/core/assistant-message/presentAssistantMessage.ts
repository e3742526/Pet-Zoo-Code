// Compatibility facade for assistant message presentation, tool policy, and serial block dispatch.
import { markToolRejected } from "../task/toolExecutionContext"
import { DispatchState, transitionDispatch } from "../task/dispatchState"
import { serializeError } from "serialize-error"
import { Anthropic } from "@anthropic-ai/sdk"

import type { ToolName, ClineAsk, ToolProgressStatus } from "@roo-code/types"
import { TelemetryEventName } from "@roo-code/types"
import { TelemetryService } from "@roo-code/telemetry"
import { customToolRegistry } from "@roo-code/core"

import type { AutoApprovalContext, ToolResponse } from "../../shared/tools"
import { TOOL_ALIASES } from "../../shared/tools"
import { isMcpTool } from "../../utils/mcp-name"

import { buildAutoDenyReason } from "../auto-approval"

import { AskIgnoredError } from "../task/AskIgnoredError"
import type { Task } from "../task/Task"

import { isValidToolName, validateToolUse } from "../tools/validateToolUse"
import { buildToolRequirements, type RequestPolicySnapshot } from "../prompts/tools/effective-tool-policy"
import { formatResponse } from "../prompts/responses"
import { sanitizeToolUseId } from "../../utils/tool-id"

import { describeToolUse } from "./describeToolUse"
import { dispatchToolUse } from "./dispatchToolUse"
import { presentMcpToolUse } from "./presentMcpToolUse"
import type { AssistantMessageContent } from "./types"

/**
 * Maps a raw, potentially model-controlled tool name to a safe analytics key.
 * Never returns the raw name unless it is a known static tool, so an
 * arbitrary model-supplied string can never become a `toolsUsed` property key.
 */
export function toTelemetryToolName(
	toolName: string,
	isCustomTool: boolean,
	experiments?: Record<string, boolean>,
): ToolName {
	if (isCustomTool) {
		return "custom_tool"
	}

	if (toolName.startsWith("mcp_") || isMcpTool(toolName)) {
		return "use_mcp_tool"
	}

	if (Object.hasOwn(TOOL_ALIASES, toolName)) {
		return TOOL_ALIASES[toolName] as ToolName
	}

	if (isValidToolName(toolName, experiments)) {
		return toolName
	}

	return "invalid_tool_call"
}

/**
 * Processes and presents assistant message content to the user interface.
 *
 * This function is the core message handling system that:
 * - Sequentially processes content blocks from the assistant's response.
 * - Displays text content to the user.
 * - Executes tool use requests with appropriate user approval.
 * - Manages the flow of conversation by determining when to proceed to the next content block.
 * - Coordinates file system checkpointing for modified files.
 * - Controls the conversation state to determine when to continue to the next request.
 *
 * The function uses a locking mechanism to prevent concurrent execution and handles
 * partial content blocks during streaming. It's designed to work with the streaming
 * API response pattern, where content arrives incrementally and needs to be processed
 * as it becomes available.
 */

export async function presentAssistantMessage(
	cline: Task,
	policySnapshot: RequestPolicySnapshot,
	onFailure?: (error: unknown) => void,
) {
	if (cline.abort) {
		return
	}

	// Tool policy is frozen at request build; re-reading live settings here
	// would let a mid-request settings edit contradict this request's prompt.
	// The message must not end in "aborted" — the fire-and-forget wrapper
	// suppresses only that suffix, so a missing snapshot logs as a real failure.
	if (!policySnapshot) {
		throw new Error(
			`[presentAssistantMessage] task ${cline.taskId}.${cline.instanceId} missing request policy snapshot`,
		)
	}

	if (cline.dispatchState !== DispatchState.IDLE) {
		cline.pendingWork = { mode: "serial" }
		return
	}

	cline.dispatchState = transitionDispatch(cline.dispatchState, DispatchState.SERIAL)
	const owner = Symbol()
	cline.dispatchOwner = owner
	const isCurrent = () => cline.dispatchOwner === owner && !cline.abort && !cline.abandoned
	try {
		// Drain updates queued while the lock was held, including one that
		// arrives after the helper's final check but before this continuation.
		// The last pending check and the release below run in the same
		// synchronous step, so no update can be stranded behind the lock.
		do {
			await presentAssistantMessageBlock(cline, policySnapshot, isCurrent)
		} while (isCurrent() && cline.pendingWork)
	} catch (error) {
		if (isCurrent()) onFailure?.(error)
		throw error
	} finally {
		// Tool handlers and provider-state reads can reject. Never strand the
		// task behind a dispatch lock after the presenter has unwound.
		if (cline.dispatchOwner === owner) {
			cline.dispatchState = DispatchState.IDLE
			cline.dispatchOwner = undefined
		}
	}
}

async function presentAssistantMessageBlock(
	cline: Task,
	policySnapshot: RequestPolicySnapshot,
	isCurrent: () => boolean,
): Promise<void> {
	if (!isCurrent()) {
		return
	}

	// Each internal pass consumes the pending update. New updates arriving
	// during an awaited operation can request another pass.
	cline.pendingWork = null

	// An accepted completion closes dispatch, including blocks queued while the ask was open.
	if (
		cline.runState?.phase === "completed" ||
		cline.currentStreamingContentIndex >= cline.assistantMessageContent.length
	) {
		// This may happen if the last content block was completed before
		// streaming could finish. If streaming is finished, and we're out of
		// bounds then this means we already  presented/executed the last
		// content block and are ready to continue to next request.
		if (cline.didCompleteReadingStream) {
			cline.userMessageContentReady = true
		}

		return
	}

	let block: AssistantMessageContent
	try {
		// Performance optimization: Use shallow copy instead of deep clone.
		// The block is used read-only throughout this function - we never mutate its properties.
		// We only need to protect against the reference changing during streaming, not nested mutations.
		// This provides 80-90% reduction in cloning overhead (5-100ms saved per block).
		block = { ...cline.assistantMessageContent[cline.currentStreamingContentIndex] }
	} catch (error) {
		console.error(`ERROR cloning block:`, error)
		console.error(
			`Block content:`,
			JSON.stringify(cline.assistantMessageContent[cline.currentStreamingContentIndex], null, 2),
		)
		return
	}

	switch (block.type) {
		case "mcp_tool_use": {
			await presentMcpToolUse(cline, block, policySnapshot, isCurrent)
			break
		}
		case "text": {
			if (cline.didRejectTool || cline.didAlreadyUseTool) {
				break
			}

			let content = block.content

			if (content) {
				// Have to do this for partial and complete since sending
				// content in thinking tags to markdown renderer will
				// automatically be removed.
				// Strip any streamed <thinking> tags from text output.
				content = content.replace(/<thinking>\s?/g, "")
				content = content.replace(/\s?<\/thinking>/g, "")
			}

			await cline.say("text", content, undefined, block.partial)
			break
		}
		case "tool_use": {
			// Native tool calling is the only supported tool calling mechanism.
			// A tool_use block without an id is invalid and cannot be executed.
			const toolCallId = block.id
			if (!toolCallId) {
				const errorMessage =
					"Invalid tool call: missing tool_use.id. XML tool calls are no longer supported. Remove any XML tool markup (e.g. <read_file>...</read_file>) and use native tool calling instead."
				// Record a safe, static analytics key. Never key telemetry on the
				// model-reported tool name, which is untrusted here.
				try {
					cline.recordToolError("invalid_tool_call", errorMessage)
				} catch {
					// Best-effort only
				}
				cline.consecutiveMistakeCount++
				await cline.say("error", errorMessage)
				if (!isCurrent()) return
				cline.userMessageContent.push({ type: "text", text: errorMessage })
				cline.didAlreadyUseTool = true
				break
			}

			// Policy inputs come from the request's frozen snapshot, never from a
			// live provider-state re-read mid-stream.
			const { customModes, experiments: stateExperiments, disabledTools } = policySnapshot
			let taskMode: string
			try {
				taskMode = await cline.getTaskMode()
			} catch (error) {
				if (isCurrent() && !block.partial) {
					const message = error instanceof Error ? error.message : String(error)
					cline.pushToolResultToUserContent({
						type: "tool_result",
						tool_use_id: sanitizeToolUseId(toolCallId),
						content: formatResponse.toolError(message),
						is_error: true,
					})
				}
				break
			}
			if (!isCurrent()) return
			const toolDescription = () => describeToolUse(block, customModes)

			if (cline.didRejectTool) {
				// Ignore any tool content after user has rejected tool once.
				// For native tool calling, we must send a tool_result for every tool_use to avoid API errors
				const errorMessage = !block.partial
					? `Skipping tool ${toolDescription()} due to user rejecting a previous tool.`
					: `Tool ${toolDescription()} was interrupted and not executed due to user rejecting a previous tool.`

				cline.pushToolResultToUserContent({
					type: "tool_result",
					tool_use_id: sanitizeToolUseId(toolCallId),
					content: errorMessage,
					is_error: true,
				})

				break
			}

			// Track if we've already pushed a tool result for this tool call (native tool calling only)
			let hasToolResult = false

			// If this is a native tool call but the parser couldn't construct nativeArgs
			// (e.g., malformed/unfinished JSON in a streaming tool call), we must NOT attempt to
			// execute the tool. Instead, emit exactly one structured tool_result so the provider
			// receives a matching tool_result for the tool_use_id.
			//
			// This avoids executing an invalid tool_use block and prevents duplicate/fragmented
			// error reporting.
			if (!block.partial) {
				const customTool = stateExperiments?.customTools ? customToolRegistry.get(block.name) : undefined
				const isKnownTool = isValidToolName(String(block.name), stateExperiments)
				if (block.parseFailed || (isKnownTool && !block.nativeArgs && !customTool)) {
					cline.didToolFailInCurrentTurn = true
					const errorMessage =
						`Invalid tool call for '${block.name}': missing nativeArgs. ` +
						`This usually means the model streamed invalid or incomplete arguments and the call could not be finalized.`

					cline.consecutiveMistakeCount++
					try {
						cline.recordToolError(toTelemetryToolName(block.name, false, stateExperiments), errorMessage)
					} catch {
						// Best-effort only
					}

					// Push tool_result directly without setting didAlreadyUseTool so streaming can
					// continue gracefully.
					cline.pushToolResultToUserContent({
						type: "tool_result",
						tool_use_id: sanitizeToolUseId(toolCallId),
						content: formatResponse.toolError(errorMessage),
						is_error: true,
					})

					break
				}
			}

			if (!cline.activeToolContexts.has(toolCallId)) {
				cline.activeToolContexts.set(toolCallId, { toolCallId, didReject: false })
			}

			// Store approval feedback to merge into tool result (GitHub #10465)
			let approvalFeedback: { text: string; images?: string[] } | undefined

			const pushToolResult = (content: ToolResponse) => {
				if (!isCurrent()) return
				// Native tool calling: only allow ONE tool_result per tool call
				if (hasToolResult) {
					console.warn(
						`[presentAssistantMessage] Skipping duplicate tool_result for tool_use_id: ${toolCallId}`,
					)
					return
				}

				let resultContent: string
				let imageBlocks: Anthropic.ImageBlockParam[] = []

				if (typeof content === "string") {
					resultContent = content || "(tool did not return anything)"
				} else {
					const textBlocks = content.filter((item) => item.type === "text")
					imageBlocks = content.filter((item) => item.type === "image") as Anthropic.ImageBlockParam[]
					resultContent =
						textBlocks.map((item) => (item as Anthropic.TextBlockParam).text).join("\n") ||
						"(tool did not return anything)"
				}

				// Merge approval feedback into tool result (GitHub #10465)
				if (approvalFeedback) {
					const feedbackText = formatResponse.toolApprovedWithFeedback(approvalFeedback.text)
					resultContent = `${feedbackText}\n\n${resultContent}`
					if (approvalFeedback.images) {
						const feedbackImageBlocks = formatResponse.imageBlocks(approvalFeedback.images)
						imageBlocks = [...feedbackImageBlocks, ...imageBlocks]
					}
				}

				cline.pushToolResultToUserContent({
					type: "tool_result",
					tool_use_id: sanitizeToolUseId(toolCallId),
					content: resultContent,
				})

				if (imageBlocks.length > 0) {
					cline.userMessageContent.push(...imageBlocks)
				}

				hasToolResult = true
			}

			const askApproval = async (
				type: ClineAsk,
				partialMessage?: string,
				progressStatus?: ToolProgressStatus,
				isProtected?: boolean,
				autoApprovalContext?: AutoApprovalContext,
			) => {
				if (!isCurrent()) return false
				const { response, text, images, queuedMessageId, autoDenyDetail } = await cline.ask(
					type,
					partialMessage,
					false,
					progressStatus,
					isProtected || false,
					autoApprovalContext,
				)
				if (!isCurrent()) {
					if (queuedMessageId) cline.messageQueueService.releaseMessage(queuedMessageId)
					return false
				}

				if (response !== "yesButtonClicked") {
					// Automatic (policy) denial: scoped to this tool call, so no
					// `didRejectTool` (remaining tool calls in the turn proceed)
					// and no `user_feedback` say (the reason is system-generated).
					// Automatic denials never carry queued feedback — a queued
					// message forces a real ask.
					if (autoDenyDetail) {
						// `guard_unavailable` marks a guard-state inconsistency, not a
						// policy denial: the command never ran and a re-issue re-reads
						// the guard setting, so the payload must stay a retryable error
						// instead of carrying policy-denial advice.
						if (autoDenyDetail.kind === "guard_unavailable") {
							pushToolResult(formatResponse.toolError(buildAutoDenyReason(autoDenyDetail)))
						} else {
							pushToolResult(
								formatResponse.toolAutoDenied({
									reason: buildAutoDenyReason(autoDenyDetail),
									offendingCommand: autoDenyDetail.command,
									ruleId: autoDenyDetail.dcgRuleId,
								}),
							)
						}
						return false
					}

					// Handle both messageResponse and noButtonClicked with text.
					if (queuedMessageId) {
						const persisted = await cline.persistQueuedFeedbackAndAcknowledge(queuedMessageId, text, images)
						if (!persisted) {
							throw new Error(`Failed to persist queued approval feedback ${queuedMessageId}`)
						}
					} else if (text || images?.length) {
						await cline.say("user_feedback", text ?? "", images)
					}
					if (!isCurrent()) return false
					if (text || images?.length) {
						pushToolResult(formatResponse.toolResult(formatResponse.toolDeniedWithFeedback(text), images))
					} else {
						pushToolResult(formatResponse.toolDenied())
					}
					markToolRejected(cline, toolCallId)
					return false
				}

				// Store approval feedback to be merged into tool result (GitHub #10465)
				// Don't push it as a separate tool_result here - that would create duplicates.
				// The tool will call pushToolResult, which will merge the feedback into the actual result.
				if (queuedMessageId) {
					const persisted = await cline.persistQueuedFeedbackAndAcknowledge(queuedMessageId, text, images)
					if (!persisted) {
						throw new Error(`Failed to persist queued approval feedback ${queuedMessageId}`)
					}
				} else if (text || images?.length) {
					await cline.say("user_feedback", text ?? "", images)
				}
				if (text || images?.length) {
					approvalFeedback = { text: text ?? "", images }
				}

				return isCurrent()
			}

			const askFinishSubTaskApproval = async () => {
				// Ask the user to approve this task has completed, and he has
				// reviewed it, and we can declare task is finished and return
				// control to the parent task to continue running the rest of
				// the sub-tasks.
				const toolMessage = JSON.stringify({ tool: "finishTask" })
				return await askApproval("tool", toolMessage)
			}

			const handleError = async (action: string, error: Error) => {
				// Silently ignore AskIgnoredError - this is an internal control flow
				// signal, not an actual error. It occurs when a newer ask supersedes an older one.
				if (!isCurrent() || error instanceof AskIgnoredError) {
					return
				}
				cline.didToolFailInCurrentTurn = true
				const errorString = `Error ${action}: ${JSON.stringify(serializeError(error))}`

				await cline.say(
					"error",
					`Error ${action}:\n${error.message ?? JSON.stringify(serializeError(error), null, 2)}`,
				)

				pushToolResult(formatResponse.toolError(errorString))
			}

			// Validate tool use before execution - ONLY for complete (non-partial) blocks.
			// Validating partial blocks would cause validation errors to be thrown repeatedly
			// during streaming, pushing multiple tool_results for the same tool_use_id and
			// potentially causing the stream to appear frozen.
			if (!block.partial) {
				// Resolve aliases in includedTools before validation
				// e.g., "edit_file" should resolve to "apply_diff"
				const rawIncludedTools = policySnapshot.modelInfo?.includedTools
				const { resolveToolAlias } = await import("../prompts/tools/filter-tools-for-mode")
				if (!isCurrent()) return
				const includedTools = rawIncludedTools?.map((tool) => resolveToolAlias(tool))

				const isCustomTool = Boolean(stateExperiments?.customTools && customToolRegistry.has(block.name))

				try {
					// Build requirements through the shared policy module so every entry that
					// carries disabling weight — non-protocol disabled tools, and every excluded
					// tool, protocol entries included on that leg — reaches the validator, which
					// checks them before the always-available class. See
					// `buildToolRequirements` in effective-tool-policy.ts.
					const toolRequirements = buildToolRequirements(disabledTools, policySnapshot.modelInfo)

					validateToolUse(
						block.name as ToolName,
						taskMode,
						customModes ?? [],
						toolRequirements,
						block.params,
						stateExperiments,
						includedTools,
					)
				} catch (error) {
					if (!isCurrent()) return
					const message = error instanceof Error ? error.message : String(error)
					cline.didToolFailInCurrentTurn = true
					cline.consecutiveMistakeCount++
					// For validation errors (unknown tool, tool not allowed for mode), we need to:
					// 1. Send a tool_result with the error (required for native tool calling)
					// 2. NOT set didAlreadyUseTool = true (the tool was never executed, just failed validation)
					// This prevents the stream from being interrupted with "Response interrupted by tool use result"
					// which would cause the extension to appear to hang
					const errorContent = formatResponse.toolError(message)
					// Push tool_result directly without setting didAlreadyUseTool
					cline.pushToolResultToUserContent({
						type: "tool_result",
						tool_use_id: sanitizeToolUseId(toolCallId),
						content: typeof errorContent === "string" ? errorContent : "(validation error)",
						is_error: true,
					})

					// Record a safe failure key. Never key telemetry on the raw,
					// model-controlled tool name.
					cline.recordToolError(toTelemetryToolName(block.name, isCustomTool, stateExperiments), message)

					break
				}

				// Validation passed: record exactly one attempt at this single
				// central point. Individual tool handlers must not also record
				// usage, or the attempt would be double-counted.
				const recordName = toTelemetryToolName(block.name, isCustomTool, stateExperiments)
				cline.recordToolUsage(recordName)
				TelemetryService.instance.captureToolUsage(cline.taskId, recordName)

				// Track legacy format usage for read_file tool (for migration monitoring).
				// Model ids on telemetry events are non-policy labels: a live
				// `getModel()` read is fine where nothing about this request's tool
				// policy derives from the result.
				if (block.name === "read_file" && block.usedLegacyFormat) {
					TelemetryService.instance.captureEvent(TelemetryEventName.READ_FILE_LEGACY_FORMAT_USED, {
						taskId: cline.taskId,
						model: cline.api.getModel()?.id,
					})
				}
			}

			// Check for identical consecutive tool calls.
			if (!block.partial) {
				// Use the detector to check for repetition, passing the ToolUse
				// block directly.
				const repetitionCheck = cline.toolRepetitionDetector.check(block)

				// Soft block: do NOT involve the user. Return an error to the
				// model asking it to justify repeating the call (or try a
				// different approach). The detector keeps counting so continued
				// repetition will eventually escalate to a hard block.
				if (repetitionCheck.action === "soft_block") {
					pushToolResult(formatResponse.toolError(repetitionCheck.message))
					break
				}

				// Hard block: stop and ask the user for guidance.
				if (repetitionCheck.action === "hard_block") {
					// Handle repetition similar to mistake_limit_reached pattern.
					const { response, text, images } = await cline.ask(
						repetitionCheck.askUser.messageKey as ClineAsk,
						repetitionCheck.askUser.messageDetail.replace("{toolName}", block.name),
					)
					if (!isCurrent()) return

					if (response === "messageResponse") {
						// Add user feedback to userContent.
						cline.userMessageContent.push(
							{
								type: "text" as const,
								text: `Tool repetition limit reached. User feedback: ${text}`,
							},
							...formatResponse.imageBlocks(images),
						)

						// Add user feedback to chat.
						await cline.say("user_feedback", text, images)
						if (!isCurrent()) return
					}

					// Track tool repetition in telemetry via a named event.
					// The detector's hard limit is consecutiveMistakeLimit and it blocks when the
					// identical-call count reaches it, so that count equals the limit here.
					// consecutiveMistakeCount is unrelated and can be zero.
					TelemetryService.instance.captureConsecutiveMistakeError(
						cline.taskId,
						"tool_repetition",
						cline.consecutiveMistakeLimit,
						cline.consecutiveMistakeLimit,
					)

					// Return tool result message about the repetition
					pushToolResult(
						formatResponse.toolError(
							`Tool call repetition limit reached for ${block.name}. Please try a different approach.`,
						),
					)
					break
				}
			}

			await dispatchToolUse(
				cline,
				block,
				stateExperiments,
				taskMode,
				{
					askApproval,
					handleError,
					pushToolResult,
					askFinishSubTaskApproval,
					toolDescription,
					toolCallId,
				},
				isCurrent,
			)

			break
		}
	}

	if (!isCurrent()) return

	// NOTE: When tool is rejected, iterator stream is interrupted and it waits
	// for `userMessageContentReady` to be true. Future calls to present will
	// skip execution since `didRejectTool` and iterate until `contentIndex` is
	// set to message length and it sets userMessageContentReady to true itself
	// (instead of preemptively doing it in iterator).
	if (!block.partial || cline.didRejectTool || cline.didAlreadyUseTool) {
		// Block is finished streaming and executing.
		if (cline.currentStreamingContentIndex === cline.assistantMessageContent.length - 1) {
			// It's okay that we increment if !didCompleteReadingStream, it'll
			// just return because out of bounds and as streaming continues it
			// will call `presentAssitantMessage` if a new block is ready. If
			// streaming is finished then we set `userMessageContentReady` to
			// true when out of bounds. This gracefully allows the stream to
			// continue on and all potential content blocks be presented.
			// Last block is complete and it is finished executing
			cline.userMessageContentReady = true // Will allow `pWaitFor` to continue.
		}

		// Call next block if it exists (if not then read stream will call it
		// when it's ready).
		// Need to increment regardless, so when read stream calls this function
		// again it will be streaming the next block.
		cline.currentStreamingContentIndex++

		if (cline.currentStreamingContentIndex < cline.assistantMessageContent.length) {
			// There are already more content blocks to stream, so we'll call
			// this function ourselves.
			return await presentAssistantMessageBlock(cline, policySnapshot, isCurrent)
		} else {
			// CRITICAL FIX: If we're out of bounds and the stream is complete, set userMessageContentReady
			// This handles the case where assistantMessageContent is empty or becomes empty after processing
			if (cline.didCompleteReadingStream) {
				cline.userMessageContentReady = true
			}
		}
	}

	// Pending updates are drained by presentAssistantMessage, which owns the
	// lock and checks for them immediately before releasing it. The drain
	// re-enters the block helper with this request's policy snapshot, so
	// draining never re-reads live settings either.
}
