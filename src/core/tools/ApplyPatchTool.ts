import fs from "fs/promises"
import { lstatSync, realpathSync, unlinkSync } from "fs"
import path from "path"

import { type ClineSayTool, DEFAULT_WRITE_DELAY_MS } from "@roo-code/types"

import { getReadablePath } from "../../utils/path"
import {
	isPathOutsideWorkspace,
	isRealPathOutsideWorkspace,
	isResolvedDirectoryOutsideWorkspace,
} from "../../utils/pathUtils"
import { Task } from "../task/Task"
import { formatResponse } from "../prompts/responses"
import { RecordSource } from "../context-tracking/FileContextTrackerTypes"
import { fileExistsAtPath } from "../../utils/fs"
import { EXPERIMENT_IDS, experiments } from "../../shared/experiments"
import { sanitizeUnifiedDiff, computeDiffStats } from "../diff/stats"
import { BaseTool, ToolCallbacks } from "./BaseTool"
import type { ToolUse } from "../../shared/tools"
import { parsePatch, ParseError, processAllHunks } from "./apply-patch"
import type { ApplyPatchFileChange } from "./apply-patch"

interface ApplyPatchParams {
	patch: string
}

function isMissingEntryError(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException | undefined)?.code
	return code === "ENOENT" || code === "ENOTDIR"
}

/**
 * Compares a move destination with its source. "same" means that both names reach one file:
 * the same path, a name that differs only in letter case on a case-insensitive file system,
 * or a link to the source. "target" means that the source is a link and the destination is the
 * file that it reaches: a rename would replace that file with a link to itself. Any other entry
 * at the destination, including a broken link, is "other".
 */
async function moveDestinationState(
	source: string,
	destination: string,
): Promise<"absent" | "same" | "target" | "other"> {
	const ignoreMissing = (error: unknown) => {
		if (isMissingEntryError(error)) return undefined
		throw error
	}
	const entry = await fs.lstat(destination).catch(ignoreMissing)
	if (!entry) return "absent"
	const [sourceStat, destinationStat] = await Promise.all([
		fs.stat(source, { bigint: true }).catch(ignoreMissing),
		fs.stat(destination, { bigint: true }).catch(ignoreMissing),
	])
	const sameFile =
		sourceStat !== undefined &&
		destinationStat !== undefined &&
		sourceStat.dev === destinationStat.dev &&
		sourceStat.ino === destinationStat.ino
	if (!sameFile) return "other"
	const sourceEntry = await fs.lstat(source)
	return sourceEntry.isSymbolicLink() && !entry.isSymbolicLink() ? "target" : "same"
}

export class ApplyPatchTool extends BaseTool<"apply_patch"> {
	readonly name = "apply_patch" as const

	private static readonly FILE_HEADER_MARKERS = ["*** Add File: ", "*** Delete File: ", "*** Update File: "] as const

	private extractFirstPathFromPatch(patch: string | undefined): string | undefined {
		if (!patch) {
			return undefined
		}

		const lines = patch.split("\n")
		const hasTrailingNewline = patch.endsWith("\n")
		const completeLines = hasTrailingNewline ? lines : lines.slice(0, -1)

		for (const rawLine of completeLines) {
			const line = rawLine.trim()

			for (const marker of ApplyPatchTool.FILE_HEADER_MARKERS) {
				if (!line.startsWith(marker)) {
					continue
				}

				const candidatePath = line.substring(marker.length).trim()
				if (candidatePath.length > 0) {
					return candidatePath
				}
			}
		}

		return undefined
	}

	async execute(params: ApplyPatchParams, task: Task, callbacks: ToolCallbacks): Promise<void> {
		const { patch } = params
		const { handleError, pushToolResult } = callbacks

		try {
			// Validate required parameters
			if (!patch) {
				task.consecutiveMistakeCount++
				task.recordToolError("apply_patch")
				pushToolResult(await task.sayAndCreateMissingParamError("apply_patch", "patch"))
				return
			}

			// Parse the patch
			let parsedPatch
			try {
				parsedPatch = parsePatch(patch)
			} catch (error) {
				task.consecutiveMistakeCount++
				task.recordToolError("apply_patch")
				const errorMessage =
					error instanceof ParseError
						? `Invalid patch format: ${error.message}`
						: `Failed to parse patch: ${error instanceof Error ? error.message : String(error)}`
				pushToolResult(formatResponse.toolError(errorMessage))
				return
			}

			if (parsedPatch.hunks.length === 0) {
				pushToolResult("No file operations found in patch.")
				return
			}

			// Validate .rooignore access before reading or lstat-ing any patch target.
			for (const hunk of parsedPatch.hunks) {
				const pathsToCheck =
					hunk.type === "UpdateFile" && hunk.movePath ? [hunk.path, hunk.movePath] : [hunk.path]
				for (const targetPath of pathsToCheck) {
					const accessAllowed = task.rooIgnoreController?.validateAccess(targetPath)
					if (accessAllowed === false) {
						await task.say("rooignore_error", targetPath)
						pushToolResult(formatResponse.rooIgnoreError(targetPath))
						return
					}
				}
			}

			// Process each hunk
			const readFile = async (filePath: string): Promise<string> => {
				const absolutePath = path.resolve(task.cwd, filePath)
				return await fs.readFile(absolutePath, "utf8")
			}

			let changes: ApplyPatchFileChange[]
			try {
				changes = await processAllHunks(parsedPatch.hunks, readFile)
				// Check all deletions before applying any hunk. Do not follow the last link.
				for (const change of changes) {
					if (change.type === "delete") {
						const entry = await fs.lstat(path.resolve(task.cwd, change.path))
						if (!entry.isFile() && !entry.isSymbolicLink()) {
							throw new Error(`Cannot delete this entry as a file: ${change.path}`)
						}
					}
				}
			} catch (error) {
				task.consecutiveMistakeCount++
				task.recordToolError("apply_patch")
				const errorMessage = `Failed to process patch: ${error instanceof Error ? error.message : String(error)}`
				pushToolResult(formatResponse.toolError(errorMessage))
				return
			}

			// Process each file change and aggregate results into a single tool_result.
			// Stop applying further hunks if any hunk is rejected or fails.
			const results: string[] = []
			let allSucceeded = true
			for (const change of changes) {
				const relPath = change.path
				const absolutePath = path.resolve(task.cwd, relPath)

				// Check access permissions
				const accessAllowed = task.rooIgnoreController?.validateAccess(relPath)
				if (accessAllowed === false) {
					await task.say("rooignore_error", relPath)
					results.push(formatResponse.rooIgnoreError(relPath))
					allSucceeded = false
					break
				}

				// Check if file is write-protected
				const isWriteProtected = task.rooProtectedController?.isWriteProtected(relPath) || false

				const hunkCallbacks: ToolCallbacks = {
					...callbacks,
					pushToolResult: (content) => {
						const text =
							typeof content === "string"
								? content
								: content
										.filter((block) => block.type === "text")
										.map((block) => block.text)
										.join("\n")
						if (text) {
							results.push(text)
						}
					},
				}

				// Each handler reports whether its change was applied. A rejection, an
				// access or protection block, or a failed write stops the remaining hunks.
				let succeeded = false
				try {
					if (change.type === "add") {
						succeeded = await this.handleAddFile(
							change,
							absolutePath,
							relPath,
							task,
							hunkCallbacks,
							isWriteProtected,
						)
					} else if (change.type === "delete") {
						succeeded = await this.handleDeleteFile(
							absolutePath,
							relPath,
							task,
							hunkCallbacks,
							isWriteProtected,
						)
					} else if (change.type === "update") {
						succeeded = await this.handleUpdateFile(
							change,
							absolutePath,
							relPath,
							task,
							hunkCallbacks,
							isWriteProtected,
						)
					}
				} catch (error) {
					// Report the hunks already applied with the error, because only one
					// tool_result is accepted for this call.
					if (results.length > 0 && error instanceof Error) {
						error.message = `${error.message}\n\nChanges applied before the failure:\n${results.join("\n\n")}`
					}
					throw error
				}

				if (!succeeded) {
					allSucceeded = false
					break
				}
			}

			if (allSucceeded) {
				task.consecutiveMistakeCount = 0
			}
			if (results.length > 0) {
				pushToolResult(results.join("\n\n"))
			}
		} catch (error) {
			await handleError("apply patch", error as Error)
			await task.diffViewProvider.reset()
		}
	}

	private async handleAddFile(
		change: ApplyPatchFileChange,
		absolutePath: string,
		relPath: string,
		task: Task,
		callbacks: ToolCallbacks,
		isWriteProtected: boolean,
	): Promise<boolean> {
		const { askApproval, pushToolResult } = callbacks

		// Check if file already exists
		const fileExists = await fileExistsAtPath(absolutePath)
		if (fileExists) {
			task.consecutiveMistakeCount++
			task.recordToolError("apply_patch")
			const errorMessage = `File already exists: ${relPath}. Use Update File instead.`
			await task.say("error", errorMessage)
			pushToolResult(formatResponse.toolError(errorMessage))
			return false
		}

		const newContent = change.newContent || ""
		const isOutsideWorkspace = isPathOutsideWorkspace(absolutePath)

		// Initialize diff view for new file
		task.diffViewProvider.editType = "create"
		task.diffViewProvider.originalContent = undefined

		const diff = formatResponse.createPrettyPatch(relPath, "", newContent)

		// Check experiment settings
		const provider = task.providerRef.deref()
		const state = await provider?.getState()
		const diagnosticsEnabled = state?.diagnosticsEnabled ?? true
		const writeDelayMs = state?.writeDelayMs ?? DEFAULT_WRITE_DELAY_MS
		const isPreventFocusDisruptionEnabled = experiments.isEnabled(
			state?.experiments ?? {},
			EXPERIMENT_IDS.PREVENT_FOCUS_DISRUPTION,
		)

		const sanitizedDiff = sanitizeUnifiedDiff(diff || "")
		const diffStats = computeDiffStats(sanitizedDiff) || undefined

		const sharedMessageProps: ClineSayTool = {
			tool: "appliedDiff",
			path: getReadablePath(task.cwd, relPath),
			diff: sanitizedDiff,
			isOutsideWorkspace,
		}

		const completeMessage = JSON.stringify({
			...sharedMessageProps,
			content: sanitizedDiff,
			isProtected: isWriteProtected,
			diffStats,
		} satisfies ClineSayTool)

		// Show diff view if focus disruption prevention is disabled
		if (!isPreventFocusDisruptionEnabled) {
			await task.diffViewProvider.open(relPath)
			await task.diffViewProvider.update(newContent, true)
			task.diffViewProvider.scrollToFirstDiff()
		}

		const didApprove = await askApproval("tool", completeMessage, undefined, isWriteProtected)

		if (!didApprove) {
			if (!isPreventFocusDisruptionEnabled) {
				await task.diffViewProvider.revertChanges()
			}
			pushToolResult("Changes were rejected by the user.")
			await task.diffViewProvider.reset()
			return false
		}

		// Save the changes
		if (isPreventFocusDisruptionEnabled) {
			await task.diffViewProvider.saveDirectly(relPath, newContent, true, diagnosticsEnabled, writeDelayMs)
		} else {
			await task.diffViewProvider.saveChanges(diagnosticsEnabled, writeDelayMs)
		}

		// Track file edit operation
		await task.fileContextTracker.trackFileContext(relPath, "roo_edited" as RecordSource)
		task.didEditFile = true

		const message = await task.diffViewProvider.pushToolWriteResult(task, task.cwd, true)
		pushToolResult(message)
		await task.diffViewProvider.reset()
		task.processQueuedMessages()
		return true
	}

	private async handleDeleteFile(
		absolutePath: string,
		relPath: string,
		task: Task,
		callbacks: ToolCallbacks,
		isWriteProtected: boolean,
	): Promise<boolean> {
		const { askApproval, pushToolResult } = callbacks

		// unlink follows directory links but removes the final entry itself.
		const requestedParent = path.dirname(absolutePath)
		const entry = lstatSync(absolutePath, { bigint: true, throwIfNoEntry: false })
		if (!entry) {
			task.consecutiveMistakeCount++
			task.recordToolError("apply_patch")
			const errorMessage = `File not found: ${relPath}. Cannot delete a non-existent file.`
			await task.say("error", errorMessage)
			pushToolResult(formatResponse.toolError(errorMessage))
			return false
		}
		const parent = realpathSync.native(requestedParent)
		const parentStat = lstatSync(parent, { bigint: true })
		const target = path.join(parent, path.basename(absolutePath))
		if (!parentStat.isDirectory()) {
			throw new Error("The deletion parent is not a directory.")
		}

		if (task.rooIgnoreController?.validateAccess(target) === false) {
			await task.say("rooignore_error", relPath)
			pushToolResult(formatResponse.rooIgnoreError(relPath))
			return false
		}

		const isProtected = isWriteProtected || Boolean(task.rooProtectedController?.isWriteProtected(target))
		const isOutsideWorkspace = isResolvedDirectoryOutsideWorkspace(parent)
		const displayPath = isOutsideWorkspace ? target : getReadablePath(task.cwd, target)
		const completeMessage = JSON.stringify({
			tool: "appliedDiff",
			path: displayPath,
			diff: `File will be deleted: ${displayPath}`,
			content: `Delete file: ${displayPath}`,
			isOutsideWorkspace,
			isProtected,
		} satisfies ClineSayTool)

		const didApprove = await askApproval("tool", completeMessage, undefined, isProtected, {
			fileTargets: [{ absolutePath: target, isOutsideWorkspace }],
		})

		if (!didApprove) {
			pushToolResult("Delete operation was rejected by the user.")
			return false
		}

		try {
			// Verify the same parent after approval, with no async gap before unlink.
			const currentParent = lstatSync(parent, { bigint: true })
			if (
				realpathSync.native(requestedParent) !== parent ||
				realpathSync.native(parent) !== parent ||
				!currentParent.isDirectory() ||
				currentParent.dev !== parentStat.dev ||
				currentParent.ino !== parentStat.ino ||
				(!isOutsideWorkspace && isResolvedDirectoryOutsideWorkspace(parent))
			) {
				throw new Error("The deletion parent changed during approval. Request the deletion again.")
			}
			const currentEntry = lstatSync(target, { bigint: true })
			if (currentEntry.dev !== entry.dev || currentEntry.ino !== entry.ino) {
				throw new Error("The file changed during approval. Request the deletion again.")
			}
			unlinkSync(target)
		} catch (error) {
			const errorMessage = `Failed to delete file '${relPath}': ${error instanceof Error ? error.message : String(error)}`
			await task.say("error", errorMessage)
			pushToolResult(formatResponse.toolError(errorMessage))
			return false
		}

		task.didEditFile = true
		pushToolResult(`Successfully deleted ${relPath}`)
		task.processQueuedMessages()
		return true
	}

	private async handleUpdateFile(
		change: ApplyPatchFileChange,
		absolutePath: string,
		relPath: string,
		task: Task,
		callbacks: ToolCallbacks,
		isWriteProtected: boolean,
	): Promise<boolean> {
		const { askApproval, pushToolResult } = callbacks

		// Check if file exists
		const fileExists = await fileExistsAtPath(absolutePath)
		if (!fileExists) {
			task.consecutiveMistakeCount++
			task.recordToolError("apply_patch")
			const errorMessage = `File not found: ${relPath}. Cannot update a non-existent file.`
			await task.say("error", errorMessage)
			pushToolResult(formatResponse.toolError(errorMessage))
			return false
		}

		const originalContent = change.originalContent || ""
		const newContent = change.newContent || ""
		const isOutsideWorkspace = isPathOutsideWorkspace(absolutePath)

		// Check a move destination before the diff view opens or approval is requested,
		// so the user never approves a change that is then refused.
		const movePath = change.movePath
		const moveAbsolutePath = movePath ? path.resolve(task.cwd, movePath) : undefined
		if (movePath && moveAbsolutePath) {
			const moveCheck = await this.validateMoveDestination(task, absolutePath, movePath, moveAbsolutePath)
			if (moveCheck.kind !== "ok") {
				if (moveCheck.kind === "rooignore") {
					await task.say("rooignore_error", movePath)
					pushToolResult(formatResponse.rooIgnoreError(movePath))
				} else {
					task.consecutiveMistakeCount++
					task.recordToolError("apply_patch")
					await task.say("error", moveCheck.message)
					pushToolResult(formatResponse.toolError(moveCheck.message))
				}
				return false
			}
		}

		// Initialize diff view
		task.diffViewProvider.editType = "modify"
		task.diffViewProvider.originalContent = originalContent

		// Generate and validate diff. A pure rename has no content diff but must still move.
		const contentDiff = formatResponse.createPrettyPatch(relPath, originalContent, newContent)
		const diff = movePath ? `Move to: ${movePath}\n${contentDiff}` : contentDiff
		if (!diff) {
			pushToolResult(`No changes needed for '${relPath}'`)
			await task.diffViewProvider.reset()
			return true
		}

		// Check experiment settings
		const provider = task.providerRef.deref()
		const state = await provider?.getState()
		const diagnosticsEnabled = state?.diagnosticsEnabled ?? true
		const writeDelayMs = state?.writeDelayMs ?? DEFAULT_WRITE_DELAY_MS
		const isPreventFocusDisruptionEnabled = experiments.isEnabled(
			state?.experiments ?? {},
			EXPERIMENT_IDS.PREVENT_FOCUS_DISRUPTION,
		)

		const sanitizedDiff = sanitizeUnifiedDiff(diff)
		const diffStats = computeDiffStats(sanitizedDiff) || undefined

		const sharedMessageProps: ClineSayTool = {
			tool: "appliedDiff",
			path: getReadablePath(task.cwd, relPath),
			diff: sanitizedDiff,
			originalContent,
			isOutsideWorkspace,
		}

		const completeMessage = JSON.stringify({
			...sharedMessageProps,
			content: sanitizedDiff,
			isProtected: isWriteProtected,
			diffStats,
			// A move also writes the destination, which the message does not name as a path.
			// Count it as an unnamed file so allowedWriteFiles patterns for the source alone
			// cannot auto-approve a write to the destination.
			...(movePath ? { additionalFileCount: 1 } : {}),
		} satisfies ClineSayTool)

		// Show diff view if focus disruption prevention is disabled
		if (!isPreventFocusDisruptionEnabled) {
			await task.diffViewProvider.open(relPath)
			await task.diffViewProvider.update(newContent, true)
			task.diffViewProvider.scrollToFirstDiff()
		}

		const didApprove = await askApproval("tool", completeMessage, undefined, isWriteProtected)

		if (!didApprove) {
			if (!isPreventFocusDisruptionEnabled) {
				await task.diffViewProvider.revertChanges()
			}
			pushToolResult("Changes were rejected by the user.")
			await task.diffViewProvider.reset()
			return false
		}

		// Handle file move if specified
		let sourceRemovalWarning: string | undefined
		if (movePath && moveAbsolutePath) {
			// Check the destination again: the filesystem can change during approval.
			const moveCheck = await this.validateMoveDestination(task, absolutePath, movePath, moveAbsolutePath)
			if (moveCheck.kind !== "ok") {
				task.consecutiveMistakeCount++
				task.recordToolError("apply_patch")
				await task.say("error", moveCheck.message)
				pushToolResult(formatResponse.toolError(moveCheck.message))
				if (!isPreventFocusDisruptionEnabled) {
					await task.diffViewProvider.revertChanges()
				}
				await task.diffViewProvider.reset()
				return false
			}

			// The diff view edited the source document. Close it unchanged so no dirty
			// buffer is left that could recreate the source file when it is saved later.
			if (!isPreventFocusDisruptionEnabled) {
				await task.diffViewProvider.revertChanges()
			}

			// The destination can be the source file itself: the same path, a name that differs
			// only in letter case on a case-insensitive file system, or a link to the source.
			// Writing it and then removing the source would delete the only copy, so rename
			// the file first and do not remove anything afterwards.
			const { sameFile } = moveCheck
			if (sameFile) {
				await fs.rename(absolutePath, moveAbsolutePath)
			}

			// Save new content to the new path. saveDirectly also records the destination
			// for the write result and its diagnostics.
			await task.diffViewProvider.saveDirectly(
				movePath,
				newContent,
				!isPreventFocusDisruptionEnabled,
				diagnosticsEnabled,
				writeDelayMs,
			)

			if (!sameFile) {
				try {
					await fs.unlink(absolutePath)
				} catch (error) {
					// The destination is written. Report the leftover source instead of only logging it.
					sourceRemovalWarning = `The new file ${movePath} was written, but Dory Code could not remove ${relPath}: ${error instanceof Error ? error.message : String(error)}. Remove ${relPath} if it is no longer needed.`
					await task.say("error", sourceRemovalWarning)
				}
			}

			await task.fileContextTracker.trackFileContext(movePath, "roo_edited" as RecordSource)
		} else {
			// Save changes to the same file
			if (isPreventFocusDisruptionEnabled) {
				await task.diffViewProvider.saveDirectly(relPath, newContent, false, diagnosticsEnabled, writeDelayMs)
			} else {
				await task.diffViewProvider.saveChanges(diagnosticsEnabled, writeDelayMs)
			}

			await task.fileContextTracker.trackFileContext(relPath, "roo_edited" as RecordSource)
		}

		task.didEditFile = true

		const message = await task.diffViewProvider.pushToolWriteResult(task, task.cwd, false)
		pushToolResult(sourceRemovalWarning ? `${message}\n\n${sourceRemovalWarning}` : message)
		await task.diffViewProvider.reset()
		task.processQueuedMessages()
		return true
	}

	/**
	 * Checks a move destination against .rooignore, write protection, the workspace
	 * boundary and existing files. The boundary check resolves symlinks, so a link inside
	 * the workspace cannot redirect the write outside it. An existing destination is refused,
	 * as Add File refuses one: the approval shows only the source diff, so the user would not
	 * see that another file is replaced.
	 */
	private async validateMoveDestination(
		task: Task,
		sourceAbsolutePath: string,
		movePath: string,
		moveAbsolutePath: string,
	): Promise<{ kind: "rooignore" | "error"; message: string } | { kind: "ok"; sameFile: boolean }> {
		if (task.rooIgnoreController?.validateAccess(movePath) === false) {
			return { kind: "rooignore", message: formatResponse.rooIgnoreError(movePath) }
		}
		if (task.rooProtectedController?.isWriteProtected(movePath)) {
			return { kind: "error", message: `Cannot move file to write-protected path: ${movePath}` }
		}
		if (isPathOutsideWorkspace(moveAbsolutePath) || (await isRealPathOutsideWorkspace(moveAbsolutePath))) {
			return { kind: "error", message: `Cannot move file to path outside workspace: ${movePath}` }
		}
		let destination: Awaited<ReturnType<typeof moveDestinationState>>
		try {
			destination = await moveDestinationState(sourceAbsolutePath, moveAbsolutePath)
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error)
			return { kind: "error", message: `Cannot check the move destination ${movePath}: ${reason}` }
		}
		if (destination === "other") {
			return {
				kind: "error",
				message: `Cannot move file: ${movePath} already exists. Delete it in an earlier section of the patch, or update it instead.`,
			}
		}
		return { kind: "ok", sameFile: destination === "same" }
	}

	override async handlePartial(task: Task, block: ToolUse<"apply_patch">): Promise<void> {
		const patch: string | undefined = block.params.patch
		const candidateRelPath = this.extractFirstPathFromPatch(patch)
		const fallbackDisplayPath = path.basename(task.cwd) || "workspace"
		const resolvedRelPath = candidateRelPath ?? ""
		const absolutePath = path.resolve(task.cwd, resolvedRelPath)
		const displayPath = candidateRelPath ? getReadablePath(task.cwd, candidateRelPath) : fallbackDisplayPath

		let patchPreview: string | undefined
		if (patch) {
			// Show first few lines of the patch
			const lines = patch.split("\n").slice(0, 5)
			patchPreview = lines.join("\n") + (patch.split("\n").length > 5 ? "\n..." : "")
		}

		const sharedMessageProps: ClineSayTool = {
			tool: "appliedDiff",
			path: displayPath || path.basename(task.cwd) || "workspace",
			diff: patchPreview || "Parsing patch...",
			isOutsideWorkspace: isPathOutsideWorkspace(absolutePath),
		}

		await task.ask("tool", JSON.stringify(sharedMessageProps), block.partial).catch(() => {})
	}
}

export const applyPatchTool = new ApplyPatchTool()
