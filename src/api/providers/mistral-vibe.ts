import { promises as fs } from "fs"
import * as os from "os"
import * as path from "path"

import {
	MISTRAL_VIBE_DEFAULT_EXECUTABLE,
	mistralVibeDefaultModelId,
	mistralVibeDefaultModelInfo,
	mistralVibeModels,
	providerIdentifiers,
	type ModelInfo,
} from "@roo-code/types"

import type { ApiHandlerOptions } from "../../shared/api"
import { getModelParams } from "../transform/model-params"

import { CliSubscriptionHandler, type CliTurnEvent, type CliTurnRequest } from "./cli-subscription/base-handler"
import { formatCliFailure, type CliFailureCommands } from "./cli-subscription/errors"
import { expandHomeDirectory, resolveCliExecutable } from "./cli-subscription/executable"
import { buildCliEnvironment, runJsonlProcess, type CliProcessExit } from "./cli-subscription/process"
import { BUILT_IN_TOOL_CORRECTION } from "./cli-subscription/prompt"
import { parseVibeRunExport, VibeEventReducer, type VibeRunExport } from "./cli-subscription/vibe-events"

const LABEL = "Mistral Vibe"

const COMMANDS: CliFailureCommands = {
	login: "vibe --setup",
	listModels: "vibe",
}

/**
 * Flags that turn `vibe` into a model backend for one Zoo Code turn.
 *
 * Verified with Vibe 2.26.1. The legacy harness with an allowlist that matches no tool registers
 * no tools: native calls to bash, write_file, and run_typescript failed as unknown tools, and a
 * request used about 6,400 fewer input tokens than with the default harness. The default harness
 * lists its built-in tools even with this allowlist, and refuses them only when they are called.
 * Vibe calls the legacy harness temporary. A Vibe release without it rejects the flag, so the
 * turn fails with an error and does not run with tools.
 */
export const MISTRAL_VIBE_RESTRICTION_FLAGS = [
	"--legacy-harness",
	"--enabled-tools",
	"zoo_no_tools",
	"--max-turns",
	"1",
] as const

const MAX_BUILT_IN_TOOL_RETRIES = 1
/** Stops the legacy harness from summarizing the prompt. Zoo Code manages the context itself. */
const VIBE_COMPACTION_OFF_THRESHOLD = 1_000_000_000
const SYSTEM_PROMPT_ID = "zoo-host"
const SYSTEM_PROMPT =
	"You are the model behind a host application. Follow the instructions in the user message exactly.\n"

/**
 * The configuration for one turn. The model is defined here because Vibe replaces an active model
 * that it does not know with its default model, and only logs a warning.
 */
export function buildVibeConfig(modelId: string, thinking: "high" | "off", temperature: number): string {
	return [
		`active_model = "zoo"`,
		`system_prompt_id = "${SYSTEM_PROMPT_ID}"`,
		"enable_connectors = false",
		"enable_subagents = false",
		"enable_telemetry = false",
		"enable_update_checks = false",
		"enable_auto_update = false",
		"enable_notifications = false",
		"include_commit_signature = false",
		"include_model_info = false",
		"include_prompt_detail = false",
		"include_project_context = false",
		"experimental_enable_registry_skills = false",
		"",
		"[session_logging]",
		"enabled = false",
		"",
		"[[models]]",
		// A JSON string is also a valid TOML basic string.
		`name = ${JSON.stringify(modelId)}`,
		`provider = "mistral"`,
		`alias = "zoo"`,
		`thinking = "${thinking}"`,
		`temperature = ${temperature.toFixed(2)}`,
		`auto_compact_threshold = ${VIBE_COMPACTION_OFF_THRESHOLD}`,
		"",
	].join("\n")
}

/**
 * Environment for a Vibe turn. Inherited `VIBE_*` variables override the configuration file, for
 * example with MCP servers or enabled tools, so they are removed.
 */
export function buildVibeEnvironment(vibeHome: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	const env = buildCliEnvironment(base)
	for (const key of Object.keys(env)) {
		if (key.toUpperCase().startsWith("VIBE_")) delete env[key]
	}
	env.VIBE_HOME = vibeHome
	return env
}

/**
 * Creates a Vibe home for one turn, so that the user's MCP servers, hooks, skills, and
 * instructions are not loaded. The sign-in in the system keyring still applies. Vibe can also keep
 * the API key in `.env` in its home folder; that file is linked, not read.
 */
async function createVibeHome(directory: string, config: string): Promise<void> {
	await fs.mkdir(path.join(directory, "prompts"), { recursive: true, mode: 0o700 })
	await fs.writeFile(path.join(directory, "config.toml"), config, { encoding: "utf8", mode: 0o600 })
	await fs.writeFile(path.join(directory, "prompts", `${SYSTEM_PROMPT_ID}.md`), SYSTEM_PROMPT, "utf8")

	const userHome = path.resolve(expandHomeDirectory(process.env.VIBE_HOME || path.join(os.homedir(), ".vibe")))
	const userEnvFile = path.join(userHome, ".env")
	try {
		await fs.access(userEnvFile)
	} catch {
		return
	}
	await fs.symlink(userEnvFile, path.join(directory, ".env"))
}

export class MistralVibeHandler extends CliSubscriptionHandler {
	protected readonly providerId = providerIdentifiers.mistralVibe

	constructor(private readonly options: ApiHandlerOptions) {
		super()
	}

	private get isCatalogModel(): boolean {
		return Object.hasOwn(mistralVibeModels, this.options.apiModelId || mistralVibeDefaultModelId)
	}

	override getModel() {
		const id = this.options.apiModelId || mistralVibeDefaultModelId
		const info: ModelInfo = Object.hasOwn(mistralVibeModels, id)
			? mistralVibeModels[id as keyof typeof mistralVibeModels]
			: mistralVibeDefaultModelInfo
		const params = getModelParams({
			format: "openai",
			modelId: id,
			model: info,
			settings: this.options,
			defaultTemperature: 1,
		})
		return { id, info, ...params }
	}

	/** Builds the `vibe` arguments for one turn. */
	buildArgs(promptFile: string, outputDirectory: string): string[] {
		return [
			"--prompt-file",
			promptFile,
			"--output",
			"streaming",
			"--output-dir",
			outputDirectory,
			...MISTRAL_VIBE_RESTRICTION_FLAGS,
		]
	}

	protected async *runTurn(request: CliTurnRequest): AsyncGenerator<CliTurnEvent> {
		const executable = await resolveCliExecutable(
			this.options.mistralVibeExecutablePath,
			MISTRAL_VIBE_DEFAULT_EXECUTABLE,
			LABEL,
		)

		// A model can still try a native tool call. Vibe refuses it, and the turn limit ends the run.
		// One retry with a direct correction follows; a second miss is left to the task.
		for (let attempt = 0; attempt <= MAX_BUILT_IN_TOOL_RETRIES; attempt++) {
			const prompt = attempt === 0 ? request.prompt : `${request.prompt}\n\n${BUILT_IN_TOOL_CORRECTION}`
			const directory = path.join(request.scratchDirectory, `attempt-${attempt}`)
			const reducer = new VibeEventReducer()
			let producedText = false
			for await (const event of this.runOnce(executable, prompt, directory, request, reducer)) {
				if (event.type === "text") producedText = true
				yield event
			}
			if (producedText || reducer.refusedToolCalls.length === 0) {
				return
			}
		}
	}

	private async *runOnce(
		executable: string,
		prompt: string,
		directory: string,
		request: CliTurnRequest,
		reducer: VibeEventReducer,
	): AsyncGenerator<CliTurnEvent> {
		const vibeHome = path.join(directory, "home")
		const outputDirectory = path.join(directory, "output")
		// Only `high` reached every model: the legacy harness sends `none` for `low`, which some
		// models reject. A model outside the catalog may have no reasoning, so nothing is sent.
		const thinking = this.isCatalogModel ? "high" : "off"
		const { id, temperature } = this.getModel()
		await createVibeHome(vibeHome, buildVibeConfig(id, thinking, temperature ?? 1))

		// The prompt goes through a private file: it can be far larger than a command line allows.
		const promptFile = path.join(directory, "prompt.md")
		await fs.writeFile(promptFile, prompt, { encoding: "utf8", mode: 0o600 })

		for await (const item of runJsonlProcess({
			executable,
			args: this.buildArgs(promptFile, outputDirectory),
			cwd: request.workingDirectory,
			env: buildVibeEnvironment(vibeHome),
			signal: request.signal,
			inactivityTimeoutMs: this.timeoutMs,
			label: LABEL,
		})) {
			if (item.type === "event") {
				yield* reducer.consume(item.value)
				// Fail closed: no tool is registered, so a call that did not fail means the
				// restriction flags no longer work. Leaving the loop stops the process.
				if (reducer.executedToolCall) {
					throw new Error(
						`${LABEL}: the CLI ran its built-in tool "${reducer.executedToolCall}", so Dory Code stopped it. This Vibe version is not supported.`,
					)
				}
				continue
			}

			const runExport = await readRunExport(outputDirectory)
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
	const diagnostic = runExport?.errorMessage ?? [exit.stderr, ...exit.nonJsonLines].filter(Boolean).join("\n")
	return new Error(formatCliFailure(LABEL, summary, diagnostic, COMMANDS))
}
