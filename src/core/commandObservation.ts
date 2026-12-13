import { z } from "zod"

// Only carry the check family across sessions. Arbitrary shell arguments, environment values,
// and tool output can contain credentials or instructions, even after pattern-based redaction.
const checkName =
	/^(?:(?:pnpm|npm|yarn|bun)(?: run)? (?:test|lint|build|check-types|typecheck|vitest)|(?:cargo|go|swift|flutter) test|(?:python3? -m )?pytest|vitest|tsc|eslint)(?=\s|$)/

const artifactName = /^cmd-\d{1,32}\.txt$/

export const commandObservationSchema = z.object({
	schemaVersion: z.literal(1),
	command: z
		.string()
		.max(40)
		.refine((name) => name === "shell" || checkName.exec(name)?.[0] === name),
	outcome: z.union([z.number().int(), z.enum(["unknown", "declined", "tool error", "timeout", "signal"])]),
	artifact: z.string().regex(artifactName).optional(),
})

export type CommandObservation = z.infer<typeof commandObservationSchema>

export function observeCommand(
	command: string | undefined,
	outcome: CommandObservation["outcome"],
): CommandObservation {
	// Codex commonly reports a command inside a login-shell wrapper.
	const inner = command?.trim().replace(/^(?:\/bin\/)?(?:ba|z)?sh -l?c ['"](.+)['"]$/, "$1") ?? ""
	// The exit of a pipeline or command list does not describe the first check.
	const simple = /[;&|\n\r\x60$]/.test(inner) ? "" : inner
	const normalized = simple
		.replace(/^(pnpm|npm|yarn|bun) (?:--dir|-C) \S+ /, "$1 ")
		.replace(/^(?:pnpm|npm|yarn|bun) exec /, "")
	return {
		schemaVersion: 1,
		command: checkName.exec(normalized)?.[0] ?? "shell",
		outcome,
	}
}

export const COMMAND_HISTORY_LIMIT = 8

export function formatCommandHistory(records: readonly CommandObservation[], includeArtifacts = false): string {
	const lines = records.slice(-COMMAND_HISTORY_LIMIT).map(({ command, outcome, artifact }) => {
		const result = typeof outcome === "number" ? "exit " + outcome : outcome
		const reference =
			includeArtifacts && artifact && artifactName.test(artifact) ? " read_command_output " + artifact : ""
		return `- ${command} (${result})${reference}`
	})
	if (!lines.length) return ""
	return ["Recent commands (historical, arguments omitted). Recheck the current files.", ...lines].join("\n")
}
