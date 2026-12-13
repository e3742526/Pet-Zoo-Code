import path from "node:path"
import { lstat, readFile, realpath } from "node:fs/promises"
import * as vscode from "vscode"
import { Package } from "../../shared/package"
import type { FileContextTracker } from "../context-tracking/FileContextTracker"
import type { RooIgnoreController } from "../ignore/RooIgnoreController"

export type AgentRuleScope = {
	files: string[]
	allows: (file: string) => boolean
}

type RuleTask = {
	taskId: string
	fileContextTracker: Pick<FileContextTracker, "getTaskMetadata">
	rooIgnoreController?: Pick<RooIgnoreController, "validateAccess">
}

/** VS Code owns both rule preferences. Preview and runtime must use the same task snapshot. */
export async function agentRuleSettings(task?: RuleTask) {
	const config = vscode.workspace.getConfiguration(Package.name)
	const useAgentRules = config.get<boolean>("useAgentRules") ?? true
	if (!useAgentRules || config.get<boolean>("scopeAgentRulesToTask") !== true) return { useAgentRules }

	// An empty scope still selects root rules. Do not fall back to recursive discovery.
	const scope: AgentRuleScope = {
		files: [],
		allows: (file) => vscode.workspace.isTrusted && (task?.rooIgnoreController?.validateAccess(file) ?? true),
	}
	if (task && vscode.workspace.isTrusted) {
		const metadata = await task.fileContextTracker.getTaskMetadata(task.taskId)
		if (Array.isArray(metadata?.files_in_context)) {
			scope.files = metadata.files_in_context
				.filter(
					(entry) =>
						entry?.record_state === "active" &&
						typeof entry.path === "string" &&
						["read_tool", "file_mentioned", "roo_edited"].includes(entry.record_source),
				)
				.slice(-12)
				.map((entry) => entry.path)
		}
	}
	return { useAgentRules, agentRuleScope: scope }
}

/** Select ancestors directly. Subdirectories with AGENTS.md need no .roo folder in task scope. */
export function taskRuleDirectories(cwd: string, scope: AgentRuleScope) {
	const directories = new Set([cwd])
	for (const file of scope.files) {
		const absolute = path.resolve(cwd, file)
		const relative = path.relative(cwd, absolute)
		if (
			!relative ||
			relative === ".." ||
			relative.startsWith(".." + path.sep) ||
			path.isAbsolute(relative) ||
			!scope.allows(absolute)
		)
			continue
		let parent = cwd
		for (const part of relative.split(path.sep).slice(0, -1)) {
			parent = path.join(parent, part)
			if (!scope.allows(parent)) break
			directories.add(parent)
		}
	}
	return [...directories].sort()
}

// In task scope a source path can be model-selected. Never promote a linked file
// or a linked ancestor to a new instruction source.
export async function isScopedRuleFile(file: string, cwd: string, scope: AgentRuleScope) {
	if (!scope.allows(file)) return false
	const expected = path.resolve(await realpath(cwd), path.relative(cwd, file))
	return (await lstat(file)).isFile() && (await realpath(file)) === expected
}

/** Report only an exact local script mismatch. A missing script can be an intended change. */
async function scriptObservations(content: string, directory: string, cwd: string, scope: AgentRuleScope) {
	const commands = new Set<string>()
	for (const match of content.matchAll(/`(?:npm|pnpm|yarn|bun) run ([\w:.-]{1,80})`/g)) {
		commands.add(match[1])
		if (commands.size === 8) break
	}
	if (!commands.size) return ""
	const manifest = path.join(directory, "package.json")
	try {
		if (!(await isScopedRuleFile(manifest, cwd, scope))) return ""
		const json: unknown = JSON.parse(await readFile(manifest, "utf8"))
		if (!json || typeof json !== "object" || Array.isArray(json)) return ""
		const scripts = "scripts" in json ? json.scripts : {}
		if (!scripts || typeof scripts !== "object" || Array.isArray(scripts)) return ""
		const missing = [...commands].filter((name) => !Object.hasOwn(scripts, name))
		if (!missing.length) return ""
		return (
			"\n\nDory observation. The following scripts are absent from the local package.json (" +
			missing.join(", ") +
			"). Check the intended directory. Keep explicit requirements in force."
		)
	} catch {
		return ""
	}
}

/** Only check explicit file references in the rule's directory. Do not follow links or run commands. */
export async function ruleObservations(content: string, directory: string, cwd: string, scope: AgentRuleScope) {
	const scripts = await scriptObservations(content, directory, cwd, scope)
	const names = new Set<string>()
	for (const match of content.matchAll(/`(\.\/[\w.-]{1,100}\.[\w-]{1,16})`/g)) {
		names.add(match[1])
		if (names.size === 8) break
	}
	const missing: string[] = []
	for (const name of names) {
		const file = path.join(directory, name)
		if (!scope.allows(file)) continue
		try {
			await lstat(file)
		} catch (error) {
			if (error instanceof Error && "code" in error && error.code === "ENOENT") missing.push(name)
		}
	}
	if (!missing.length) return scripts
	return (
		scripts +
		"\n\nDory observation. These paths are absent from the rule directory (" +
		missing.join(", ") +
		"). Check whether the task requires new files."
	)
}
