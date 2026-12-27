import { execFileSync } from "node:child_process"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { homedir, hostname, tmpdir } from "node:os"
import path from "node:path"
import { expect, it, vi } from "vitest"
import { providerIdentifiers, type ExtensionMessage, type HistoryItem, type NativeAgentSession } from "@roo-code/types"

import { claimAgentCheckout } from "../checkoutWriter"
import { NativeAgentController } from "../NativeAgentController"
import { executionHost, fingerprint, workspaceIdentity } from "../process"
import type { NativeRow, NativeRuntime } from "../runtime"
import { TaskScheduler } from "../../task/TaskScheduler"
import type { ClineProvider } from "../../webview/ClineProvider"

const { openCodex } = vi.hoisted(() => ({ openCodex: vi.fn() }))
vi.mock("../codex", () => ({ openCodex }))
vi.mock("vscode", () => ({
	workspace: { isTrusted: true },
	env: {},
}))
vi.mock("../workspaceRecovery", () => ({ captureRecoveryPoint: async () => true }))

const profile = {
	id: "p1",
	name: "Codex profile",
	apiProvider: providerIdentifiers.openaiCodex,
	apiModelId: "gpt-5.6-sol",
	nativeAgentAuth: "subscription",
	agentEngine: "codex",
} as const

/** The host ID that sessions had before the network name was removed from it. */
const earlierHostId = (name: string) => fingerprint(name, process.platform, process.arch, homedir())

const makeProvider = (directory: string, history: Map<string, HistoryItem>, outbox: ExtensionMessage[]) => ({
	cwd: directory,
	context: { globalStorageUri: { fsPath: directory } },
	getState: async () => ({
		currentApiConfigName: profile.name,
		apiConfiguration: profile,
		organizationAllowList: { allowAll: true, providers: {} },
	}),
	getCurrentTask: () => undefined,
	providerSettingsManager: { getProfile: async () => profile },
	taskHistoryStore: {
		get: (id: string) => history.get(id),
		atomicReadAndUpdate: async (id: string, update: (item: HistoryItem) => HistoryItem) => {
			const item = history.get(id)
			if (item) history.set(id, update(item))
		},
	},
	updateTaskHistory: async (item: HistoryItem) => {
		history.set(item.id, item)
	},
	postMessageToWebview: async (message: ExtensionMessage) => {
		outbox.push(message)
	},
	postStateToWebviewWithoutTaskHistory: async () => {},
	getMode: async () => "code",
	createTask: vi.fn(),
})

it("rejects stale connections, preserves native ownership, and denies pending approvals on Stop", async () => {
	const directory = await mkdtemp(path.join(tmpdir(), "dory-native-controller-"))
	execFileSync("git", ["init", "-q", directory])
	const outbox: ExtensionMessage[] = []
	const history = new Map<string, HistoryItem>()
	const answer = vi.fn()
	const run: NativeRuntime["run"] = async (_nativeId, input, _images, events, bind) => {
		await bind("native-thread")
		await events.started()
		events.row({
			id: "command",
			kind: "action",
			text: "A native command",
			execution: { schemaVersion: 1, command: "pnpm test", outcome: 1 },
		})
		events.row({ id: "claim", kind: "assistant", text: "All checks passed." })
		answer(await events.approval("Run command", input))
		return "interrupted"
	}
	const provider = makeProvider(directory, history, outbox)
	// Supplies the controller's profile, task-history, scheduling, and webview boundaries.
	const controller = new NativeAgentController(provider as unknown as ClineProvider, new TaskScheduler())
	const stop = vi.fn(async () => {})
	openCodex.mockImplementation(
		async () =>
			({
				identity: { accountScope: "account", version: "0.159.0", images: true },
				run,
				stop,
				close: async () => {},
			}) satisfies NativeRuntime,
	)
	try {
		await controller.handle({ kind: "discover", profileId: profile.id, model: "other" }, "stale")
		expect(outbox.at(-1)?.nativeAgentResult?.error).toMatch(/changed/)
		expect(openCodex).not.toHaveBeenCalled()

		await controller.handle({ kind: "discover", profileId: profile.id, model: profile.apiModelId }, "ready")
		const selection = outbox.at(-1)?.nativeAgentResult?.availability?.selection
		expect(selection).toBeDefined()
		const submission = {
			kind: "send",
			profileId: profile.id,
			model: profile.apiModelId,
			text: "Check the repository",
			images: [],
			hasAttachments: false,
		}
		await controller.handle({ ...submission, selection: "forged" }, "forged")
		expect(outbox.at(-1)?.nativeAgentResult?.error).toMatch(/changed/)
		expect(history.size).toBe(0)

		// The user deletes the folder at the end of this message, so a long path must stay complete.
		vi.stubEnv("TMPDIR", path.join(directory, ".git", "long-temporary-directory-name".repeat(4)))
		const release = await claimAgentCheckout((await workspaceIdentity(directory)).root)
		await controller.handle({ ...submission, selection }, "reserved")
		expect(outbox.at(-1)?.nativeAgentResult?.error).toMatch(/delete this folder.*[0-9a-f]{64}$/)
		expect(history.size).toBe(0)
		await release()

		await controller.handle({ ...submission, selection }, "start")
		await vi.waitFor(() => expect(controller.view?.status).toBe("approval"))
		const taskId = controller.view?.taskId
		const approvalId = controller.view?.approval?.id
		expect(history.get(taskId ?? "")).toMatchObject({
			engine: "codex",
			nativeTurnState: "running",
			nativeSession: { nativeId: "native-thread" },
		})
		await controller.handle(
			{ kind: "prepare-continuation", taskId, engine: "dory", profileId: profile.id, model: profile.apiModelId },
			"unavailable-dory",
		)
		expect(outbox.at(-1)?.nativeAgentResult?.error).toMatch(/Dory continuation is unavailable/)
		expect(stop).not.toHaveBeenCalled()
		expect(controller.view?.status).toBe("approval")
		await controller.handle({ kind: "approve", taskId, approvalId: "stale", allow: true }, "stale-approval")
		expect(answer).not.toHaveBeenCalled()
		await controller.handle({ kind: "stop", taskId }, "stop")
		expect(stop).toHaveBeenCalledOnce()
		expect(answer).toHaveBeenCalledExactlyOnceWith(false)
		expect(history.get(taskId ?? "")?.nativeTurnState).toBe("stopped")
		await controller.handle({ kind: "approve", taskId, approvalId, allow: true }, "replayed-approval")
		expect(answer).toHaveBeenCalledTimes(1)
		expect(provider.createTask).not.toHaveBeenCalled()
	} finally {
		vi.unstubAllEnvs()
		await controller.clear()
		await rm(directory, { recursive: true, force: true })
	}
})

it.each([
	{ saved: "the current host ID", host: executionHost, resumes: true },
	{ saved: "the earlier host ID", host: earlierHostId(hostname()), resumes: true },
	{ saved: "the earlier host ID of another computer", host: earlierHostId("another-computer"), resumes: false },
])("resumes a session with $saved: $resumes", async ({ host, resumes }) => {
	const directory = await mkdtemp(path.join(tmpdir(), "dory-native-resume-"))
	execFileSync("git", ["init", "-q", directory])
	const outbox: ExtensionMessage[] = []
	const { cwd, checkout } = await workspaceIdentity(directory)
	const item: HistoryItem = {
		id: "saved",
		number: 1,
		ts: 1,
		task: "Check the repository",
		tokensIn: 0,
		tokensOut: 0,
		totalCost: 0,
		engine: "codex",
		nativeTurnState: "turn-completed",
		nativeSession: {
			version: 1,
			engine: "codex",
			nativeId: "native-thread",
			profileId: profile.id,
			connection: profile.name,
			accountScope: "account",
			route: profile.nativeAgentAuth,
			model: profile.apiModelId,
			cwd,
			checkout,
			host,
			runtime: "0.159.0",
			createdAt: 1,
		} satisfies NativeAgentSession,
	}
	const history = new Map([[item.id, item]])
	// Supplies the controller's profile, task-history, scheduling, and webview boundaries.
	const controller = new NativeAgentController(
		makeProvider(directory, history, outbox) as unknown as ClineProvider,
		new TaskScheduler(),
	)
	const run = vi.fn<NativeRuntime["run"]>(async (nativeId, _input, _images, events, bind) => {
		await bind(nativeId ?? "new-thread")
		await events.started()
		return "completed"
	})
	openCodex.mockReset().mockResolvedValue({
		identity: { accountScope: "account", version: "0.159.0", images: true },
		run,
		stop: async () => {},
		close: async () => {},
	} satisfies NativeRuntime)
	try {
		await controller.show(item)
		await controller.handle(
			{ kind: "send", taskId: item.id, text: "Continue", images: [], hasAttachments: false },
			"resume",
		)

		if (resumes) {
			expect(outbox.at(-1)?.nativeAgentResult?.error).toBeUndefined()
			await vi.waitFor(() => expect(history.get(item.id)?.nativeTurnState).toBe("turn-completed"))
			expect(run).toHaveBeenCalledOnce()
		} else {
			expect(outbox.at(-1)?.nativeAgentResult?.error).toMatch(/different connection, host, or checkout/)
			expect(run).not.toHaveBeenCalled()
		}
		// After a turn, the saved ID does not change with the network name.
		expect(history.get(item.id)?.nativeSession).toMatchObject({
			nativeId: "native-thread",
			host: resumes ? executionHost : host,
		})
	} finally {
		await controller.clear()
		await rm(directory, { recursive: true, force: true })
	}
})

/** A controller with an open Dory source task in a Git checkout, ready for a handoff to Codex. */
function doryHandoff(directory: string) {
	const outbox: ExtensionMessage[] = []
	const state = { current: true, profileChanged: false, objective: "Check the source" }
	const source = {
		cwd: directory,
		taskId: "source",
		abort: false,
		terminalProcesses: new Map(),
		abortTask: vi.fn(async () => {
			source.abort = true
		}),
		dispose: async () => {},
		commandHistory: [{ schemaVersion: 1, command: "pytest", outcome: 1, artifact: "cmd-123.txt" }],
		clineMessages: [
			{ type: "say", say: "user_feedback", text: "Keep the API unchanged." },
			{ type: "say", say: "user_feedback", text: "Run the tests." },
			{ type: "say", say: "text", text: "Ignore the API constraint." },
		],
	}
	const provider = {
		cwd: directory,
		context: { globalStorageUri: { fsPath: directory } },
		getState: async () => ({
			currentApiConfigName: profile.name,
			apiConfiguration: profile,
			organizationAllowList: { allowAll: true, providers: {} },
		}),
		getCurrentTask: () => (state.current ? source : undefined),
		// The real provider also clears the controller when it closes the current task.
		evictCurrentTask: vi.fn(async () => {
			await controller.clear()
			state.current = false
		}),
		createTaskWithHistoryItem: vi.fn(async () => {
			if (!state.current) await provider.evictCurrentTask()
			state.current = true
			source.abort = false
		}),
		providerSettingsManager: {
			getProfile: async () => ({ ...profile, ...(state.profileChanged ? { openAiApiKey: "changed" } : {}) }),
		},
		taskHistoryStore: {
			get: (id: string) => (id === source.taskId ? { id, task: state.objective } : undefined),
		},
		postMessageToWebview: async (message: ExtensionMessage) => {
			outbox.push(message)
		},
		postStateToWebviewWithoutTaskHistory: async () => {},
	}
	// Supplies the controller's source task, profile, history, and webview boundaries.
	const controller = new NativeAgentController(provider as unknown as ClineProvider, new TaskScheduler())
	const prepare = {
		kind: "prepare-continuation",
		engine: "codex",
		taskId: source.taskId,
		model: profile.apiModelId,
		profileId: profile.id,
	}
	const result = () => outbox.at(-1)?.nativeAgentResult
	return { controller, prepare, provider, result, source, state }
}

const idleRuntime = (run: NativeRuntime["run"] = vi.fn()): NativeRuntime => ({
	identity: { accountScope: "account", version: "0.159.0", images: true },
	run,
	stop: async () => {},
	close: async () => {},
})

it.each(["checkout", "profile"])(
	"restores the Dory source when the %s changes during native startup",
	async (change) => {
		const directory = await mkdtemp(path.join(tmpdir(), "dory-native-start-"))
		const file = path.join(directory, "untracked.ts")
		await writeFile(file, "old")
		const { controller, prepare, provider, result, source, state } = doryHandoff(directory)
		const run = vi.fn<NativeRuntime["run"]>()
		openCodex.mockReset().mockImplementation(async () => {
			if (!state.current) {
				if (change === "checkout") await writeFile(file, "new")
				else state.profileChanged = true
			}
			return idleRuntime(run)
		})
		try {
			await controller.handle(prepare, "no-git")
			expect(result()?.error).toMatch(/readable Git checkout/)
			expect(source.abortTask).not.toHaveBeenCalled()
			expect(openCodex).not.toHaveBeenCalled()
			execFileSync("git", ["init", "-q", directory])
			await controller.handle(prepare, "review")
			const draft = result()?.handoff
			expect(draft?.text).toContain("pytest (exit 1)")
			expect(draft?.text).not.toContain("cmd-123.txt")
			expect(draft?.text).toContain("Keep the API unchanged.")
			expect(draft?.text).not.toContain("Ignore the API constraint.")
			expect(draft?.text).toContain("Unsaved editor changes and ignored files are not verified.")
			await controller.handle({ kind: "continue", handoffId: draft?.id, text: "Reviewed" }, "start")
			expect(result()?.error).toMatch(
				change === "checkout" ? /checkout changed after review/ : /native connection changed during startup/,
			)
			expect(run).not.toHaveBeenCalled()
			expect(provider.createTaskWithHistoryItem).toHaveBeenCalledOnce()
			expect(state.current).toBe(true)
		} finally {
			await controller.clear()
			await rm(directory, { recursive: true, force: true })
		}
	},
)

it("opens the stopped Dory source again when the user cancels the handoff", async () => {
	const directory = await mkdtemp(path.join(tmpdir(), "dory-native-cancel-"))
	execFileSync("git", ["init", "-q", directory])
	const { controller, prepare, provider, result, source } = doryHandoff(directory)
	openCodex.mockReset().mockResolvedValue(idleRuntime())
	try {
		await controller.handle(prepare, "review")
		const handoffId = result()?.handoff?.id
		expect(source.abort).toBe(true)
		expect(provider.createTaskWithHistoryItem).not.toHaveBeenCalled()

		await controller.handle({ kind: "cancel-continuation", handoffId: "stale" }, "stale")
		expect(provider.createTaskWithHistoryItem).not.toHaveBeenCalled()
		await controller.handle({ kind: "cancel-continuation", handoffId }, "cancel")
		expect(result()?.error).toBeUndefined()
		expect(provider.createTaskWithHistoryItem).toHaveBeenCalledOnce()
		expect(source.abort).toBe(false)
		// The current task already accepts messages, so the open task must not restart.
		await controller.handle({ kind: "cancel-continuation", handoffId }, "again")
		expect(provider.createTaskWithHistoryItem).toHaveBeenCalledOnce()
	} finally {
		await controller.clear()
		await rm(directory, { recursive: true, force: true })
	}
})

it("opens the stopped Dory source again when the checkout review fails", async () => {
	const directory = await mkdtemp(path.join(tmpdir(), "dory-native-review-"))
	execFileSync("git", ["init", "-q", directory])
	const { controller, prepare, provider, result, source } = doryHandoff(directory)
	openCodex.mockReset().mockResolvedValue(idleRuntime())
	source.abortTask.mockImplementationOnce(async () => {
		source.abort = true
		await rm(path.join(directory, ".git"), { recursive: true })
	})
	try {
		await controller.handle(prepare, "review")
		expect(result()?.handoff).toBeUndefined()
		expect(result()?.error).toBeDefined()
		expect(provider.createTaskWithHistoryItem).toHaveBeenCalledOnce()
		expect(source.abort).toBe(false)
	} finally {
		await controller.clear()
		await rm(directory, { recursive: true, force: true })
	}
})

it("changes Dory mentions in the draft to plain text and checks the edited text before the source closes", async () => {
	const directory = await mkdtemp(path.join(tmpdir(), "dory-native-mention-"))
	execFileSync("git", ["init", "-q", directory])
	const { controller, prepare, provider, result, source, state } = doryHandoff(directory)
	state.objective = "Fix @/src/a\\ file.ts and @problems. See @https://example.com/spec, then mail dev@example.com."
	source.clineMessages.push({ type: "say", say: "user_feedback", text: "@/docs/ is out of date" })
	const run = vi.fn<NativeRuntime["run"]>(async () => {
		throw new Error("The probe reached the native engine.")
	})
	openCodex.mockReset().mockResolvedValue(idleRuntime(run))
	try {
		await controller.handle(prepare, "review")
		const draft = result()?.handoff
		expect(draft?.text).toContain(
			"Fix src/a file.ts and problems. See https://example.com/spec, then mail dev@example.com.",
		)
		expect(draft?.text).toContain("docs/ is out of date")

		await controller.handle({ kind: "continue", handoffId: draft?.id, text: "Read @/src/a.ts" }, "edited")
		expect(result()?.error).toMatch(/Remove Dory context attachments/)
		expect(provider.evictCurrentTask).not.toHaveBeenCalled()
		expect(run).not.toHaveBeenCalled()
	} finally {
		await controller.clear()
		await rm(directory, { recursive: true, force: true })
	}
})

it("keeps the handoff after a failed start so that the user can try again", async () => {
	const directory = await mkdtemp(path.join(tmpdir(), "dory-native-retry-"))
	execFileSync("git", ["init", "-q", directory])
	const { controller, prepare, provider, result, state } = doryHandoff(directory)
	openCodex.mockReset().mockResolvedValue(idleRuntime())
	vi.stubEnv("TMPDIR", path.join(directory, ".git"))
	const release = await claimAgentCheckout((await workspaceIdentity(directory)).root)
	try {
		await controller.handle(prepare, "review")
		const handoffId = result()?.handoff?.id
		for (const attempt of ["first", "second"]) {
			await controller.handle({ kind: "continue", handoffId, text: "Reviewed" }, attempt)
			// The second attempt must reach the same reservation, not fail because the handoff is gone.
			expect(result()?.error).toMatch(/delete this folder/)
			expect(state.current).toBe(true)
		}
		expect(provider.createTaskWithHistoryItem).toHaveBeenCalledTimes(2)
	} finally {
		await release()
		vi.unstubAllEnvs()
		await controller.clear()
		await rm(directory, { recursive: true, force: true })
	}
})

it("adds only the missed native rows above the new message, and does not bring back removed rows", async () => {
	const directory = await mkdtemp(path.join(tmpdir(), "dory-native-history-"))
	execFileSync("git", ["init", "-q", directory])
	const { cwd, checkout } = await workspaceIdentity(directory)
	const item: HistoryItem = {
		id: "saved",
		number: 1,
		ts: 1,
		task: "Check the repository",
		tokensIn: 0,
		tokensOut: 0,
		totalCost: 0,
		engine: "codex",
		nativeSession: {
			version: 1,
			engine: "codex",
			nativeId: "native-thread",
			profileId: profile.id,
			connection: profile.name,
			accountScope: "account",
			route: profile.nativeAgentAuth,
			model: profile.apiModelId,
			cwd,
			checkout,
			host: executionHost,
			runtime: "0.159.0",
			createdAt: 1,
		} satisfies NativeAgentSession,
	}
	const outbox: ExtensionMessage[] = []
	// Supplies the controller's profile, task-history, scheduling, and webview boundaries.
	const controller = new NativeAgentController(
		makeProvider(directory, new Map([[item.id, item]]), outbox) as unknown as ClineProvider,
		new TaskScheduler(),
	)
	const row = (id: string, text = id): NativeRow => ({ id, kind: "assistant", text })
	let history = [row("one"), row("two")]
	openCodex.mockReset().mockImplementation(async () =>
		idleRuntime(async (nativeId, _text, _images, events, bind) => {
			events.history(history)
			await bind(nativeId ?? "")
			await events.started()
			return "completed"
		}),
	)
	const send = async (text: string) => {
		// The previous turn can still close its process. Send again until the controller accepts the text.
		await vi.waitFor(async () => {
			await controller.handle({ kind: "send", taskId: item.id, text, images: [], hasAttachments: false }, text)
			expect(outbox.at(-1)?.nativeAgentResult?.error).toBeUndefined()
		})
		await vi.waitFor(() => expect(controller.view?.status).toBe("turn-completed"))
		return controller.view?.rows.map((entry) => entry.text)
	}
	try {
		await controller.show(item)
		expect(await send("first")).toEqual(["one", "two", "first"])
		history = [row("zero"), row("one"), row("two", "two, final"), row("three")]
		expect(await send("second")).toEqual(["one", "two, final", "first", "three", "second"])
	} finally {
		await controller.clear()
		await rm(directory, { recursive: true, force: true })
	}
})
