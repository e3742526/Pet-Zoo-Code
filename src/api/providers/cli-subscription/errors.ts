import { CONTEXT_WINDOW_EXCEEDED_STATUS } from "../../../core/context/context-management/context-error-handling"

export interface CliFailureCommands {
	/** Command that signs the user in, for example `muse login`. */
	login: string
	/** Command that lists models, for example `agy models`. */
	listModels: string
	/** Command that shows the subscription allowance, when the CLI has one. */
	usage?: string
}

const MAX_DIAGNOSTIC_CHARS = 1_500

/** A provider rejected the turn because its allowance is exhausted. A short retry cannot fix it. */
export class ProviderQuotaExhaustedError extends Error {
	override readonly name = "ProviderQuotaExhaustedError"
}

const QUOTA_EXHAUSTED_PATTERN =
	/\b(?:subscription (?:quota|allowance|limit) (?:exhausted|exceeded|reached)|quota (?:exhausted|exceeded)|plan(?:'s)? quota)\b/i
const RESOURCE_EXHAUSTED_QUOTA_PATTERN =
	/\bRESOURCE_EXHAUSTED\b[\s\S]*\b(?:quota|allowance|plan|daily|weekly|credits)\b/i
const CONTEXT_OVERFLOW_PATTERN =
	/\b(?:context_length_exceeded|context_too_long|context[_\s-]*overflow|context (?:length|window) exceeded|prompt is too long|exceeds? (?:the )?(?:maximum|model(?:'s)?) (?:context|input|number of tokens)|maximum context length|too many tokens)\b/i
const RATE_LIMIT_PATTERN = /\b(?:API error 429|rate[_\s-]*limit(?:_error|ed)?|too many requests|RESOURCE_EXHAUSTED)\b/i
const AUTH_FAILURE_PATTERN =
	/\b(?:API error 401|missing meta credentials|missing mistral_api_key|authentication (?:required|expired|failed)|not (?:logged|signed) in|unauthenticated|unauthorized|login required|invalid[_\s-]*api[_\s-]*key)\b/i
const MODEL_UNAVAILABLE_PATTERN =
	/\b(?:unknown model|model not found|model[_\s-]*not[_\s-]*found|model[_\s-]*(?:is[_\s-]*not[_\s-]*)?available|model[_\s-]*unavailable|invalid[_\s-]*model|not recognized as a known model)\b/i
const SERVER_ERROR_PATTERN =
	/(?:^server_error(?:\s*:|$)|\bAPI error 5\d\d\b|\b(?:INTERNAL|UNAVAILABLE|DEADLINE_EXCEEDED|backend_error|internal_error)\b)/i

function isCliQuotaExhausted(reason: string): boolean {
	return QUOTA_EXHAUSTED_PATTERN.test(reason) || RESOURCE_EXHAUSTED_QUOTA_PATTERN.test(reason)
}

/** Uses the known rate-limit status while allowing a quota diagnostic to identify plan exhaustion. */
export function createCliRateLimitError(message: string, reason?: string): Error {
	if (reason && isCliQuotaExhausted(reason)) return new ProviderQuotaExhaustedError(message)
	return new Error(message, { cause: { status: 429, code: "rate_limit" } })
}

/**
 * Attaches `CONTEXT_WINDOW_EXCEEDED_STATUS` and ensures the message matches
 * `checkContextWindowExceededError` so the task condenses context automatically.
 */
export function createCliContextWindowError(message: string): Error {
	const normalized = /\bcontext\s*(?:length|window)\b|\btoo\s*many\s*tokens?\b/i.test(message)
		? message
		: `Context window exceeded. ${message}`
	return Object.assign(new Error(normalized), { status: CONTEXT_WINDOW_EXCEEDED_STATUS })
}

/**
 * Classifies a structured failure reason reported by a CLI (never raw stderr/stdout, which can
 * echo prompt text) so quota exhaustion, context condensation, and backup profile failover work.
 */
export function createStructuredCliError(message: string, structuredReason: string | undefined): Error {
	if (!structuredReason) {
		return new Error(message)
	}
	if (isCliQuotaExhausted(structuredReason)) {
		return new ProviderQuotaExhaustedError(message)
	}
	if (CONTEXT_OVERFLOW_PATTERN.test(structuredReason)) {
		return createCliContextWindowError(message)
	}
	if (RATE_LIMIT_PATTERN.test(structuredReason)) {
		return createCliRateLimitError(message)
	}
	if (AUTH_FAILURE_PATTERN.test(structuredReason)) {
		return new Error(message, { cause: { status: 401 } })
	}
	if (MODEL_UNAVAILABLE_PATTERN.test(structuredReason)) {
		return new Error(message, { cause: { code: "model_unavailable" } })
	}
	if (SERVER_ERROR_PATTERN.test(structuredReason)) {
		return new Error(message, { cause: { code: "server_error" } })
	}
	return new Error(message)
}

/**
 * Gives a next step for a CLI failure. Diagnostics can echo prompt text or tool output, so only
 * known phrases are matched and the caller decides how much of the diagnostic to show.
 */
export function getCliFailureHint(diagnostic: string, commands: CliFailureCommands): string | undefined {
	const text = diagnostic.toLowerCase()
	const contains = (patterns: string[]) => patterns.some((pattern) => text.includes(pattern))

	if (
		contains([
			"missing meta credentials",
			"not logged in",
			"not signed in",
			"authentication required",
			"authentication expired",
			"unauthorized",
			"unauthenticated",
			"login required",
			"please log in",
			"please sign in",
			"missing mistral_api_key",
			"invalid api key",
		])
	) {
		return `Sign in again with \`${commands.login}\` in a terminal.`
	}
	if (
		contains([
			"subscription limit",
			"subscription allowance",
			"quota exceeded",
			"quota",
			"rate limit",
			"resource_exhausted",
			"resource exhausted",
		])
	) {
		return commands.usage
			? `The subscription allowance may be used up. Check it with \`${commands.usage}\`.`
			: "The subscription allowance or rate limit may be used up. Wait and try again."
	}
	if (
		contains(["unknown model", "model not found", "model is not available", "model unavailable", "invalid model"])
	) {
		return `The selected model is not available. List the available models with \`${commands.listModels}\`.`
	}
	if (contains(["connection refused", "failed to connect", "network error", "dns error", "timed out", "timeout"])) {
		return "The CLI reported a network problem. Check the connection and try again."
	}
	return undefined
}

/** Builds the error message for a failed CLI turn. */
export function formatCliFailure(
	label: string,
	summary: string,
	diagnostic: string,
	commands: CliFailureCommands,
): string {
	const hint = getCliFailureHint(`${summary}\n${diagnostic}`, commands)
	const detail = diagnostic.trim().slice(-MAX_DIAGNOSTIC_CHARS)
	return [`${label}: ${summary}`, hint, detail ? `Details:\n${detail}` : undefined].filter(Boolean).join("\n\n")
}
