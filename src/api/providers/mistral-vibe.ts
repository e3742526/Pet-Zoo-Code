import { promises as fs } from "fs"
import * as os from "os"
import * as path from "path"

import {
	MISTRAL_VIBE_DEFAULT_EXECUTABLE,
	mistralVibeCustomModelInfo,
	mistralVibeDefaultModelId,
	mistralVibeModels,
	providerIdentifiers,
	type ModelInfo,
} from "@roo-code/types"

import type { ApiHandlerOptions } from "../../shared/api"
import { getModelParams } from "../transform/model-params"

import { CliSubscriptionHandler, type CliTurnEvent, type CliTurnRequest } from "./cli-subscription/base-handler"
import {
	createCliContextWindowError,
	createCliRateLimitError,
	createStructuredCliError,
	formatCliFailure,
	type CliFailureCommands,
} from "./cli-subscription/errors"
import { expandHomeDirectory, resolveCliExecutable } from "./cli-subscription/executable"
import { buildCliEnvironment, runJsonlProcess, type CliProcessExit } from "./cli-subscription/process"
import { TOOL_CALL_CLOSE_TAG, TOOL_CALL_OPEN_TAG, ToolCallStreamParser } from "./cli-subscription/tool-call-protocol"
import { parseVibeRunExport, VibeEventReducer, type VibeRunExport } from "./cli-subscription/vibe-events"
import { OutputTokenLimitError } from "./utils/output-token-limit-error"

const LABEL = "Mistral Vibe"

const COMMANDS: CliFailureCommands = {
	login: "vibe --setup",
	listModels: "vibe",
}

export const MISTRAL_VIBE_COMMON_RESTRICTION_FLAGS = [
	"--enabled-tools",
	"zoo_no_tools",
	"--disabled-tools",
	"re:.*",
	"--max-turns",
	"1",
] as const

/**
 * Flags that turn `vibe` into a model backend for one Zoo Code turn.
 *
 * Verified with Vibe 2.26.1. The legacy harness with an allowlist that matches no tool registers
 * no tools: native calls to bash, write_file, and run_typescript failed as unknown tools, and a
 * request used about 6,400 fewer input tokens than with the default harness.
 *
 * Vibe 3.2.7 removed `--legacy-harness`. Its Unified Harness ignores the tool allowlist and
 * `system_prompt_id`: it still offers search_tool_functions, run_typescript, read_file, write_file,
 * edit, bash, and skill. The isolated configuration denies the file, shell, and skill calls at the
 * permission layer (checked with forced calls from a local mock server), and
 * `--system-prompt-file` replaces Vibe's own instructions with UNIFIED_SYSTEM_PROMPT.
 */
export const MISTRAL_VIBE_RESTRICTION_FLAGS = ["--legacy-harness", ...MISTRAL_VIBE_COMMON_RESTRICTION_FLAGS] as const

const DENIED_VIBE_TOOLS = [
	"ask_user_question",
	"bash",
	"bash_log_file",
	"bash_output",
	"bash_sessions",
	"bash_stdin",
	"edit",
	"git_bash",
	"git_bash_log_file",
	"git_bash_output",
	"git_bash_sessions",
	"git_bash_stdin",
	"grep",
	"powershell",
	"powershell_log_file",
	"powershell_output",
	"powershell_sessions",
	"powershell_stdin",
	"read_file",
	"skill",
	"task",
	"todo",
	"web_fetch",
	"web_search",
	"write_file",
] as const
const LEGACY_HARNESS_UNSUPPORTED_STDERR =
	/^(?:[^\r\n]*?\berror:\s*)?(?:unrecognized arguments|unexpected argument|no such option|unknown option)[^\r\n]*--legacy-harness(?=[\s'".,:]|$)/im
const DEFAULT_MISTRAL_API_BASE = "https://api.mistral.ai/v1"

// Repeat the format after the conversation so it stays close to the response on long turns.
const TOOL_REPLY = [
	"Start your answer with the literal text below. Replace NAME with a tool from <zoo_tools> and fill in its arguments.",
	TOOL_CALL_OPEN_TAG,
	'{"name":"NAME","arguments":{}}',
	TOOL_CALL_CLOSE_TAG,
	"Stop after the block. Do not announce a plan or invoke a native function.",
].join("\n")

const MAX_BUILT_IN_TOOL_RETRIES = 1
/** Stops the legacy harness from summarizing the prompt. Zoo Code manages the context itself. */
const VIBE_COMPACTION_OFF_THRESHOLD = 1_000_000_000
const SYSTEM_PROMPT_ID = "zoo-host"
const SYSTEM_PROMPT =
	"You are the model behind a host application. Follow the instructions in the user message exactly.\n"
/**
 * Replaces Vibe's instructions in the Unified Harness, which keeps its own tool and date guidance
 * around this text. In a live check with Vibe 3.2.7, GLM 5.3 Flash wrote a tool call block in 9 of
 * 9 replies with this prompt and in 1 of 3 without it; Mistral Medium 3.5 wrote one in 3 of 3.
 */
const UNIFIED_SYSTEM_PROMPT = [
	"You are the model behind Dory Code, a coding assistant in VS Code. Dory Code runs every tool, not you.",
	"Your native functions (run_typescript, search_tool_functions, skill, read_file, write_file, edit, bash, and all others) are switched off for this request. A native function call fails, returns nothing, and ends your reply. Never call one, not even to read the current date or time.",
	`The user message contains <zoo_host_protocol>, the Dory Code tools in <zoo_tools>, the Dory Code instructions, and the conversation. Follow <zoo_host_protocol> exactly: write each Dory Code tool call as plain text in a ${TOOL_CALL_OPEN_TAG} block, then stop.`,
	"",
].join("\n")
/** Path of UNIFIED_SYSTEM_PROMPT in a Vibe home made by createVibeHome. */
const UNIFIED_SYSTEM_PROMPT_FILE = path.join("prompts", "dory-unified.md")

/**
 * Extracts a custom HTTPS `api_base` for the `mistral` provider from `~/.vibe/config.toml` when
 * `vibe --setup` persisted dedicated-tenant domains via `/api/vibe/whoami`.
 */
export function extractMistralProviderApiBase(tomlSource: string): string | undefined {
	let inProvidersEntry = false
	let providerName: string | undefined
	let apiBase: string | undefined

	const sanitizeCandidate = (candidate: string | undefined): string | undefined => {
		if (!candidate) return undefined
		const trimmed = candidate.trim().replace(/\/+$/, "")
		if (!trimmed || trimmed === DEFAULT_MISTRAL_API_BASE || trimmed.includes("..")) return undefined
		try {
			const parsed = new URL(trimmed)
			if (parsed.protocol !== "https:" || !parsed.host) {
				return undefined
			}
			return trimmed
		} catch {
			return undefined
		}
	}

	for (const rawLine of tomlSource.split(/\r?\n/)) {
		const line = rawLine.replace(/#.*$/, "").trim()
		if (!line) continue

		const arrayHeader = /^\[\[\s*([^\]]+?)\s*\]\]$/.exec(line)
		if (arrayHeader) {
			if (inProvidersEntry && providerName === providerIdentifiers.mistral) {
				const resolved = sanitizeCandidate(apiBase)
				if (resolved) return resolved
			}
			inProvidersEntry = arrayHeader[1] === "providers"
			providerName = undefined
			apiBase = undefined
			continue
		}

		if (/^\[\s*([^\]]+?)\s*\]$/.test(line)) {
			if (inProvidersEntry && providerName === providerIdentifiers.mistral) {
				const resolved = sanitizeCandidate(apiBase)
				if (resolved) return resolved
			}
			inProvidersEntry = false
			continue
		}

		if (!inProvidersEntry) continue

		const kv = /^([A-Za-z0-9_-]+)\s*=\s*(?:"([^"\\]*)"|'([^']*)')\s*$/.exec(line)
		if (!kv) continue
		const value = kv[2] ?? kv[3] ?? ""
		if (kv[1] === "name") providerName = value
		if (kv[1] === "api_base") apiBase = value
	}

	if (inProvidersEntry && providerName === providerIdentifiers.mistral) {
		return sanitizeCandidate(apiBase)
	}
	return undefined
}

export interface VibeConfigOptions {
	/** HTTPS `api_base` of a dedicated Mistral tenant. */
	customApiBase?: string
	consoleBaseUrl?: string
	/** Adds the settings that only the legacy harness reads. Vibe 3.2.7 warns about them. */
	legacyHarness?: boolean
}

/**
 * The configuration for one turn. The model is defined here because Vibe replaces an active model
 * that it does not know with its default model, and only logs a warning.
 */
export function buildVibeConfig(
	modelId: string,
	thinking: "high" | "off" | undefined,
	temperature: number,
	{ customApiBase, consoleBaseUrl, legacyHarness = false }: VibeConfigOptions = {},
): string {
	const toolBlocks = DENIED_VIBE_TOOLS.flatMap((tool) => [`[tools.${tool}]`, `permission = "never"`, ""])
	const providerBlocks = customApiBase
		? [
				"[[providers]]",
				`name = "mistral"`,
				`api_base = ${JSON.stringify(customApiBase)}`,
				`api_key_env_var = "MISTRAL_API_KEY"`,
				`backend = "mistral"`,
				"",
			]
		: []

	return [
		`active_model = "zoo"`,
		`system_prompt_id = "${SYSTEM_PROMPT_ID}"`,
		...(consoleBaseUrl ? [`console_base_url = ${JSON.stringify(consoleBaseUrl)}`] : []),
		"enable_connectors = false",
		"enable_subagents = false",
		"enable_background_processes = false",
		"enable_auto_approve = false",
		"enable_telemetry = false",
		"enable_update_checks = false",
		"enable_notifications = false",
		"include_commit_signature = false",
		...(legacyHarness
			? ["enable_auto_update = false", "include_model_info = false", "include_prompt_detail = false"]
			: ['outside_workdir = "deny"', "enable_mcp = false", "output_limit_retries = 0"]),
		"include_project_context = false",
		"experimental_enable_registry_skills = false",
		"",
		"[experiments]",
		"enable = false",
		"",
		"[session_logging]",
		"enabled = false",
		"generate_titles = false",
		"",
		...toolBlocks,
		...providerBlocks,
		"[[models]]",
		// A JSON string is also a valid TOML basic string.
		`name = ${JSON.stringify(modelId)}`,
		`provider = "mistral"`,
		`alias = "zoo"`,
		...(thinking ? [`thinking = "${thinking}"`] : []),
		// Vibe sends an explicit "none" only for a model with a curated off level.
		...(modelId === mistralVibeDefaultModelId ? ['thinking_levels = ["off", "high"]'] : []),
		`temperature = ${temperature.toFixed(2)}`,
		`auto_compact_threshold = ${VIBE_COMPACTION_OFF_THRESHOLD}`,
		"",
	].join("\n")
}

/**
 * Environment for a Vibe turn.
 *
 * Inherited `VIBE_*` variables override `config.toml` (for example enabling MCP servers or tools),
 * and an inherited `MISTRAL_API_KEY` overrides the Vibe subscription stored in the OS keyring or
 * `~/.vibe/.env` and bills metered API instead, so both are removed.
 */
export function buildVibeEnvironment(vibeHome: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	const env = buildCliEnvironment(base)
	for (const key of Object.keys(env)) {
		const upper = key.toUpperCase()
		if (upper.startsWith("VIBE_") || upper === "MISTRAL_API_KEY") {
			delete env[key]
		}
	}
	env.VIBE_HOME = vibeHome
	return env
}

function readConsoleBaseUrl(source: string): string | undefined {
	const root = source.split(/^[ \t]*\[/m, 1)[0]
	const match = /^[ \t]*console_base_url\s*=\s*(?:"([^"\\]+)"|'([^']+)')[ \t]*(?:#.*)?$/m.exec(root)
	if (!match) return undefined
	try {
		const url = new URL(match[1] ?? match[2])
		if (url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash) {
			return url.href.replace(/\/+$/, "")
		}
	} catch {
		// A malformed override cannot select the account server.
	}
	return undefined
}

/**
 * Creates a Vibe home for one turn, so that the user's MCP servers, hooks, skills, and
 * instructions are not loaded. The sign-in in the system keyring still applies. Vibe can also keep
 * the API key in `.env` in its home folder; that file is linked, not read.
 */
export async function createVibeHome(
	directory: string,
	modelId: string,
	thinking: "high" | "off" | undefined,
	temperature: number,
	legacyHarness = false,
	hasTools = false,
): Promise<void> {
	const userHome = path.resolve(expandHomeDirectory(process.env.VIBE_HOME || path.join(os.homedir(), ".vibe")))
	const source = await fs.readFile(path.join(userHome, "config.toml"), "utf8").catch(() => "")
	const config = buildVibeConfig(modelId, thinking, temperature, {
		customApiBase: extractMistralProviderApiBase(source),
		consoleBaseUrl: readConsoleBaseUrl(source),
		legacyHarness,
	})

	await fs.mkdir(path.join(directory, "prompts"), { recursive: true, mode: 0o700 })
	await fs.writeFile(path.join(directory, "config.toml"), config, { encoding: "utf8", mode: 0o600 })
	await fs.writeFile(path.join(directory, "prompts", `${SYSTEM_PROMPT_ID}.md`), SYSTEM_PROMPT, "utf8")
	await fs.writeFile(
		path.join(directory, UNIFIED_SYSTEM_PROMPT_FILE),
		hasTools ? UNIFIED_SYSTEM_PROMPT : SYSTEM_PROMPT,
		"utf8",
	)

	const userEnvFile = path.join(userHome, ".env")
	try {
		await fs.access(userEnvFile)
	} catch {
		return
	}
	await fs.symlink(userEnvFile, path.join(directory, ".env"))
}

class LegacyHarnessRemovedError extends Error {}

export class MistralVibeHandler extends CliSubscriptionHandler {
	private static readonly legacyHarnessUnsupported = new Set<string>()
	protected readonly providerId = providerIdentifiers.mistralVibe

	constructor(private readonly options: ApiHandlerOptions) {
		super()
	}

	private resolveThinkingLevel(info: ModelInfo): "high" | "off" | undefined {
		const disabled =
			this.options.enableReasoningEffort === false ||
			this.options.reasoningEffort === "disable" ||
			this.options.reasoningEffort === "none"
		if (info.reasoningEffort) {
			const efforts = info.supportsReasoningEffort
			return disabled && Array.isArray(efforts) && efforts.includes("disable") ? "off" : "high"
		}
		return !disabled && this.options.enableReasoningEffort === true && this.options.reasoningEffort
			? "high"
			: undefined
	}

	override getModel() {
		const id = this.options.apiModelId || mistralVibeDefaultModelId
		const info: ModelInfo = Object.hasOwn(mistralVibeModels, id)
			? mistralVibeModels[id as keyof typeof mistralVibeModels]
			: mistralVibeCustomModelInfo
		const params = getModelParams({
			format: "openai",
			modelId: id,
			model: info,
			settings: this.options,
			defaultTemperature: 1,
		})
		return { id, info, ...params }
	}

	/**
	 * Builds the `vibe` arguments for one turn. Without `vibeHome`, the turn uses the legacy harness.
	 * With it, the turn uses the Unified Harness and that home's system prompt file. Vibe 2.26.1
	 * does not know `--system-prompt-file`.
	 */
	buildArgs(promptFile: string, outputDirectory: string, vibeHome?: string): string[] {
		return [
			"--prompt-file",
			promptFile,
			"--output",
			"streaming",
			"--output-dir",
			outputDirectory,
			...(vibeHome
				? [
						"--system-prompt-file",
						path.join(vibeHome, UNIFIED_SYSTEM_PROMPT_FILE),
						...MISTRAL_VIBE_COMMON_RESTRICTION_FLAGS,
					]
				: MISTRAL_VIBE_RESTRICTION_FLAGS),
		]
	}

	protected async *runTurn(request: CliTurnRequest): AsyncGenerator<CliTurnEvent> {
		const executable = await resolveCliExecutable(
			this.options.mistralVibeExecutablePath,
			MISTRAL_VIBE_DEFAULT_EXECUTABLE,
			LABEL,
		)

		// A blocked native call can follow a short plan. Keep that text out of the conversation
		// until we know the attempt includes a Dory call. Account for usage on every attempt.
		const initialPrompt = request.hasTools ? `${request.prompt}\n\n${TOOL_REPLY}` : request.prompt
		for (let attempt = 0; attempt <= MAX_BUILT_IN_TOOL_RETRIES; attempt++) {
			const correction = request.hasTools
				? "<zoo_host_correction>Your previous reply contained no Dory Code tool call. Return only the requested text block.</zoo_host_correction>"
				: request.builtInToolCorrection
			const prompt = attempt === 0 ? initialPrompt : `${initialPrompt}\n\n${correction}`
			const reducer = new VibeEventReducer()
			let text = ""
			for await (const event of this.runAttempt(executable, prompt, attempt, request, reducer)) {
				if (event.type === "text") text += event.text
				if (event.type !== "text" || !request.hasTools) yield event
			}
			if (request.hasTools) {
				const parser = new ToolCallStreamParser()
				if (![...parser.push(text), ...parser.finish()].some((event) => event.type === "tool_call")) {
					if (attempt < MAX_BUILT_IN_TOOL_RETRIES) continue
					throw new Error(
						`${LABEL}: ${this.getModel().id} returned no Dory Code tool call after two attempts. Try another model in the Mistral Vibe profile.`,
					)
				}
			} else if (!text && reducer.refusedToolCalls.length > 0) {
				continue
			}
			if (request.hasTools && text) yield { type: "text", text }
			return
		}
	}

	private async *runAttempt(
		executable: string,
		prompt: string,
		attempt: number,
		request: CliTurnRequest,
		reducer: VibeEventReducer,
	): AsyncGenerator<CliTurnEvent> {
		const directory = path.join(request.scratchDirectory, `attempt-${attempt}`)
		const useLegacyHarness = !MistralVibeHandler.legacyHarnessUnsupported.has(executable)
		try {
			yield* this.runOnce(executable, prompt, directory, request, reducer, useLegacyHarness)
		} catch (error) {
			if (!(error instanceof LegacyHarnessRemovedError)) throw error
			// This error is raised only before the CLI emits its first event.
			MistralVibeHandler.legacyHarnessUnsupported.add(executable)
			yield* this.runOnce(executable, prompt, `${directory}-unified`, request, reducer, false)
		}
	}

	private async *runOnce(
		executable: string,
		prompt: string,
		directory: string,
		request: CliTurnRequest,
		reducer: VibeEventReducer,
		useLegacyHarness: boolean,
	): AsyncGenerator<CliTurnEvent> {
		const vibeHome = path.join(directory, "home")
		const outputDirectory = path.join(directory, "output")
		const { id, info, temperature } = this.getModel()
		const thinking = this.resolveThinkingLevel(info)
		await createVibeHome(vibeHome, id, thinking, temperature ?? 1, useLegacyHarness, request.hasTools)

		// The prompt goes through a private file: it can be far larger than a command line allows.
		const promptFile = path.join(directory, "prompt.md")
		await fs.writeFile(promptFile, prompt, { encoding: "utf8", mode: 0o600 })

		let emittedEvents = false
		for await (const item of runJsonlProcess({
			executable,
			args: this.buildArgs(promptFile, outputDirectory, useLegacyHarness ? undefined : vibeHome),
			cwd: request.workingDirectory,
			env: buildVibeEnvironment(vibeHome),
			signal: request.signal,
			inactivityTimeoutMs: this.timeoutMs,
			label: LABEL,
			// A stopped Vibe still writes export.json, after the caller removes the turn folder.
			waitForExit: true,
		})) {
			if (item.type === "event") {
				emittedEvents = true
				yield* reducer.consume(item.value)
				// Fail closed: no tool is registered or permitted, so a call that did not fail means
				// the restriction flags no longer work. Leaving the loop stops the process.
				if (reducer.executedToolCall) {
					throw new Error(
						`${LABEL}: the CLI ran its built-in tool "${reducer.executedToolCall}", so Dory Code stopped it. This Vibe version is not supported.`,
					)
				}
				continue
			}

			const runExport = await readRunExport(outputDirectory)
			if (
				useLegacyHarness &&
				!emittedEvents &&
				!runExport &&
				item.exitCode &&
				LEGACY_HARNESS_UNSUPPORTED_STDERR.test(item.stderr)
			) {
				throw new LegacyHarnessRemovedError()
			}
			if (runExport?.outcome === "turn_limit") reducer.recordTurnLimit()
			const succeeded =
				runExport?.outcome === "finished" ||
				// The turn limit is expected only after a refused native tool call.
				(runExport?.outcome === "turn_limit" && reducer.refusedToolCalls.length > 0)
			if (!runExport || !succeeded) {
				throw buildFailure(runExport, item)
			}

			if (runExport.usage) {
				const { inputTokens, outputTokens, cachedInputTokens } = runExport.usage
				yield {
					type: "usage",
					// Mistral reports OpenAI-style counts: input tokens include cached tokens.
					inputTokens,
					outputTokens,
					cacheReadTokens: cachedInputTokens || undefined,
					// Billed to the Mistral subscription, not per token.
					totalCost: 0,
				}
			}
		}
	}
}

async function readRunExport(outputDirectory: string): Promise<VibeRunExport | undefined> {
	try {
		return parseVibeRunExport(await fs.readFile(path.join(outputDirectory, "export.json"), "utf8"))
	} catch {
		return undefined
	}
}

function buildFailure(runExport: VibeRunExport | undefined, exit: CliProcessExit): Error {
	const summary = runExport
		? `the run ended with status "${runExport.outcome}"${runExport.errorCode ? ` (${runExport.errorCode})` : ""}.`
		: `the CLI exited (code ${exit.exitCode ?? "none"}${exit.signal ? `, signal ${exit.signal}` : ""}) without a result.`
	// The export holds the full error. stderr repeats it, so stderr is used only without one.
	// Configuration notices are left out: they do not explain a failure.
	const warnings = new Set(runExport?.warnings)
	const stderr = exit.stderr
		.split("\n")
		.filter((line) => !warnings.has(line.trim()))
		.join("\n")
	const diagnostic = runExport?.errorMessage ?? [stderr, ...exit.nonJsonLines].filter(Boolean).join("\n")
	const message = formatCliFailure(LABEL, summary, diagnostic, COMMANDS)

	if (!runExport) {
		return new Error(message)
	}
	if (runExport.errorCode === "context_too_long") {
		return createCliContextWindowError(message)
	}
	if (runExport.errorCode === "response_too_long" || runExport.outcome === "length") {
		return new OutputTokenLimitError(message)
	}
	if (runExport.errorCode === "invalid_model") {
		return new Error(message, { cause: { code: "invalid_model" } })
	}
	if (runExport.errorCode === "invalid_api_key") {
		return new Error(message, { cause: { status: 401, code: "invalid_api_key" } })
	}
	if (runExport.errorCode === "rate_limit") {
		return createCliRateLimitError(message, runExport.errorMessage)
	}
	if (
		runExport.errorCode === "backend_error" ||
		runExport.errorCode === "internal_error" ||
		runExport.errorCode === "incomplete_stream"
	) {
		return new Error(message, { cause: { code: "server_error" } })
	}
	return createStructuredCliError(message, runExport.errorMessage)
}
