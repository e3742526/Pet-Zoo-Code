/**
 * CodeAction
 */

export const codeActionIds = ["explainCode", "fixCode", "improveCode", "addToContext", "newTask"] as const

export type CodeActionId = (typeof codeActionIds)[number]

export type CodeActionName = "EXPLAIN" | "FIX" | "IMPROVE" | "ADD_TO_CONTEXT" | "NEW_TASK"

/**
 * TerminalAction
 */

export const terminalActionIds = ["terminalAddToContext", "terminalFixCommand", "terminalExplainCommand"] as const

export type TerminalActionId = (typeof terminalActionIds)[number]

export type TerminalActionName = "ADD_TO_CONTEXT" | "FIX" | "EXPLAIN"

export type TerminalActionPromptType = `TERMINAL_${TerminalActionName}`

/**
 * Command
 */

export const commandIds = [
	"activationCompleted",

	"plusButtonClicked",
	"historyButtonClicked",
	"marketplaceButtonClicked",
	"popoutButtonClicked",
	"settingsButtonClicked",

	"openInNewTab",

	"newTask",

	"setCustomStoragePath",
	"importSettings",
	"importZooHistory",

	"focusInput",
	"acceptInput",
	"focusPanel",
	"retryWebviewRecovery",
	"toggleAutoApprove",

	"showRipgrepDiagnostic",
	"createDiagnosticsReport",
	"generateCommitMessage",
	"setCommitMessageProvider",
] as const

export type CommandId = (typeof commandIds)[number]
