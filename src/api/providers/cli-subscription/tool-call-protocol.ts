/**
 * Text protocol that lets a subscription CLI request Zoo Code tools.
 *
 * The Muse Code and Antigravity CLIs cannot accept caller-defined function tools. Zoo Code
 * therefore switches off their built-in tools, describes its own tools in the prompt, and asks
 * the model to write each call as a tagged JSON object. This module parses those blocks out of
 * the streamed text so that Zoo Code can run the calls through its normal tool pipeline.
 */

export const TOOL_CALL_OPEN_TAG = "<zoo_tool_call>"
export const TOOL_CALL_CLOSE_TAG = "</zoo_tool_call>"

export interface ParsedToolCall {
	name: string
	/** JSON-encoded argument object. */
	arguments: string
}

export type ToolCallProtocolEvent = { type: "text"; text: string } | ({ type: "tool_call" } & ParsedToolCall)

/**
 * Returns the index after the JSON object that starts at `start`, or -1 when the object is not
 * complete yet. Braces inside JSON strings are ignored, so file contents that contain braces or
 * the protocol tags do not end the object early.
 */
export function findJsonObjectEnd(source: string, start: number): number {
	let depth = 0
	let inString = false
	let escaped = false

	for (let index = start; index < source.length; index++) {
		const char = source[index]

		if (inString) {
			if (escaped) {
				escaped = false
			} else if (char === "\\") {
				escaped = true
			} else if (char === '"') {
				inString = false
			}
			continue
		}

		if (char === '"') {
			inString = true
		} else if (char === "{") {
			depth++
		} else if (char === "}") {
			depth--
			if (depth === 0) {
				return index + 1
			}
		}
	}

	return -1
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

const NAME_KEYS = new Set(["name", "tool", "tool_name"])

/**
 * Accepts `{ name, arguments }` and the common variants that models produce
 * (`input`/`parameters`/`args`, arguments encoded as a JSON string, or arguments written next to
 * the name without an argument object).
 */
export function normalizeToolCallPayload(raw: unknown): ParsedToolCall | undefined {
	if (!isRecord(raw)) {
		return undefined
	}

	const name = raw.name ?? raw.tool ?? raw.tool_name
	if (typeof name !== "string" || name.trim() === "") {
		return undefined
	}

	let args: unknown =
		raw.arguments ??
		raw.input ??
		raw.parameters ??
		raw.args ??
		// Live GLM 5.3 Flash replies through Vibe 3.2.7 wrote `{"name": ..., "command": ...}`.
		Object.fromEntries(Object.entries(raw).filter(([key]) => !NAME_KEYS.has(key)))
	if (typeof args === "string") {
		try {
			args = args.trim() === "" ? {} : JSON.parse(args)
		} catch {
			return undefined
		}
	}

	if (!isRecord(args)) {
		return undefined
	}

	return { name: name.trim(), arguments: JSON.stringify(args) }
}

/** Length of the longest suffix of `text` that is a proper prefix of `tag`. */
function partialTagSuffixLength(text: string, tag: string): number {
	const max = Math.min(text.length, tag.length - 1)
	for (let length = max; length > 0; length--) {
		if (tag.startsWith(text.slice(text.length - length))) {
			return length
		}
	}
	return 0
}

// Text allowed between the open tag and the JSON object (whitespace and an optional code fence).
const BEFORE_JSON = /^\s*(?:```(?:json)?\s*)?$/
const JSON_FENCE = "```json"

/** True when more text could still turn `text` into an allowed prefix of the JSON object. */
function mayStillPrecedeJson(text: string): boolean {
	return BEFORE_JSON.test(text) || JSON_FENCE.startsWith(text.trimStart())
}
// Text allowed between the JSON object and the close tag.
const AFTER_JSON = /^\s*(?:```\s*)?/

/**
 * Incremental parser for streamed model text.
 *
 * Text is released as soon as it cannot be the start of a tool call block. A block is released
 * as one `tool_call` event when its JSON object is complete. A block that is not valid is
 * released as plain text. Optional turn markers exclude simulated conversation history.
 */
export class ToolCallStreamParser {
	private buffer = ""
	private inToolCall = false
	private ended = false

	constructor(private readonly turnEndTags: readonly string[] = []) {}

	get turnEnded(): boolean {
		return this.ended
	}

	push(delta: string): ToolCallProtocolEvent[] {
		if (this.ended) return []
		this.buffer += delta
		return this.drain(false)
	}

	finish(): ToolCallProtocolEvent[] {
		return this.ended ? [] : this.drain(true)
	}

	private drain(final: boolean): ToolCallProtocolEvent[] {
		const events: ToolCallProtocolEvent[] = []

		while (true) {
			if (!this.inToolCall) {
				const openIndex = this.buffer.indexOf(TOOL_CALL_OPEN_TAG)
				if (openIndex === -1) {
					return this.releaseText(events, final)
				}

				this.emitText(events, this.buffer.slice(0, openIndex))
				if (this.ended) {
					this.buffer = ""
					return events
				}
				this.buffer = this.buffer.slice(openIndex + TOOL_CALL_OPEN_TAG.length)
				this.inToolCall = true
				continue
			}

			const braceIndex = this.buffer.indexOf("{")
			if (braceIndex === -1 || !BEFORE_JSON.test(this.buffer.slice(0, braceIndex))) {
				if (!final && braceIndex === -1 && mayStillPrecedeJson(this.buffer)) {
					return events
				}
				// Abandon only this malformed open tag so any later tool call in the buffer is still parsed.
				this.emitText(events, TOOL_CALL_OPEN_TAG)
				this.inToolCall = false
				if (this.ended) {
					this.buffer = ""
					return events
				}
				continue
			}

			const jsonEnd = findJsonObjectEnd(this.buffer, braceIndex)
			if (jsonEnd === -1) {
				if (!final) return events
				this.emitText(events, TOOL_CALL_OPEN_TAG)
				this.inToolCall = false
				if (this.ended) {
					this.buffer = ""
					return events
				}
				continue
			}

			const rest = this.buffer.slice(jsonEnd)
			const separator = AFTER_JSON.exec(rest)?.[0] ?? ""
			const afterSeparator = rest.slice(separator.length)
			const closeMayFollow =
				(afterSeparator.length < TOOL_CALL_CLOSE_TAG.length &&
					TOOL_CALL_CLOSE_TAG.startsWith(afterSeparator)) ||
				(afterSeparator.length < 3 && "```".startsWith(afterSeparator))
			if (!final && closeMayFollow) {
				// The closing fence or close tag may still be on its way.
				return events
			}

			let call: ParsedToolCall | undefined
			try {
				call = normalizeToolCallPayload(JSON.parse(this.buffer.slice(braceIndex, jsonEnd)))
			} catch {
				call = undefined
			}
			if (!call) {
				this.emitText(events, TOOL_CALL_OPEN_TAG)
				this.inToolCall = false
				if (this.ended) {
					this.buffer = ""
					return events
				}
				continue
			}

			events.push({ type: "tool_call", ...call })
			const hadOpeningFence = this.buffer.slice(0, braceIndex).includes("```")
			const hasClosingFence = separator.includes("```")
			const consumed = afterSeparator.startsWith(TOOL_CALL_CLOSE_TAG)
				? jsonEnd + separator.length + TOOL_CALL_CLOSE_TAG.length
				: hadOpeningFence && hasClosingFence
					? jsonEnd + separator.length
					: jsonEnd
			this.buffer = this.buffer.slice(consumed)
			this.inToolCall = false
		}
	}

	/** Check plain text, including malformed calls, but never scan the arguments of a valid call. */
	private emitText(events: ToolCallProtocolEvent[], text: string): void {
		for (const tag of this.turnEndTags) {
			const index = text.indexOf(tag)
			if (index >= 0) {
				text = text.slice(0, index)
				this.ended = true
			}
		}
		if (text) events.push({ type: "text", text })
	}

	private releaseText(events: ToolCallProtocolEvent[], final: boolean): ToolCallProtocolEvent[] {
		const text = this.inToolCall ? TOOL_CALL_OPEN_TAG + this.buffer : this.buffer
		this.inToolCall = false
		// A boundary can straddle two deltas, including one that contains a malformed call.
		let held = 0
		if (!final) {
			held = partialTagSuffixLength(text, TOOL_CALL_OPEN_TAG)
			for (const tag of this.turnEndTags) held = Math.max(held, partialTagSuffixLength(text, tag))
		}
		this.emitText(events, text.slice(0, text.length - held))
		this.buffer = this.ended ? "" : text.slice(text.length - held)
		return events
	}
}
