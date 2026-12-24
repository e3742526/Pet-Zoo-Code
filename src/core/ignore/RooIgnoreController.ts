import path from "path"
import { fileExistsAtPath } from "../../utils/fs"
import { resolveSymlinksInPath } from "../../utils/pathUtils"
import { parseCommand } from "../../shared/parse-command"
import fs from "fs/promises"
import ignore, { Ignore } from "ignore"
import * as vscode from "vscode"

export const LOCK_TEXT_SYMBOL = "\u{1F512}"

/**
 * Controls LLM access to files by enforcing ignore patterns.
 * Designed to be instantiated once in Cline.ts and passed to file manipulation services.
 * Uses the 'ignore' library to support standard .gitignore syntax in .rooignore files.
 */
export class RooIgnoreController {
	private cwd: string
	private ignoreInstance: Ignore
	private loadCount = 0
	private disposables: vscode.Disposable[] = []
	rooIgnoreContent: string | undefined

	constructor(cwd: string) {
		this.cwd = cwd
		this.ignoreInstance = ignore()
		this.rooIgnoreContent = undefined
		// Set up file watcher for .rooignore
		this.setupFileWatcher()
	}

	/**
	 * Initialize the controller by loading custom patterns
	 * Must be called after construction and before using the controller
	 */
	async initialize(): Promise<void> {
		await this.loadRooIgnore()
	}

	/**
	 * Set up the file watcher for .rooignore changes
	 */
	private setupFileWatcher(): void {
		const rooignorePattern = new vscode.RelativePattern(this.cwd, ".rooignore")
		const fileWatcher = vscode.workspace.createFileSystemWatcher(rooignorePattern)

		// Watch for changes and updates
		this.disposables.push(
			fileWatcher.onDidChange(() => {
				this.loadRooIgnore()
			}),
			fileWatcher.onDidCreate(() => {
				this.loadRooIgnore()
			}),
			fileWatcher.onDidDelete(() => {
				this.loadRooIgnore()
			}),
		)

		// Add fileWatcher itself to disposables
		this.disposables.push(fileWatcher)
	}

	/**
	 * Load custom patterns from .rooignore if it exists.
	 * The previous patterns stay active until the new ones are ready, and after a read error.
	 */
	private async loadRooIgnore(): Promise<void> {
		const load = ++this.loadCount
		try {
			const ignorePath = path.join(this.cwd, ".rooignore")
			const content = (await fileExistsAtPath(ignorePath)) ? await fs.readFile(ignorePath, "utf8") : undefined
			// A newer load reads a newer file. Do not replace its result.
			if (load !== this.loadCount) {
				return
			}
			const ignoreInstance = ignore()
			if (content !== undefined) {
				ignoreInstance.add(content)
				ignoreInstance.add(".rooignore")
			}
			this.ignoreInstance = ignoreInstance
			this.rooIgnoreContent = content
		} catch (error) {
			// Should never happen: reading file failed even though it exists
			console.error("Unexpected error loading .rooignore:", error)
		}
	}

	/** Check one absolute path against the patterns. Returns undefined for a path outside the root. */
	private isIgnoredUnder(root: string, absolutePath: string): boolean | undefined {
		const relativePath = path.relative(root, absolutePath).toPosix()
		return ignore.isPathValid(relativePath) ? this.ignoreInstance.ignores(relativePath) : undefined
	}

	/**
	 * Check if a file should be accessible to the LLM.
	 * The path itself and the target of its symlinks must both be allowed.
	 * @param filePath - Path to check (relative to cwd)
	 * @returns true if file is accessible, false if ignored
	 */
	validateAccess(filePath: string): boolean {
		// Always allow access if .rooignore does not exist
		if (!this.rooIgnoreContent) {
			return true
		}
		try {
			const absolutePath = path.resolve(this.cwd, filePath)
			if (this.isIgnoredUnder(this.cwd, absolutePath)) {
				return false
			}

			const realPath = resolveSymlinksInPath(absolutePath)
			if (realPath === null || realPath === absolutePath) {
				return true
			}
			const ignored = this.isIgnoredUnder(this.cwd, realPath)
			if (ignored !== undefined) {
				return !ignored
			}
			// The workspace root can itself be behind a symlink.
			const realCwd = resolveSymlinksInPath(this.cwd)
			return realCwd === null || !this.isIgnoredUnder(realCwd, realPath)
		} catch {
			// Allow access to files outside cwd or on errors (backward compatibility)
			return true
		}
	}

	/**
	 * Check if a terminal command should be allowed to execute based on file access patterns
	 * @param command - Terminal command to validate
	 * @returns path of file that is being accessed if it is being accessed, undefined if command is allowed
	 */
	validateCommand(command: string): string | undefined {
		// Always allow if no .rooignore exists
		if (!this.rooIgnoreContent) {
			return undefined
		}

		// Check the whole text too: the parser returns no parts for some malformed commands.
		for (const part of [command, ...parseCommand(command).commands]) {
			const ignoredPath = this.findIgnoredArgument(part)
			if (ignoredPath) {
				return ignoredPath
			}
		}
		return undefined
	}

	private findIgnoredArgument(command: string): string | undefined {
		// Split command into parts and get the base command
		const parts = command.trim().split(/\s+/)
		const baseCommand = parts[0].toLowerCase()

		// Commands that read file contents
		const fileReadingCommands = [
			// Unix commands
			"cat",
			"less",
			"more",
			"head",
			"tail",
			"grep",
			"awk",
			"sed",
			// PowerShell commands and aliases
			"get-content",
			"gc",
			"type",
			"select-string",
			"sls",
		]

		if (fileReadingCommands.includes(baseCommand)) {
			// Check each argument that could be a file path
			for (let i = 1; i < parts.length; i++) {
				const arg = parts[i].replace(/^(["'])(.*)\1$/, "$2")
				// Skip command options. A leading slash is an option only on Windows.
				if (arg.startsWith("-") || (process.platform === "win32" && arg.startsWith("/"))) {
					continue
				}
				// Ignore PowerShell parameter names
				if (arg.includes(":")) {
					continue
				}
				// Validate file access
				if (!this.validateAccess(arg)) {
					return arg
				}
			}
		}

		return undefined
	}

	/**
	 * Filter an array of paths, removing those that should be ignored
	 * @param paths - Array of paths to filter (relative to cwd)
	 * @returns Array of allowed paths
	 */
	filterPaths(paths: string[]): string[] {
		try {
			return paths
				.map((p) => ({
					path: p,
					allowed: this.validateAccess(p),
				}))
				.filter((x) => x.allowed)
				.map((x) => x.path)
		} catch (error) {
			console.error("Error filtering paths:", error)
			return [] // Fail closed for security
		}
	}

	/**
	 * Clean up resources when the controller is no longer needed
	 */
	dispose(): void {
		this.disposables.forEach((d) => d.dispose())
		this.disposables = []
	}

	/**
	 * Get formatted instructions about the .rooignore file for the LLM
	 * @returns Formatted instructions or undefined if .rooignore doesn't exist
	 */
	getInstructions(): string | undefined {
		if (!this.rooIgnoreContent) {
			return undefined
		}

		return `# .rooignore\n\n(The following is provided by a root-level .rooignore file where the user has specified files and directories that should not be accessed. When using list_files, you'll notice a ${LOCK_TEXT_SYMBOL} next to files that are blocked. Attempting to access the file's contents e.g. through read_file will result in an error.)\n\n${this.rooIgnoreContent}\n.rooignore`
	}
}
