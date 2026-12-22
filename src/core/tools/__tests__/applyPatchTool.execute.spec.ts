import fs from "fs/promises"
import os from "os"
import path from "path"

import type { MockedFunction } from "vitest"

import { checkAutoApproval } from "../../auto-approval"
import { baseState } from "../../auto-approval/__tests__/fixtures"
import type { Task } from "../../task/Task"
import { ApplyPatchTool } from "../ApplyPatchTool"
import type { ToolCallbacks } from "../BaseTool"

let workspaceRoot: string

vi.mock("vscode", async (importOriginal) => ({
	...(await importOriginal<typeof import("vscode")>()),
	workspace: {
		get workspaceFolders() {
			return [{ uri: { fsPath: workspaceRoot } }]
		},
	},
}))

describe("ApplyPatchTool.execute deletion", () => {
	let fixture: string

	let tool: ApplyPatchTool
	let mockTask: Pick<
		Task,
		| "cwd"
		| "consecutiveMistakeCount"
		| "recordToolUsage"
		| "recordToolError"
		| "rooIgnoreController"
		| "rooProtectedController"
		| "say"
		| "processQueuedMessages"
		| "didEditFile"
	>
	let mockAskApproval: MockedFunction<ToolCallbacks["askApproval"]>
	let mockHandleError: MockedFunction<(...args: unknown[]) => Promise<void>>
	let mockPushToolResult: MockedFunction<(...args: unknown[]) => void>

	beforeEach(async () => {
		vi.clearAllMocks()

		fixture = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "patch-delete-")))
		workspaceRoot = path.join(fixture, "workspace")
		await fs.mkdir(path.join(workspaceRoot, "src"), { recursive: true })

		mockTask = {
			cwd: workspaceRoot,
			consecutiveMistakeCount: 0,
			recordToolUsage: vi.fn(),
			recordToolError: vi.fn(),
			// These two doubles provide the access and protection checks used by the tool.
			rooIgnoreController: {
				validateAccess: vi.fn().mockReturnValue(true),
			} as unknown as Task["rooIgnoreController"],
			rooProtectedController: {
				isWriteProtected: vi.fn().mockReturnValue(false),
			} as unknown as Task["rooProtectedController"],
			say: vi.fn().mockResolvedValue(undefined),
			processQueuedMessages: vi.fn(),
			didEditFile: false,
		}

		mockAskApproval = vi.fn().mockResolvedValue(true)
		mockHandleError = vi.fn().mockResolvedValue(undefined)
		mockPushToolResult = vi.fn()

		tool = new ApplyPatchTool()
	})

	afterEach(async () => {
		await fs.rm(fixture, { recursive: true, force: true })
	})

	async function requestDeletion(relativePath: string) {
		const patch = `*** Begin Patch
*** Delete File: ${relativePath}
*** End Patch`

		// The deletion path uses only the task members declared in the fixture.
		await tool.execute({ patch }, mockTask as Task, {
			askApproval: mockAskApproval,
			handleError: mockHandleError,
			pushToolResult: mockPushToolResult,
			toolCallId: "test-tool-call-id",
		})
	}

	it("deletes the file and records no local tool usage on success", async () => {
		const file = path.join(workspaceRoot, "src", "obsolete.ts")
		await fs.writeFile(file, "old file")
		await requestDeletion("src/obsolete.ts")
		await expect(fs.lstat(file)).rejects.toMatchObject({ code: "ENOENT" })

		expect(mockAskApproval).toHaveBeenCalled()
		expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining("Successfully deleted"))
		expect(mockTask.didEditFile).toBe(true)
		expect(mockHandleError).not.toHaveBeenCalled()

		// Usage is recorded once at the central presentAssistantMessage
		// attribution point, not locally by the handler.
		expect(mockTask.recordToolUsage).not.toHaveBeenCalled()
		expect(mockTask.recordToolError).not.toHaveBeenCalled()
	})

	it("uses the resolved entry for outside approval and write allowlists", async () => {
		const otherDirectory = path.join(fixture, "workspace-other")
		await fs.mkdir(otherDirectory)
		const file = path.join(otherDirectory, "notes.txt")
		await fs.writeFile(file, "keep")
		await fs.symlink(otherDirectory, path.join(workspaceRoot, "alias"), "junction")
		mockAskApproval.mockResolvedValue(false)

		await requestDeletion("alias/notes.txt")

		const [ask, text, , isProtected, context] = mockAskApproval.mock.calls[0]
		const state = { ...baseState, alwaysAllowWrite: true, allowedWriteFiles: ["alias/**"] }
		const input = { cwd: workspaceRoot, ask, text, isProtected, fileTargets: context?.fileTargets }
		expect(JSON.parse(text ?? "{}")).toMatchObject({ path: file, isOutsideWorkspace: true })
		expect(context?.fileTargets).toEqual([{ absolutePath: file, isOutsideWorkspace: true }])
		await expect(checkAutoApproval({ ...input, state })).resolves.toEqual({ decision: "ask" })
		await expect(
			checkAutoApproval({ ...input, state: { ...state, alwaysAllowWriteOutsideWorkspace: true } }),
		).resolves.toEqual({ decision: "approve" })
		await expect(fs.readFile(file, "utf8")).resolves.toBe("keep")
	})

	it("keeps a file that replaced the entry shown for approval", async () => {
		const file = path.join(workspaceRoot, "src", "notes.txt")
		await fs.writeFile(file, "original")
		mockAskApproval.mockImplementation(async () => {
			await fs.rename(file, file + ".saved")
			await fs.writeFile(file, "replacement")
			return true
		})
		await requestDeletion("src/notes.txt")
		await expect(fs.readFile(file, "utf8")).resolves.toBe("replacement")
		expect(mockTask.didEditFile).toBe(false)
	})

	it("reports a missing file without requesting approval", async () => {
		await requestDeletion("src/missing.txt")
		expect(mockAskApproval).not.toHaveBeenCalled()
		expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining("ENOENT"))
		expect(mockTask.recordToolError).toHaveBeenCalledWith("apply_patch")
	})

	it("checks the resolved path against ignore rules before asking", async () => {
		const file = path.join(workspaceRoot, "src", "ignored.txt")
		await fs.writeFile(file, "keep")
		vi.mocked(mockTask.rooIgnoreController!.validateAccess).mockImplementation((entry) => entry !== file)
		await requestDeletion("src/ignored.txt")
		expect(mockAskApproval).not.toHaveBeenCalled()
		await expect(fs.readFile(file, "utf8")).resolves.toBe("keep")
	})

	it("stops when the approved parent directory is replaced", async () => {
		const parent = path.join(workspaceRoot, "src")
		const file = path.join(parent, "notes.txt")
		await fs.writeFile(file, "original")
		mockAskApproval.mockImplementation(async () => {
			await fs.rename(parent, path.join(workspaceRoot, "previous-src"))
			await fs.mkdir(parent)
			await fs.writeFile(file, "replacement")
			return true
		})

		await requestDeletion("src/notes.txt")

		expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining("parent changed during approval"))
		await expect(fs.readFile(file, "utf8")).resolves.toBe("replacement")
		expect(mockTask.didEditFile).toBe(false)
	})

	it.skipIf(process.platform === "win32")("can delete a dangling symlink without reading its target", async () => {
		const link = path.join(workspaceRoot, "broken")
		await fs.symlink(path.join(fixture, "missing"), link)
		await requestDeletion("broken")
		expect(mockAskApproval).toHaveBeenCalledOnce()
		await expect(fs.lstat(link)).rejects.toMatchObject({ code: "ENOENT" })
	})

	it("checks all deletion entries before it changes the first one", async () => {
		const file = path.join(workspaceRoot, "src", "keep.txt")
		await fs.writeFile(file, "keep")
		await requestDeletion("src/keep.txt\n*** Delete File: src/missing.txt")
		expect(mockAskApproval).not.toHaveBeenCalled()
		await expect(fs.readFile(file, "utf8")).resolves.toBe("keep")
	})

	it.skipIf(process.platform === "win32")("removes a final symlink without removing its referent", async () => {
		const file = path.join(fixture, "notes.txt")
		const link = path.join(workspaceRoot, "notes.txt")
		await fs.writeFile(file, "keep")
		await fs.symlink(file, link)
		await requestDeletion("notes.txt")
		expect(mockAskApproval.mock.calls[0][4]?.fileTargets).toEqual([
			{ absolutePath: link, isOutsideWorkspace: false },
		])
		await expect(fs.lstat(link)).rejects.toMatchObject({ code: "ENOENT" })
		await expect(fs.readFile(file, "utf8")).resolves.toBe("keep")
	})

	it("blocks .rooignore paths before inspecting target files", async () => {
		vi.mocked(mockTask.rooIgnoreController!.validateAccess).mockImplementation(
			(entry) => entry !== "src/secret.txt",
		)
		await requestDeletion("src/secret.txt")

		expect(mockTask.say).toHaveBeenCalledWith("rooignore_error", "src/secret.txt")
		expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining("src/secret.txt"))
		expect(mockPushToolResult).not.toHaveBeenCalledWith(expect.stringContaining("ENOENT"))
		expect(mockAskApproval).not.toHaveBeenCalled()
	})

	it("stops multi-file patches on rejection and emits one aggregated result on success", async () => {
		const first = path.join(workspaceRoot, "src", "first.txt")
		const second = path.join(workspaceRoot, "src", "second.txt")
		await fs.writeFile(first, "one")
		await fs.writeFile(second, "two")

		mockAskApproval.mockResolvedValueOnce(false)
		await requestDeletion("src/first.txt\n*** Delete File: src/second.txt")
		expect(mockAskApproval).toHaveBeenCalledTimes(1)
		expect(mockPushToolResult).toHaveBeenCalledTimes(1)
		await expect(fs.readFile(second, "utf8")).resolves.toBe("two")

		mockAskApproval.mockReset().mockResolvedValue(true)
		mockPushToolResult.mockClear()
		await requestDeletion("src/first.txt\n*** Delete File: src/second.txt")
		expect(mockAskApproval).toHaveBeenCalledTimes(2)
		expect(mockPushToolResult).toHaveBeenCalledTimes(1)
		expect(mockPushToolResult.mock.calls[0][0]).toContain("first.txt")
		expect(mockPushToolResult.mock.calls[0][0]).toContain("second.txt")
	})
})
