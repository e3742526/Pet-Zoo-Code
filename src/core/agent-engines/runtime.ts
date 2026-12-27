import type { NativeAgentAuth, NativeAgentQuestion, NativeAgentRow, NativeEngineId } from "@roo-code/types"

import type { CommandObservation } from "../commandObservation"
import { redactSecrets } from "../../utils/redactSecrets"

export type AgentRoute = {
	engine: NativeEngineId
	route: NativeAgentAuth
	profileId: string
	connection: string
	model: string
	cwd: string
	storage: string
	apiKey?: string
}

export type RuntimeIdentity = {
	accountScope: string
	version: string
	/** Earlier identities of this same runtime whose saved sessions it can resume. */
	compatibleVersions?: string[]
	images: boolean
}

export type NativeRow = NativeAgentRow & { execution?: CommandObservation }

export type NativeOutput = {
	started: () => Promise<void>
	row: (row: NativeRow, append?: boolean) => void
	/** The rows that the native session saved, oldest first. A runtime sends them before `bind`. */
	history: (rows: NativeRow[]) => void
	approval: (operation: string, detail: string) => Promise<boolean>
	question: (questions: NativeAgentQuestion[]) => Promise<Record<string, string> | undefined>
	/** Token totals. `input` includes the tokens that the provider read from or wrote to its cache. */
	usage: (input: number, output: number) => void
}

export type NativeRuntime = {
	identity: RuntimeIdentity
	run: (
		nativeId: string | undefined,
		text: string,
		images: string[],
		output: NativeOutput,
		bind: (nativeId: string) => Promise<void>,
	) => Promise<"completed" | "interrupted">
	stop: () => Promise<void>
	close: () => Promise<void>
}

/** Whether a runtime with this identity can resume a session saved under the `saved` runtime version. */
export function canResume(saved: string, identity: RuntimeIdentity): boolean {
	return saved === identity.version || (identity.compatibleVersions?.includes(saved) ?? false)
}

const MAX_APPROVAL_TEXT = 32_000

/** The text of an approval prompt. It always tells the user when a part of the operation is not visible. */
export function approvalText(detail: string): string {
	const hidden = detail.length - MAX_APPROVAL_TEXT
	const shown = redactSecrets(detail.slice(0, MAX_APPROVAL_TEXT))
	return hidden > 0
		? `[This prompt does not show the last ${hidden} characters. Deny it if you must read all of it.]\n${shown}`
		: shown
}
