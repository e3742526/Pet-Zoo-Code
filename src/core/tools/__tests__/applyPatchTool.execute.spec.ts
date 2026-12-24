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

	it("stops later hunks when ignore rules block a resolved deletion target", async () => {
		const ignored = path.join(workspaceRoot, "src", "ignored.txt")
		const later = path.join(workspaceRoot, "src", "later.txt")
		await fs.writeFile(ignored, "keep")
		await fs.writeFile(later, "keep")
		vi.mocked(mockTask.rooIgnoreController!.validateAccess).mockImplementation((entry) => entry !== ignored)

		await requestDeletion("src/ignored.txt\n*** Delete File: src/later.txt")

		expect(mockAskApproval).not.toHaveBeenCalled()
		expect(mockPushToolResult).toHaveBeenCalledTimes(1)
		await expect(fs.readFile(later, "utf8")).resolves.toBe("keep")
	})
})

describe("ApplyPatchTool.execute moves", () => {
	let fixture: string
	let tool: ApplyPatchTool
	let mockAskApproval: MockedFunction<ToolCallbacks["askApproval"]>
	let mockPushToolResult: MockedFunction<(...args: unknown[]) => void>
	let isWriteProtected: MockedFunction<(target: string) => boolean>
	let diffViewProvider: {
		editType?: string
		originalContent?: string
		open: MockedFunction<(relPath: string) => Promise<void>>
		update: MockedFunction<(content: string, final: boolean) => Promise<void>>
		scrollToFirstDiff: MockedFunction<() => void>
		revertChanges: MockedFunction<() => Promise<void>>
		reset: MockedFunction<() => Promise<void>>
		saveChanges: MockedFunction<() => Promise<void>>
		saveDirectly: MockedFunction<(relPath: string, content: string) => Promise<void>>
		pushToolWriteResult: MockedFunction<() => Promise<string>>
	}
	let task: Task

	beforeEach(async () => {
		fixture = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "patch-move-")))
		workspaceRoot = path.join(fixture, "workspace")
		await fs.mkdir(path.join(workspaceRoot, "src"), { recursive: true })
		await fs.writeFile(path.join(workspaceRoot, "src", "a.txt"), "one\n")

		let savedPath = ""
		diffViewProvider = {
			open: vi.fn().mockResolvedValue(undefined),
			update: vi.fn().mockResolvedValue(undefined),
			scrollToFirstDiff: vi.fn(),
			revertChanges: vi.fn().mockResolvedValue(undefined),
			reset: vi.fn().mockResolvedValue(undefined),
			saveChanges: vi.fn().mockResolvedValue(undefined),
			saveDirectly: vi.fn(async (relPath: string, content: string) => {
				savedPath = relPath
				const target = path.resolve(workspaceRoot, relPath)
				await fs.mkdir(path.dirname(target), { recursive: true })
				await fs.writeFile(target, content)
			}),
			pushToolWriteResult: vi.fn(async () => `wrote ${savedPath}`),
		}
		isWriteProtected = vi.fn().mockReturnValue(false)

		// The double provides only the task members that the update and move path uses.
		task = {
			cwd: workspaceRoot,
			consecutiveMistakeCount: 0,
			recordToolError: vi.fn(),
			rooIgnoreController: { validateAccess: vi.fn().mockReturnValue(true) },
			rooProtectedController: { isWriteProtected },
			say: vi.fn().mockResolvedValue(undefined),
			processQueuedMessages: vi.fn(),
			didEditFile: false,
			diffViewProvider,
			providerRef: { deref: () => undefined },
			fileContextTracker: { trackFileContext: vi.fn().mockResolvedValue(undefined) },
		} as unknown as Task

		mockAskApproval = vi.fn().mockResolvedValue(true)
		mockPushToolResult = vi.fn()
		tool = new ApplyPatchTool()
	})

	afterEach(async () => {
		await fs.rm(fixture, { recursive: true, force: true })
	})

	async function requestMove(destination: string) {
		const patch = `*** Begin Patch
*** Update File: src/a.txt
*** Move to: ${destination}
@@
-one
+two
*** End Patch`
		await tool.execute({ patch }, task, {
			askApproval: mockAskApproval,
			handleError: vi.fn().mockResolvedValue(undefined),
			pushToolResult: mockPushToolResult,
			toolCallId: "move-call",
		})
	}

	it("moves the file to the destination and names the extra target for approval", async () => {
		await requestMove("src/b.txt")

		const message = JSON.parse(mockAskApproval.mock.calls[0][1] ?? "{}")
		expect(message).toMatchObject({ additionalFileCount: 1 })
		expect(message.diff).toContain("Move to: src/b.txt")
		expect(diffViewProvider.revertChanges).toHaveBeenCalled()
		await expect(fs.readFile(path.join(workspaceRoot, "src", "b.txt"), "utf8")).resolves.toBe("two\n")
		await expect(fs.lstat(path.join(workspaceRoot, "src", "a.txt"))).rejects.toMatchObject({ code: "ENOENT" })
		expect(mockPushToolResult).toHaveBeenCalledWith("wrote src/b.txt")
	})

	it("keeps the file when the destination is the source path", async () => {
		await requestMove("src/a.txt")

		await expect(fs.readFile(path.join(workspaceRoot, "src", "a.txt"), "utf8")).resolves.toBe("two\n")
		expect(mockPushToolResult).toHaveBeenCalledWith("wrote src/a.txt")
	})

	it("renames the file when the destination differs only in letter case", async () => {
		// A case-insensitive file system (the macOS default) resolves both names to one file.
		await requestMove("src/A.txt")

		await expect(fs.readdir(path.join(workspaceRoot, "src"))).resolves.toEqual(["A.txt"])
		await expect(fs.readFile(path.join(workspaceRoot, "src", "A.txt"), "utf8")).resolves.toBe("two\n")
	})

	it.skipIf(process.platform === "win32")(
		"keeps the content when a link moves to the file that it reaches",
		async () => {
			const source = path.join(workspaceRoot, "src", "a.txt")
			const target = path.join(workspaceRoot, "src", "b.txt")
			await fs.rename(source, target)
			await fs.symlink("b.txt", source)

			await requestMove("src/b.txt")

			expect((await fs.lstat(target)).isFile()).toBe(true)
			await expect(fs.readFile(target, "utf8")).resolves.toBe("two\n")
			await expect(fs.lstat(source)).rejects.toMatchObject({ code: "ENOENT" })
		},
	)

	it.skipIf(process.platform === "win32")("replaces a link to the source with the moved file", async () => {
		const link = path.join(workspaceRoot, "src", "b.txt")
		await fs.symlink("a.txt", link)

		await requestMove("src/b.txt")

		expect((await fs.lstat(link)).isFile()).toBe(true)
		await expect(fs.readFile(link, "utf8")).resolves.toBe("two\n")
		await expect(fs.readdir(path.join(workspaceRoot, "src"))).resolves.toEqual(["b.txt"])
	})

	it("refuses an existing destination file before it opens the diff or asks", async () => {
		const destination = path.join(workspaceRoot, "src", "b.txt")
		await fs.writeFile(destination, "keep\n")

		await requestMove("src/b.txt")

		expect(mockAskApproval).not.toHaveBeenCalled()
		expect(diffViewProvider.open).not.toHaveBeenCalled()
		expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining("already exists"))
		await expect(fs.readFile(destination, "utf8")).resolves.toBe("keep\n")
		await expect(fs.readFile(path.join(workspaceRoot, "src", "a.txt"), "utf8")).resolves.toBe("one\n")
	})

	it("refuses a destination file that appears during approval", async () => {
		const destination = path.join(workspaceRoot, "src", "b.txt")
		mockAskApproval.mockImplementation(async () => {
			await fs.writeFile(destination, "new\n")
			return true
		})

		await requestMove("src/b.txt")

		expect(diffViewProvider.saveDirectly).not.toHaveBeenCalled()
		expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining("already exists"))
		await expect(fs.readFile(destination, "utf8")).resolves.toBe("new\n")
		await expect(fs.readFile(path.join(workspaceRoot, "src", "a.txt"), "utf8")).resolves.toBe("one\n")
	})

	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"reports a source file that the move could not remove",
		async () => {
			const sourceDirectory = path.join(workspaceRoot, "src")
			mockAskApproval.mockImplementation(async () => {
				// A read-only folder keeps its entries, so the source cannot be removed.
				await fs.chmod(sourceDirectory, 0o555)
				return true
			})

			try {
				await requestMove("other/b.txt")
			} finally {
				await fs.chmod(sourceDirectory, 0o755)
			}

			await expect(fs.readFile(path.join(workspaceRoot, "other", "b.txt"), "utf8")).resolves.toBe("two\n")
			expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining("could not remove src/a.txt"))
		},
	)

	it("applies two sections for the same file in order", async () => {
		const file = path.join(workspaceRoot, "src", "a.txt")
		await fs.writeFile(file, "one\ntwo\n")
		// The diff view writes the content of its last update to the file it opened.
		let opened = ""
		let pending = ""
		diffViewProvider.open.mockImplementation(async (relPath) => {
			opened = relPath
		})
		diffViewProvider.update.mockImplementation(async (content) => {
			pending = content
		})
		diffViewProvider.saveChanges.mockImplementation(async () => {
			await fs.writeFile(path.resolve(workspaceRoot, opened), pending)
		})
		const patch = [
			"*** Begin Patch",
			"*** Update File: src/a.txt",
			"@@",
			"-one",
			"+ONE",
			"*** Update File: src/a.txt",
			"@@",
			"-two",
			"+TWO",
			"*** End Patch",
		].join("\n")

		await tool.execute({ patch }, task, {
			askApproval: mockAskApproval,
			handleError: vi.fn().mockResolvedValue(undefined),
			pushToolResult: mockPushToolResult,
			toolCallId: "same-file-call",
		})

		expect(mockAskApproval).toHaveBeenCalledTimes(2)
		await expect(fs.readFile(file, "utf8")).resolves.toBe("ONE\nTWO\n")
	})

	it("rejects a write-protected destination before it opens the diff or asks", async () => {
		isWriteProtected.mockImplementation((target) => target === "src/b.txt")

		await requestMove("src/b.txt")

		expect(mockAskApproval).not.toHaveBeenCalled()
		expect(diffViewProvider.open).not.toHaveBeenCalled()
		expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining("write-protected"))
		await expect(fs.readFile(path.join(workspaceRoot, "src", "a.txt"), "utf8")).resolves.toBe("one\n")
	})

	it.skipIf(process.platform === "win32")(
		"rejects a destination that a symlink resolves outside the workspace",
		async () => {
			const outside = path.join(fixture, "outside")
			await fs.mkdir(outside)
			await fs.symlink(outside, path.join(workspaceRoot, "link"))

			await requestMove("link/b.txt")

			expect(mockAskApproval).not.toHaveBeenCalled()
			expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining("outside workspace"))
			await expect(fs.readdir(outside)).resolves.toEqual([])
			await expect(fs.readFile(path.join(workspaceRoot, "src", "a.txt"), "utf8")).resolves.toBe("one\n")
		},
	)
})
