import type { CliTurnEvent } from "./base-handler"

/**
 * Reduces `vibe --output streaming` output to Zoo Code stream events, and reads the `export.json`
 * file that `--output-dir` writes when the run ends.
 *
 * Qualified against Vibe 2.26.1 (legacy harness). stdout holds one completed history entry per
 * line, so text arrives one whole message at a time:
 * - `{"type":"message","role":"assistant","content":[{"type":"text","text":...}]}`
 * - `{"type":"reasoning","text":...}`
 * - `{"type":"effect","title":<tool>,"state":{"status":...}}` for a native tool call.
 *
 * Token usage and the run outcome are only in `export.json`.
 */

export interface VibeRunExport {
	/** For example `finished`, `turn_limit`, `config_error`, or `infrastructure_failure`. */
	outcome: string
	errorMessage?: string
	errorCode?: string
	usage?: { inputTokens: number; outputTokens: number; cachedInputTokens: number }
}

/** Vibe writes its own notices as assistant messages, for example when it reaches the turn limit. */
const STOP_EVENT_PREFIX = "<vibe_stop_event>"

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

function numberOrZero(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0
}

export class VibeEventReducer {
	private readonly seenEntries = new Set<string>()
	/** Names of native tool calls that Vibe refused. */
	readonly refusedToolCalls: string[] = []
	/** Name of a native tool call that Vibe did not report as failed. */
	executedToolCall: string | undefined

	consume(entry: unknown): CliTurnEvent[] {
		if (!isRecord(entry) || entry.generationStatus !== "completed") return []
		if (typeof entry.id === "string") {
			if (this.seenEntries.has(entry.id)) return []
			this.seenEntries.add(entry.id)
		}

		if (entry.type === "effect") {
			const name = typeof entry.title === "string" ? entry.title : "unknown"
			if (isRecord(entry.state) && entry.state.status === "failed") {
				this.refusedToolCalls.push(name)
			} else {
				this.executedToolCall ??= name
			}
			return []
		}

		if (entry.type === "reasoning") {
			return typeof entry.text === "string" && entry.text ? [{ type: "reasoning", text: entry.text }] : []
		}

		if (entry.type !== "message" || entry.role !== "assistant" || !Array.isArray(entry.content)) return []

		const text = entry.content
			.map((block) =>
				isRecord(block) && block.type === "text" && typeof block.text === "string" ? block.text : "",
			)
			.join("")
		if (!text || text.startsWith(STOP_EVENT_PREFIX)) return []
		return [{ type: "text", text }]
	}
}

/** Parses `export.json`. Returns undefined when the text is not a run export. */
export function parseVibeRunExport(source: string): VibeRunExport | undefined {
	let parsed: unknown
	try {
		parsed = JSON.parse(source)
	} catch {
		return undefined
	}
	if (!isRecord(parsed) || typeof parsed.outcome !== "string") return undefined

	const error = isRecord(parsed.error) ? parsed.error : undefined
	const usage = isRecord(parsed.usage) ? parsed.usage : undefined
	return {
		outcome: parsed.outcome,
		errorMessage: typeof error?.message === "string" ? error.message : undefined,
		errorCode: typeof error?.code === "string" ? error.code : undefined,
		usage: usage
			? {
					inputTokens: numberOrZero(usage.input_tokens),
					outputTokens: numberOrZero(usage.output_tokens),
					cachedInputTokens: numberOrZero(usage.cached_input_tokens),
				}
			: undefined,
	}
}
