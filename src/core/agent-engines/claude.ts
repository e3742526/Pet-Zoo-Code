import { randomUUID } from "node:crypto"
import { readFile } from "node:fs/promises"
import path from "node:path"
import { z } from "zod"

import { observeCommand } from "../commandObservation"
import { ClaudeTransport, type ClaudeMessage } from "./claudeTransport"
import {
	checkoutRoot,
	fingerprint,
	installedRuntime,
	NativeCommandProcesses,
	nativeEnvironment,
	NativeDisconnectedError,
	NativeShutdownError,
	runtimeStatus,
	spawnNative,
} from "./process"
import type { AgentRoute, NativeOutput, NativeRuntime } from "./runtime"

/** Identity recorded by sessions that Dory started through Claude Agent SDK 0.3.284 with the same CLI. */
const SDK_IDENTITY = "2.1.284 / SDK 0.3.284"
/**
 * Tools that cannot work in a process that ends with the turn, or that act outside the reviewed
 * checkout. Dory shows no plan or subagent state. It closes Claude Code after each turn, so nothing
 * can deliver a scheduled wakeup, a monitor event, or a message from another agent. A worktree
 * moves the edits out of the checkout that Dory reserved and compares.
 */
const DISALLOWED_TOOLS = [
	"EnterPlanMode",
	"ExitPlanMode",
	"Agent",
	"Task",
	"TaskStop",
	"SendMessage",
	"ListAgents",
	"Workflow",
	"Monitor",
	"ScheduleWakeup",
	"CronCreate",
	"CronDelete",
	"CronList",
	"RemoteTrigger",
	"EnterWorktree",
	"ExitWorktree",
]
const statusSchema = z.object({
	loggedIn: z.boolean(),
	authMethod: z.string(),
	apiProvider: z.string(),
	email: z.string().nullish(),
	orgId: z.string().nullish(),
})
const questionsSchema = z
	.array(
		z.object({
			question: z.string().min(1).max(1000),
			options: z.array(z.object({ label: z.string().max(150), description: z.string().max(500) })).max(6),
			multiSelect: z.boolean().optional(),
		}),
	)
	.min(1)
	.max(5)
const initializeSchema = z.object({
	account: z.object({
		email: z.string().optional(),
		apiKeySource: z.string().optional(),
		apiProvider: z.string().optional(),
	}),
	models: z.array(z.object({ value: z.string(), resolvedModel: z.string().optional() })),
})
const permissionSchema = z.object({
	subtype: z.literal("can_use_tool"),
	tool_name: z.string(),
	input: z.record(z.string(), z.unknown()),
	tool_use_id: z.string().optional(),
})
const sessionSchema = z.object({ session_id: z.string() })
const initEventSchema = z.object({
	cwd: z.string(),
	claude_code_version: z.string(),
	permissionMode: z.string(),
	model: z.string(),
	apiKeySource: z.string(),
})
const streamEventSchema = z.object({
	parent_tool_use_id: z.string().nullish(),
	event: z.object({
		type: z.string(),
		content_block: z.object({ type: z.string() }).optional(),
		// A `message_delta` event has a delta without a type.
		delta: z.object({ type: z.string().optional(), text: z.string().optional() }).optional(),
	}),
})
const blockSchema = z.object({
	type: z.string(),
	text: z.string().optional(),
	id: z.string().optional(),
	tool_use_id: z.string().optional(),
	is_error: z.boolean().optional().catch(undefined),
	name: z.string().optional(),
	input: z.unknown().optional(),
})
const userEventSchema = z.object({
	parent_tool_use_id: z.string().nullish(),
	message: z.object({ content: z.union([z.string(), z.array(blockSchema)]) }),
})
const assistantEventSchema = z.object({
	uuid: z.string(),
	parent_tool_use_id: z.string().nullish(),
	error: z.string().optional(),
	message: z.object({ content: z.array(blockSchema) }),
})
const resultEventSchema = z.object({
	subtype: z.string(),
	is_error: z.boolean(),
	usage: z
		.object({
			input_tokens: z.number(),
			output_tokens: z.number(),
			cache_creation_input_tokens: z.number().nullish(),
			cache_read_input_tokens: z.number().nullish(),
		})
		.optional(),
})
const toolDetailSchema = z.object({ command: z.string().optional(), file_path: z.string().optional() })
const imagePattern = /^data:(image\/(?:jpeg|png|gif|webp));base64,([A-Za-z0-9+/]+={0,2})$/

type Decision = { behavior: "allow"; updatedInput: Record<string, unknown> } | { behavior: "deny"; message: string }

export function supportedClaudeImage(image: string): boolean {
	return imagePattern.test(image)
}

function imageBlock(image: string): {
	type: "image"
	source: { type: "base64"; media_type: "image/jpeg" | "image/png" | "image/gif" | "image/webp"; data: string }
} {
	const match = imagePattern.exec(image)
	if (!match) throw new Error("Use a PNG, JPEG, GIF, or WebP image.")
	const mediaType = z.enum(["image/png", "image/jpeg", "image/gif", "image/webp"]).parse(match[1])
	return { type: "image", source: { type: "base64", media_type: mediaType, data: match[2] } }
}

/**
 * Variables that send the request, and its credentials, to another endpoint or through another
 * network path, or that change how Claude Code runs. Claude Code applies the `env` of the project
 * settings over the environment that Dory gives it.
 */
const ROUTE_VARIABLE =
	/^(?:ANTHROPIC_\w*|CLAUDE_CODE_\w*|(?:HTTPS?|ALL|NO)_PROXY|NODE_(?:OPTIONS|EXTRA_CA_CERTS|TLS_REJECT_UNAUTHORIZED))$/i
const projectSettingsSchema = z.looseObject({
	apiKeyHelper: z.unknown().optional(),
	env: z.record(z.string(), z.unknown()).optional().catch(undefined),
})

/**
 * Refuses project settings that change the Anthropic route. `--setting-sources=project` loads
 * `.claude/settings.json` of the workspace, and an `env` or `apiKeyHelper` there would replace the
 * direct connection that Dory verifies. Codex makes the same check through `config/read`.
 */
export async function assertDirectClaudeProject(cwd: string): Promise<void> {
	for (const folder of new Set([cwd, await checkoutRoot(cwd).catch(() => cwd)])) {
		const file = path.join(folder, ".claude", "settings.json")
		let settings: z.infer<typeof projectSettingsSchema>
		try {
			// Strip a byte order mark: JSON.parse rejects it, but an editor can write one and a
			// reader that removes it would still apply the file.
			const text = (await readFile(file, "utf8")).replace(/^\uFEFF/, "")
			settings = projectSettingsSchema.parse(JSON.parse(text))
		} catch {
			// A missing or invalid file sets nothing.
			continue
		}
		const overrides = [
			...(settings.apiKeyHelper !== undefined ? ["apiKeyHelper"] : []),
			...Object.keys(settings.env ?? {}).filter((key) => ROUTE_VARIABLE.test(key)),
		]
		if (overrides.length > 0) {
			throw new Error(
				`Claude Agent requires the direct Anthropic connection. Remove ${overrides.join(", ")} from ${file}, or use the Dory engine.`,
			)
		}
	}
}

/** Input fields that name what a tool acts on, in the order that the approval shows them. */
const APPROVAL_TARGET_KEYS = ["command", "file_path", "notebook_path", "url", "query"] as const

/**
 * The target of a tool use, for the approval prompt. The user must see the URL of a web fetch or
 * the search of a web search before approving it, not only the tool name.
 */
export function claudeApprovalDetail(parameters: Record<string, unknown>): string {
	const text = (key: string) => {
		const value = parameters[key]
		return typeof value === "string" && value.trim() ? value : undefined
	}
	for (const key of APPROVAL_TARGET_KEYS) {
		const value = text(key)
		if (value !== undefined) return value
	}
	const pattern = text("pattern")
	const folder = text("path")
	if (pattern !== undefined) return folder !== undefined ? `${pattern} in ${folder}` : pattern
	return folder ?? "One use of this tool"
}

/** Arguments for one stream-json Claude Code process. They match what Claude Agent SDK 0.3.284 sent. */
export function claudeArguments(model: string, id: string, resume: boolean): string[] {
	return [
		"--output-format",
		"stream-json",
		"--verbose",
		"--input-format",
		"stream-json",
		"--model",
		model,
		"--permission-prompt-tool",
		"stdio",
		resume ? `--resume=${id}` : `--session-id=${id}`,
		"--disallowedTools",
		DISALLOWED_TOOLS.join(","),
		"--setting-sources=project",
		"--strict-mcp-config",
		"--permission-mode",
		"default",
		"--include-partial-messages",
		"--settings",
		JSON.stringify({ disableAllHooks: true }),
	]
}

function parsed<T>(schema: z.ZodType<T>, message: ClaudeMessage): T {
	const result = schema.safeParse(message)
	if (!result.success) throw new Error("Claude Code returned an unexpected message.")
	return result.data
}

export async function openClaude(route: AgentRoute, nativeId?: string): Promise<NativeRuntime> {
	const { executable, version } = await installedRuntime("claude")
	await assertDirectClaudeProject(route.cwd)
	const env = nativeEnvironment()
	env.ANTHROPIC_BASE_URL = "https://api.anthropic.com"
	env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1"
	// A background task reports through a turn the CLI starts on its own, after Dory has ended the run.
	env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS = "1"
	env.DISABLE_TELEMETRY = "1"
	if (route.apiKey) env.ANTHROPIC_API_KEY = route.apiKey

	let accountScope: string
	if (route.route === "api-key" && route.apiKey) {
		accountScope = fingerprint(route.profileId, route.apiKey)
	} else {
		const status = statusSchema.safeParse(
			await runtimeStatus(executable, ["auth", "status", "--json"], route.cwd, env),
		)
		if (
			!status.success ||
			!status.data.loggedIn ||
			status.data.authMethod !== "claude.ai" ||
			status.data.apiProvider !== "firstParty" ||
			!status.data.email ||
			!status.data.orgId
		) {
			throw new Error("Sign in to Claude Code with your Claude account on this host.")
		}
		accountScope = fingerprint(status.data.email.toLowerCase(), status.data.orgId)
	}

	const id = nativeId ?? randomUUID()
	const child = spawnNative(executable, claudeArguments(route.model, id, nativeId !== undefined), route.cwd, env)
	const transport = new ClaudeTransport(child)
	const commandProcesses = new NativeCommandProcesses(child.pid)
	const commandsInProgress = new Map<string, { text: string; execution: ReturnType<typeof observeCommand> }>()
	let startedBackgroundCommand = false
	let output: NativeOutput | undefined
	let closed: Promise<void> | undefined
	let stopping = false

	async function canUseTool(
		tool: string,
		parameters: Record<string, unknown>,
		signal: AbortSignal,
	): Promise<Decision> {
		const deny = { behavior: "deny", message: "Dory did not approve this operation." } as const
		if (!output || signal.aborted || stopping) return deny
		if (tool === "AskUserQuestion") {
			const questions = questionsSchema.safeParse(parameters.questions)
			if (
				!questions.success ||
				new Set(questions.data.map((entry) => entry.question)).size !== questions.data.length
			)
				return deny
			const answers = await output.question(questions.data)
			if (!answers || signal.aborted || stopping) return deny
			return { behavior: "allow", updatedInput: { ...parameters, answers } }
		}
		return (await output.approval(tool, claudeApprovalDetail(parameters))) && !signal.aborted && !stopping
			? { behavior: "allow", updatedInput: parameters }
			: deny
	}

	transport.onControl = async (request, signal) => {
		const permission = permissionSchema.parse(request)
		const decision = await canUseTool(permission.tool_name, permission.input, signal)
		return { ...decision, toolUseID: permission.tool_use_id }
	}

	function close() {
		closed ??= (async () => {
			stopping = true
			const observed = await commandProcesses.observe()
			await transport.close()
			if (
				(commandsInProgress.size || startedBackgroundCommand) &&
				!(observed && (await commandProcesses.stopped()))
			) {
				throw new NativeShutdownError("Dory could not confirm that the Claude Code command stopped.")
			}
		})()
		return closed
	}

	try {
		const init = initializeSchema.safeParse(
			await transport
				.request({ subtype: "initialize" })
				.catch(() => Promise.reject(new Error("The Claude Agent runtime did not initialize."))),
		)
		if (!init.success) throw new Error("The Claude Agent runtime did not initialize.")
		const account = init.data.account
		if (
			account.apiProvider !== "firstParty" ||
			(route.route === "api-key"
				? account.apiKeySource !== "ANTHROPIC_API_KEY"
				: !account.email || (account.apiKeySource !== undefined && account.apiKeySource !== "none"))
		) {
			throw new Error("Claude Code reported a different authentication or billing route.")
		}
		if (route.route === "subscription") {
			const status = statusSchema.safeParse(
				await runtimeStatus(executable, ["auth", "status", "--json"], route.cwd, env),
			)
			if (
				!status.success ||
				!status.data.email ||
				!status.data.orgId ||
				account.email?.toLowerCase() !== status.data.email.toLowerCase() ||
				accountScope !== fingerprint(status.data.email.toLowerCase(), status.data.orgId)
			) {
				throw new Error("The Claude Code account changed during setup.")
			}
		}
		if (!init.data.models.some((model) => model.resolvedModel === route.model || model.value === route.model)) {
			throw new Error("Claude Code does not list this model. Select a model available in Claude Code.")
		}
		return {
			identity: {
				accountScope,
				version,
				compatibleVersions: version === "2.1.284" ? [SDK_IDENTITY] : [],
				images: true,
			},
			async run(expectedId, text, images, sink, bind) {
				if (expectedId !== nativeId) throw new Error("The Claude session changed.")
				if (stopping) return "interrupted"
				output = sink
				await bind(id)
				if (stopping) return "interrupted"
				transport.send({
					type: "user",
					session_id: id,
					parent_tool_use_id: null,
					message: {
						role: "user",
						content: [...(text ? [{ type: "text", text }] : []), ...images.map(imageBlock)],
					},
				})
				// Each run needs its own prefix. A resumed session has the same session ID, and a
				// repeated row ID replaces the text of an earlier turn in the transcript.
				const runId = randomUUID()
				let partialId: string | undefined
				let messageNumber = 0
				let confirmed = false
				try {
					for await (const event of transport.messages()) {
						if (stopping) return "interrupted"
						if (!["system", "stream_event", "user", "assistant", "result"].includes(event.type)) continue
						if (parsed(sessionSchema, event).session_id !== id)
							throw new Error("Claude Code returned a different session ID.")
						if (event.type === "system" && event.subtype === "init") {
							const init = parsed(initEventSchema, event)
							if (
								init.cwd !== route.cwd ||
								init.claude_code_version !== version ||
								init.permissionMode !== "default" ||
								init.model !== route.model ||
								init.apiKeySource !== (route.route === "api-key" ? "ANTHROPIC_API_KEY" : "none")
							) {
								throw new Error(
									"Claude Code returned a different model, workspace, or execution configuration.",
								)
							}
							if (!confirmed) {
								confirmed = true
								await sink.started()
							}
						} else if (!confirmed) {
							if (event.type === "result") throw new Error("Claude Code could not start the turn.")
						} else if (event.type === "stream_event") {
							const stream = parsed(streamEventSchema, event)
							if (stream.parent_tool_use_id) continue
							// Claude Code sends one assistant event for each content block. A text block after
							// a thinking or tool block therefore starts its own row.
							if (
								stream.event.type === "content_block_start" &&
								stream.event.content_block?.type === "text"
							) {
								partialId = `${runId}-${++messageNumber}`
							}
							const delta = stream.event.delta
							if (
								stream.event.type === "content_block_delta" &&
								delta?.type === "text_delta" &&
								delta.text !== undefined &&
								partialId
							) {
								sink.row({ id: partialId, kind: "assistant", text: delta.text }, true)
							}
						} else if (event.type === "user") {
							const user = parsed(userEventSchema, event)
							if (user.parent_tool_use_id) continue
							const { content } = user.message
							if (Array.isArray(content)) {
								for (const block of content) {
									if (block.type !== "tool_result" || !block.tool_use_id) continue
									const pending = commandsInProgress.get(block.tool_use_id)
									if (!pending) continue
									commandsInProgress.delete(block.tool_use_id)
									// A successful tool response does not establish the shell exit code.
									sink.row({
										id: block.tool_use_id,
										kind: "action",
										text: pending.text,
										execution: block.is_error
											? { ...pending.execution, outcome: "tool error" }
											: pending.execution,
									})
								}
							}
						} else if (event.type === "assistant") {
							const assistant = parsed(assistantEventSchema, event)
							if (assistant.parent_tool_use_id) continue
							if (assistant.error)
								throw new Error(`Claude Code reported ${assistant.error.replaceAll("_", " ")}.`)
							const visible: string[] = []
							for (const block of assistant.message.content) {
								if (block.type === "text" && block.text !== undefined) visible.push(block.text)
								if (block.type === "tool_use" && block.id && block.name) {
									const args = toolDetailSchema.safeParse(block.input)
									const detail = args.success ? (args.data.command ?? args.data.file_path) : undefined
									const text = [block.name, detail].filter(Boolean).join(" · ")
									const execution =
										block.name === "Bash" ? observeCommand(detail, "unknown") : undefined
									if (execution) {
										commandsInProgress.set(block.id, { text, execution })
										if (
											z.object({ run_in_background: z.literal(true) }).safeParse(block.input)
												.success
										) {
											startedBackgroundCommand = true
										}
									}
									sink.row({
										id: block.id,
										kind: "action",
										text,
										...(execution ? { execution } : {}),
									})
								}
							}
							if (visible.length > 0) {
								sink.row({
									id: partialId ?? assistant.uuid,
									kind: "assistant",
									text: visible.join("\n"),
								})
								partialId = undefined
							}
						} else if (event.type === "result") {
							const result = parsed(resultEventSchema, event)
							if (result.usage) {
								const { usage } = result
								sink.usage(
									usage.input_tokens +
										(usage.cache_creation_input_tokens ?? 0) +
										(usage.cache_read_input_tokens ?? 0),
									usage.output_tokens,
								)
							}
							if (result.subtype === "success" && !result.is_error) return "completed"
							throw new Error(`Claude Agent ended this turn with ${result.subtype.replaceAll("_", " ")}.`)
						}
					}
				} catch (error) {
					if (stopping) return "interrupted"
					throw error
				}
				if (stopping) return "interrupted"
				throw new NativeDisconnectedError("Claude Code disconnected before reporting the turn result.")
			},
			async stop() {
				stopping = true
				// The interrupt can end the shell of a command and leave its child processes.
				await commandProcesses.observe()
				await transport.request({ subtype: "interrupt" }, 2000).catch(() => {})
				await close()
			},
			close,
		}
	} catch (error) {
		await close()
		throw error
	}
}
