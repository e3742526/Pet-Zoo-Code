import * as vscode from "vscode"

import { Package } from "../../shared/package"

const cleanCommands = (value: unknown): string[] =>
	Array.isArray(value)
		? value.filter((command): command is string => typeof command === "string" && command.trim().length > 0)
		: []

/**
 * The allowed commands from the user's own VS Code settings.
 *
 * Workspace values are ignored: a repository can supply them in `.vscode/settings.json`,
 * and the result of this function is stored for all workspaces.
 */
export function getUserAllowedCommands(): string[] {
	const setting = vscode.workspace.getConfiguration(Package.name).inspect?.<unknown>("allowedCommands")
	return cleanCommands(setting?.globalValue ?? setting?.defaultValue)
}

/**
 * The denied commands from all VS Code settings scopes.
 *
 * The scopes are added together. With `get()`, an empty workspace list hides the user's list.
 */
export function getConfiguredDeniedCommands(): string[] {
	const setting = vscode.workspace.getConfiguration(Package.name).inspect?.<unknown>("deniedCommands")
	return [
		...new Set(
			[
				setting?.globalValue ?? setting?.defaultValue,
				setting?.workspaceValue,
				setting?.workspaceFolderValue,
			].flatMap(cleanCommands),
		),
	]
}

/** Join a stored list and a configured list. Remove blank and duplicate entries. */
export function mergeCommands(stored: unknown, configured: string[]): string[] {
	return [...new Set([...cleanCommands(stored), ...configured])]
}
