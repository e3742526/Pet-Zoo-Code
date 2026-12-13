import { execFileSync } from "node:child_process"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { expect, it, vi } from "vitest"
import { providerIdentifiers, type ExtensionMessage, type HistoryItem } from "@roo-code/types"

import { NativeAgentController } from "../NativeAgentController"
import type { NativeRuntime } from "../runtime"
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
	const logToWebview = (message: ExtensionMessage) => {
		outbox.push(message)
		return Promise.resolve()
	}
	const provider = {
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
		postMessageToWebview: logToWebview,
		postStateToWebviewWithoutTaskHistory: async () => {},
		getMode: async () => "code",
		createTask: vi.fn(),
	}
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

		await controller.handle({ ...submission, selection }, "start")
		await vi.waitFor(() => expect(controller.view?.status).toBe("approval"))
		const taskId = controller.view?.taskId
		const approvalId = controller.view?.approval?.id
		expect(history.get(taskId ?? "")).toMatchObject({
			engine: "codex",
			nativeTurnState: "running",
			nativeSession: { nativeId: "native-thread" },
		})
		await controller.handle({ kind: "approve", taskId, approvalId: "stale", allow: true }, "stale-approval")
		expect(answer).not.toHaveBeenCalled()
		await controller.handle({ kind: "stop", taskId }, "stop")
		expect(stop).toHaveBeenCalledOnce()
		expect(answer).toHaveBeenCalledExactlyOnceWith(false)
		expect(history.get(taskId ?? "")?.nativeTurnState).toBe("stopped")
		await controller.handle({ kind: "approve", taskId, approvalId, allow: true }, "replayed-approval")
		expect(answer).toHaveBeenCalledTimes(1)
		expect(provider.createTask).not.toHaveBeenCalled()

		const item = history.get(taskId ?? "")
		if (!item) throw new Error("Missing native history")
		await controller.show(item)
		const file = path.join(directory, "new file.ts")
		await writeFile(file, "old")
		const prepare = {
			kind: "prepare-continuation",
			taskId,
			engine: "dory",
			profileId: profile.id,
			model: profile.apiModelId,
		}
		await controller.handle(prepare, "review")
		const draft = outbox.at(-1)?.nativeAgentResult?.handoff
		expect(draft?.text).toContain("pnpm test (exit 1)")
		expect(draft?.text).not.toContain("All checks passed")
		await writeFile(file, "new")
		await controller.handle({ kind: "continue", handoffId: draft?.id, text: "Reviewed" }, "stale-review")
		expect(outbox.at(-1)?.nativeAgentResult?.error).toMatch(/checkout changed after review/)
		expect(provider.createTask).not.toHaveBeenCalled()
		await controller.handle(prepare, "new-review")
		const fresh = outbox.at(-1)?.nativeAgentResult?.handoff
		await controller.handle({ kind: "continue", handoffId: fresh?.id, text: "Reviewed" }, "accepted")
		expect(provider.createTask).toHaveBeenCalledWith(
			"Reviewed",
			undefined,
			undefined,
			expect.objectContaining({ continuedFromTaskId: taskId }),
		)
	} finally {
		await controller.clear()
		await rm(directory, { recursive: true, force: true })
	}
})

it("restores the Dory source when files change during native startup", async () => {
	const directory = await mkdtemp(path.join(tmpdir(), "dory-native-start-"))
	const file = path.join(directory, "untracked.ts")
	await writeFile(file, "old")
	const outbox: ExtensionMessage[] = []
	let current = true
	const source = {
		cwd: directory,
		taskId: "source",
		terminalProcesses: new Map(),
		abortTask: vi.fn(async () => {}),
		dispose: async () => {},
		commandHistory: [{ schemaVersion: 1, command: "pytest", outcome: 1, artifact: "cmd-123.txt" }],
	}
	const provider = {
		cwd: directory,
		context: { globalStorageUri: { fsPath: directory } },
		getState: async () => ({
			currentApiConfigName: profile.name,
			apiConfiguration: profile,
			organizationAllowList: { allowAll: true, providers: {} },
		}),
		getCurrentTask: () => (current ? source : undefined),
		evictCurrentTask: async () => {
			current = false
		},
		createTaskWithHistoryItem: vi.fn(async () => {
			current = true
		}),
		providerSettingsManager: { getProfile: async () => profile },
		taskHistoryStore: {
			get: (id: string) => (id === source.taskId ? { id, task: "Check the source" } : undefined),
		},
		postMessageToWebview: async (message: ExtensionMessage) => {
			outbox.push(message)
		},
		postStateToWebviewWithoutTaskHistory: async () => {},
	}
	// Supplies the controller's source task, profile, history, and webview boundaries.
	const controller = new NativeAgentController(provider as unknown as ClineProvider, new TaskScheduler())
	const run = vi.fn<NativeRuntime["run"]>()
	openCodex.mockReset().mockImplementation(async () => {
		if (!current) await writeFile(file, "new")
		return {
			identity: { accountScope: "account", version: "0.159.0", images: true },
			run,
			stop: async () => {},
			close: async () => {},
		} satisfies NativeRuntime
	})
	try {
		const prepare = {
			kind: "prepare-continuation",
			engine: "codex",
			taskId: source.taskId,
			model: profile.apiModelId,
			profileId: profile.id,
		}
		await controller.handle(prepare, "no-git")
		expect(outbox.at(-1)?.nativeAgentResult?.error).toMatch(/readable Git checkout/)
		expect(source.abortTask).not.toHaveBeenCalled()
		expect(openCodex).not.toHaveBeenCalled()
		execFileSync("git", ["init", "-q", directory])
		await controller.handle(prepare, "review")
		const draft = outbox.at(-1)?.nativeAgentResult?.handoff
		expect(draft?.text).toContain("pytest (exit 1)")
		expect(draft?.text).not.toContain("cmd-123.txt")
		await controller.handle({ kind: "continue", handoffId: draft?.id, text: "Reviewed" }, "start")
		expect(outbox.at(-1)?.nativeAgentResult?.error).toMatch(/checkout changed after review/)
		expect(run).not.toHaveBeenCalled()
		expect(provider.createTaskWithHistoryItem).toHaveBeenCalledOnce()
		expect(current).toBe(true)
	} finally {
		await controller.clear()
		await rm(directory, { recursive: true, force: true })
	}
})
