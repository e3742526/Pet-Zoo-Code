import type { CliTurnEvent } from "./base-handler"

/**
 * Reduces `vibe --output streaming` output to Zoo Code stream events, and reads the `export.json`
 * file that `--output-dir` writes when the run ends.
 *
 * Qualified against Vibe 2.26.1 (legacy harness) and 3.2.7 (Unified Harness). stdout holds one
 * completed history entry per line, so text arrives one whole message at a time:
 * - `{"type":"message","role":"assistant","content":[{"type":"text","text":...}]}`
 * - `{"type":"reasoning","text":...}`
 * - `{"type":"effect","title":<label>,"detail":{"toolName":...},"state":{"status":...}}` for a
 *   native tool call. Vibe 3.2.7 sets `title` to display text, such as "Searching for relevant
 *   tools", and puts the tool name in `detail.toolName`.
 *
 * Vibe 3.2.7 writes no entry for a `run_typescript` call. The turn limit is then the only sign of
 * the call. Token usage and the run outcome are only in `export.json`.
 */

export interface VibeRunExport {
	/** For example `finished`, `turn_limit`, `config_error`, or `infrastructure_failure`. */
	outcome: string
	errorMessage?: string
	errorCode?: string
	usage?: { inputTokens: number; outputTokens: number; cachedInputTokens: number }
	/** Configuration notices. Vibe also writes each one to stderr. */
	warnings: string[]
}

/** Vibe writes its own notices as assistant messages, for example when it reaches the turn limit. */
const STOP_EVENT_PREFIX = "<vibe_stop_event>"
/**
 * The Unified Harness tool that lists the functions `run_typescript` can call. It reads nothing
 * outside Vibe and changes nothing, so a completed call is a missed protocol, not a hole.
 */
const DISCOVERY_TOOL = "search_tool_functions"
/** Name recorded for a native call that left no entry on stdout. */
const HIDDEN_NATIVE_CALL = "run_typescript"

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
			const toolName = isRecord(entry.detail) ? entry.detail.toolName : undefined
			const name =
				typeof toolName === "string" ? toolName : typeof entry.title === "string" ? entry.title : "unknown"
			if ((isRecord(entry.state) && entry.state.status === "failed") || name === DISCOVERY_TOOL) {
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

	/**
	 * Call when the run stopped at the turn limit. With `--max-turns 1`, only a native tool call
	 * reaches the limit, so a limit without an effect entry means a call that Vibe did not report.
	 * It is counted as refused: the sandbox of `run_typescript` has no file, process, or network
	 * access, and the tools it can call keep their `never` permission.
	 */
	recordTurnLimit(): void {
		if (this.refusedToolCalls.length === 0 && !this.executedToolCall) {
			this.refusedToolCalls.push(HIDDEN_NATIVE_CALL)
		}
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
	const warnings = Array.isArray(parsed.warnings) ? parsed.warnings : []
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
		warnings: warnings.flatMap((warning) =>
			isRecord(warning) && typeof warning.message === "string" ? [warning.message] : [],
		),
	}
}
