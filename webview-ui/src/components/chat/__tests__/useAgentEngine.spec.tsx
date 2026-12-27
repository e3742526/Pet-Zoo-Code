import { act, renderHook } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { providerIdentifiers, type NativeAgentHandoff, type WebviewMessage } from "@roo-code/types"

import { vscode } from "@src/utils/vscode"
import { useAgentEngine } from "../useAgentEngine"

vi.mock("@src/utils/vscode", () => ({ vscode: { postMessage: vi.fn() } }))
vi.mock("@src/context/ExtensionStateContext", () => ({
	useExtensionState: () => ({
		apiConfiguration: { apiProvider: providerIdentifiers.openaiCodex, apiModelId: "gpt-6-sol" },
		currentApiConfigName: "Codex profile",
		listApiConfigMeta: [{ id: "p1", name: "Codex profile" }],
		cwd: "/workspace",
	}),
}))

const handoff: NativeAgentHandoff = {
	id: "handoff-1",
	engine: "codex",
	connection: "Codex profile",
	model: "gpt-6-sol",
	route: "subscription",
	cwd: "/workspace",
	text: "Continue this task.",
}

describe("useAgentEngine handoff", () => {
	beforeEach(() => vi.mocked(vscode.postMessage).mockClear())

	/** The last request, without the setup check that the hook sends when no task is open. */
	const lastRequest = (): WebviewMessage | undefined =>
		vi
			.mocked(vscode.postMessage)
			.mock.calls.map(([message]) => message)
			.findLast(({ nativeAgentCommand }) => nativeAgentCommand?.kind !== "discover")
	function reply(result: { handoff?: NativeAgentHandoff; error?: string }) {
		const requestId = lastRequest()?.requestId
		act(() => {
			window.dispatchEvent(
				new MessageEvent("message", {
					data: { type: "nativeAgentResult", nativeAgentResult: { requestId, ...result } },
				}),
			)
		})
	}

	/** Renders the hook for the source task and opens the handoff review. */
	function openReview() {
		const view = renderHook(({ taskId }: { taskId?: string }) => useAgentEngine(taskId), {
			initialProps: { taskId: "source" } as { taskId?: string },
		})
		act(() => view.result.current.prepareContinuation("codex"))
		reply({ handoff })
		expect(view.result.current.handoff).toEqual(handoff)
		return view
	}

	it("closes the review when the user opens another task", () => {
		const { result, rerender } = openReview()
		rerender({ taskId: "other" })
		expect(result.current.handoff).toBeUndefined()
		// The extension host dropped the handoff, so it must not return with the source task.
		rerender({ taskId: "source" })
		expect(result.current.handoff).toBeUndefined()
	})

	it("keeps the review for another try when the linked task does not start", () => {
		const { result, rerender } = openReview()
		act(() => result.current.continueTask("Reviewed"))
		rerender({ taskId: undefined })
		rerender({ taskId: "source" })
		reply({ error: "The checkout is reserved." })
		expect(result.current.error).toBe("The checkout is reserved.")
		expect(result.current.handoff).toEqual(handoff)
		expect(result.current.pending).toBe(false)
	})

	it("closes the review after the linked task starts", () => {
		const { result, rerender } = openReview()
		act(() => result.current.continueTask("Reviewed"))
		rerender({ taskId: "linked" })
		reply({})
		expect(result.current.handoff).toBeUndefined()
	})

	it("stays pending after Cancel until the source task is open again", () => {
		const { result } = openReview()
		act(() => result.current.cancelContinuation())
		expect(lastRequest()?.nativeAgentCommand).toEqual({ kind: "cancel-continuation", handoffId: handoff.id })
		expect(result.current.handoff).toBeUndefined()
		expect(result.current.pending).toBe(true)
		reply({})
		expect(result.current.pending).toBe(false)
	})
})
