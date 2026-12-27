// Own the VS Code watchers for skill roots and symlinked containers.
// Extracted from SkillsManager.ts.

import * as path from "path"
import * as vscode from "vscode"
import { isHiddenEntry } from "./skillDiscovery"

// Direct children (new skill folders or container symlinks) and their SKILL.md files.
const SKILLS_WATCH_PATTERN = "{*,*/SKILL.md}"

export class SkillsWatchers {
	private readonly rootWatchers = new Map<string, vscode.Disposable>()
	// Keyed by container real path. VS Code watchers don't follow symlinks.
	private containerWatchers: Map<string, vscode.Disposable> = new Map()

	constructor(
		private readonly isDisposed: () => boolean,
		private readonly onChange: () => Promise<void>,
	) {}

	syncRoots(roots: ReadonlySet<string>): void {
		this.sync(this.rootWatchers, roots)
	}

	syncContainers(containers: ReadonlyMap<string, string>): void {
		this.sync(this.containerWatchers, new Set(containers.keys()))
	}

	private sync(watchers: Map<string, vscode.Disposable>, paths: ReadonlySet<string>): void {
		for (const [dir, watcher] of watchers) {
			if (this.isDisposed() || !paths.has(dir)) {
				watcher.dispose()
				watchers.delete(dir)
			}
		}
		if (this.isDisposed()) return
		for (const dir of paths) {
			if (watchers.has(dir)) continue
			const watcher = this.createSkillsWatcher(dir)
			if (watcher) watchers.set(dir, watcher)
		}
	}

	private createSkillsWatcher(dirPath: string): vscode.Disposable | undefined {
		if (process.env.NODE_ENV === "test" || !vscode.workspace.createFileSystemWatcher) {
			return undefined
		}

		const pattern = new vscode.RelativePattern(dirPath, SKILLS_WATCH_PATTERN)
		const watcher = vscode.workspace.createFileSystemWatcher(pattern)

		const onEvent = async (uri: vscode.Uri) => {
			if (this.isDisposed()) return
			// Skip hidden entries, such as the staging and trash dirs of a cross-filesystem move
			const relativePath = path.relative(dirPath, uri.fsPath)
			if (relativePath.split(path.sep).some(isHiddenEntry)) return
			await this.onChange()
		}

		watcher.onDidChange(onEvent)
		watcher.onDidCreate(onEvent)
		watcher.onDidDelete(onEvent)

		return watcher
	}

	dispose(): void {
		this.rootWatchers.forEach((watcher) => watcher.dispose())
		this.rootWatchers.clear()
		this.containerWatchers.forEach((w) => w.dispose())
		this.containerWatchers.clear()
	}
}
