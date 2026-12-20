import fs from "fs/promises"
import path from "path"

import { OutputInterceptor } from "../integrations/terminal/OutputInterceptor"
import { getTaskDirectoryPath } from "../utils/storage"
import { COMMAND_HISTORY_LIMIT, type CommandObservation } from "./commandObservation"

/** Drop artifact references that the task-scoped reader cannot currently serve. */
export async function availableCommandHistory(
	records: readonly CommandObservation[],
	globalStoragePath: string | undefined,
	taskId: string,
): Promise<CommandObservation[]> {
	const recent = records.slice(-COMMAND_HISTORY_LIMIT)
	if (!recent.some((record) => record.artifact)) return recent
	const taskDirectory = globalStoragePath
		? await getTaskDirectoryPath(globalStoragePath, taskId).catch(() => undefined)
		: undefined
	const directory = taskDirectory ? path.join(taskDirectory, "command-output") : undefined
	return Promise.all(
		recent.map(async (record) => {
			if (!record.artifact) return record
			const artifact = record.artifact
			const available =
				directory &&
				/^cmd-\d{1,32}\.txt$/.test(artifact) &&
				(await (async () => {
					try {
						const file = path.join(directory, artifact)
						await fs.access(file)
						const stats = await fs.stat(file)
						return (
							stats.isFile() &&
							stats.size > 0 &&
							Date.now() - stats.mtimeMs <= OutputInterceptor.retentionMs
						)
					} catch {
						return false
					}
				})())
			if (available) return record
			const { artifact: _artifact, ...withoutArtifact } = record
			return withoutArtifact
		}),
	)
}
