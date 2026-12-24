import { spawn } from "child_process"

import {
	ANTIGRAVITY_DEFAULT_EXECUTABLE,
	antigravityDefaultModelId,
	antigravityDefaultModelInfo,
	antigravityModels,
	providerIdentifiers,
	type ModelInfo,
} from "@roo-code/types"

import { checkContextWindowExceededError } from "../../core/context/context-management/context-error-handling"
import type { ApiHandlerOptions } from "../../shared/api"
import { getModelParams } from "../transform/model-params"

import { AntigravityEventReducer, parseAntigravityStderrError } from "./cli-subscription/antigravity-events"
import { CliSubscriptionHandler, type CliTurnEvent, type CliTurnRequest } from "./cli-subscription/base-handler"
import { createStructuredCliError, formatCliFailure, type CliFailureCommands } from "./cli-subscription/errors"
import { resolveCliExecutable } from "./cli-subscription/executable"
import { buildCliEnvironment, CliProcessError, runJsonlProcess } from "./cli-subscription/process"
import { mergeAbortSignalAndTimeout } from "./utils/abort-signal"

const LABEL = "Antigravity"

const COMMANDS: CliFailureCommands = {
	login: "agy",
	listModels: "agy models",
}

const MAX_BUILT_IN_TOOL_RETRIES = 1
const TOOL_PERMISSION_DENIED =
	/\b(?:permission denied|denied by (?:the )?permission (?:policy|rules?)|tool (?:access )?(?:was )?(?:denied|blocked))\b/i

/**
 * Permission rules that refuse every built-in tool action, in subagents too. A deny rule wins over
 * the allow rules and the `always-proceed` mode in the user's own Antigravity settings.
 *
 * agy 1.6.1 reports `unsandboxed(*)` as an invalid rule and ignores it; `command(*)` then refuses
 * `run_workflow` scripts. The rule stays for earlier releases, and its warning is removed from
 * failure details (see UNSANDBOXED_RULE_WARNING).
 */
const DENIED_PERMISSIONS = [
	"read_file(*)",
	"write_file(*)",
	"command(*)",
	"unsandboxed(*)",
	"mcp(*)",
	"read_url(*)",
	"execute_url(*)",
	"download_url(*)",
]

/**
 * Settings for this session only (never saved). `modelProvider: ""` keeps the turn on the
 * Antigravity subscription even when the user's settings.json selected `"gemini"` API-key mode.
 * `agentMode: ""` avoids the `"auto"` default in CLI 1.5.7+, `toolPermission: "strict"` blocks
 * every tool action even when allow rules match, and `notifications: false` prevents bell or
 * desktop alerts during headless turns.
 */
const SESSION_SETTINGS = JSON.stringify({
	modelProvider: "",
	agentMode: "",
	toolPermission: "strict",
	allowNonWorkspaceAccess: false,
	notifications: false,
	permissions: { deny: DENIED_PERMISSIONS },
})

/**
 * Environment for an Antigravity turn. Direct Gemini API keys are removed so the CLI uses the
 * Antigravity subscription instead of metered Gemini API keys.
 */
export function buildAntigravityEnvironment(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	const env = buildCliEnvironment(base)
	for (const key of Object.keys(env)) {
		const upper = key.toUpperCase()
		if (upper === "GEMINI_API_KEY" || upper === "GOOGLE_API_KEY") {
			delete env[key]
		}
	}
	return env
}

/**
 * Flags that turn `agy` into a model backend for one Zoo Code turn.
 *
 * Verified with agy 1.5.20. `request-review` alone is not enough: the headless CLI still read any
 * file on disk, and a subagent ran read-only shell commands. With the deny rules, file reads,
 * writes, and commands were refused, and the turn continued. `--mode plan` is not used: the CLI
 * reports that it has no effect together with `--disable-slash-commands`. The prompt goes through
 * stdin as one stream-json message, so its size is not limited by the command line.
 *
 * Checked again live with agy 1.6.1: write_file, read_file, run_command, and run_workflow were
 * refused in the turn and in a subagent. search_web and schedule still run; neither reads or
 * changes local files.
 */
export const ANTIGRAVITY_SESSION_FLAGS = ["--settings", SESSION_SETTINGS] as const
export const ANTIGRAVITY_RESTRICTION_FLAGS = [...ANTIGRAVITY_SESSION_FLAGS, "--disable-slash-commands"] as const

/** agy 1.6.1 prints this block on stderr for the `unsandboxed(*)` rule in SESSION_SETTINGS. */
const UNSANDBOXED_RULE_WARNING =
	/^warning: Invalid "unsandboxed" permission rules found[^\n]*\n(?:[ \t][^\n]*\n|[ \t]*\n)*Fix: [^\n]*\n?/m

const CONVERSATION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const CONVERSATION_CLEANUP_TIMEOUT_MS = 10_000

/**
 * Deletes the conversation that agy saved for one turn, with its subagent conversations. agy keeps
 * every print-mode turn, with the full prompt, in its conversation store; Dory Code keeps the task
 * history itself, as it does for the Muse and Vibe turns that write no session log. A failure only
 * leaves the conversation in place.
 */
export async function deleteAntigravityConversation(
	executable: string,
	conversationId: string | undefined,
	cwd: string,
): Promise<void> {
	if (!conversationId || !CONVERSATION_ID.test(conversationId)) return
	await new Promise<void>((resolve) => {
		const child = spawn(executable, ["conversations", "clean", "--yes", conversationId], {
			cwd,
			env: buildAntigravityEnvironment(),
			stdio: "ignore",
			windowsHide: true,
		})
		const timer = setTimeout(() => child.kill("SIGKILL"), CONVERSATION_CLEANUP_TIMEOUT_MS)
		timer.unref()
		const done = () => {
			clearTimeout(timer)
			resolve()
		}
		child.once("error", done)
		child.once("close", done)
	})
}

export class AntigravityHandler extends CliSubscriptionHandler {
	protected readonly providerId = providerIdentifiers.antigravity
	// agy can continue the transcript with invented results. Only Dory can supply the next turn.
	protected override readonly turnEndTags = ["</turn>", '<turn role="user"', "<tool_result ", "<tool_result>"]

	constructor(private readonly options: ApiHandlerOptions) {
		super()
	}

	override getModel() {
		const id = this.options.apiModelId || antigravityDefaultModelId
		const info: ModelInfo = Object.hasOwn(antigravityModels, id)
			? antigravityModels[id as keyof typeof antigravityModels]
			: antigravityDefaultModelInfo
		const params = getModelParams({
			format: "openai",
			modelId: id,
			model: info,
			settings: this.options,
			defaultTemperature: 0,
		})
		return { id, info, ...params }
	}

	/** Builds the `agy` arguments for one turn. The model ID already contains the effort level. */
	buildArgs(): string[] {
		return [
			"--input-format",
			"stream-json",
			"--output-format",
			"stream-json",
			// Internal retries and status updates can keep the inactivity watchdog alive.
			"--print-timeout",
			`${this.timeoutMs}ms`,
			"--model",
			this.getModel().id,
			...ANTIGRAVITY_RESTRICTION_FLAGS,
		]
	}

	protected async *runTurn(request: CliTurnRequest): AsyncGenerator<CliTurnEvent> {
		const executable = await resolveCliExecutable(
			this.options.antigravityExecutablePath,
			ANTIGRAVITY_DEFAULT_EXECUTABLE,
			LABEL,
		)

		// Status updates reset the process inactivity timer. Give both attempts one deadline.
		const signal = mergeAbortSignalAndTimeout(request.signal, this.timeoutMs)
		try {
			for (let attempt = 0; attempt <= MAX_BUILT_IN_TOOL_RETRIES; attempt++) {
				const prompt = attempt === 0 ? request.prompt : `${request.prompt}\n\n${request.builtInToolCorrection}`
				const retry = yield* this.runOnce(
					executable,
					prompt,
					{ ...request, signal },
					attempt < MAX_BUILT_IN_TOOL_RETRIES,
				)
				if (!retry) return
			}
		} catch (error) {
			if (
				error instanceof CliProcessError &&
				error.reason === "aborted" &&
				signal?.aborted &&
				signal.reason !== request.signal?.reason
			) {
				const seconds = this.timeoutMs / 1000
				throw new Error(
					`Antigravity timed out after ${seconds} second${seconds === 1 ? "" : "s"}. Retry the request or increase the API request timeout.`,
					{ cause: error },
				)
			}
			throw error
		}
	}

	private async *runOnce(
		executable: string,
		prompt: string,
		request: CliTurnRequest,
		allowToolCorrection: boolean,
	): AsyncGenerator<CliTurnEvent, boolean> {
		const reducer = new AntigravityEventReducer()
		try {
			return yield* this.consumeTurn(executable, prompt, request, allowToolCorrection, reducer)
		} finally {
			await deleteAntigravityConversation(executable, reducer.conversationId, request.workingDirectory)
		}
	}

	private async *consumeTurn(
		executable: string,
		prompt: string,
		request: CliTurnRequest,
		allowToolCorrection: boolean,
		reducer: AntigravityEventReducer,
	): AsyncGenerator<CliTurnEvent, boolean> {
		let output: "none" | "reasoning" | "text" = "none"
		let usage: Extract<CliTurnEvent, { type: "usage" }> | undefined

		for await (const item of runJsonlProcess({
			executable,
			args: this.buildArgs(),
			cwd: request.workingDirectory,
			env: buildAntigravityEnvironment(),
			stdin: JSON.stringify({ event: "user", message: { content: prompt } }) + "\n",
			signal: request.signal,
			inactivityTimeoutMs: this.timeoutMs,
			label: LABEL,
			// The conversation is deleted after the turn, so agy must have stopped writing it.
			waitForExit: true,
		})) {
			if (item.type === "event") {
				const events = reducer.consume(item.value)
				usage = events.find((event) => event.type === "usage") ?? usage
				for (const event of events) {
					if (event.type === "usage") continue
					if (event.type === "text" || output === "none") output = event.type
					// A result-only reply can contain a turn boundary. Preserve its total on early close.
					yield event.type === "text" && usage ? { ...event, resultUsage: usage } : event
				}
				continue
			}

			const canCorrectToolCall = allowToolCorrection && output !== "text" && reducer.builtInToolsUsed.length > 0
			if (reducer.succeeded) {
				if (usage) yield usage
				return canCorrectToolCall
			}

			const result = reducer.result
			const stderr = item.stderr.replace(UNSANDBOXED_RULE_WARNING, "")
			const stderrError = parseAntigravityStderrError(stderr)
			const summary = result
				? `the turn ended with status "${result.status}"${result.error ? `: ${result.error}` : ""}.`
				: stderrError
					? `${stderrError}.`
					: `the CLI exited (code ${item.exitCode ?? "none"}${item.signal ? `, signal ${item.signal}` : ""}) without a result.`
			const diagnostic = [reducer.errors, result?.response, stderr, ...item.nonJsonLines]
				.filter(Boolean)
				.join("\n")
			const message = formatCliFailure(LABEL, summary, diagnostic, COMMANDS)
			const reason = result?.error || stderrError
			const error = createStructuredCliError(message, reason)
			// The task condenses only when the stream rejects before its first chunk.
			if (output === "none" && checkContextWindowExceededError(error)) throw error

			if (usage) yield usage
			if (canCorrectToolCall && reason && TOOL_PERMISSION_DENIED.test(reason)) return true
			throw error
		}
		return false
	}
}
