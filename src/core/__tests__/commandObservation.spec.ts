import { mkdtemp, mkdir, rm, writeFile, utimes } from "fs/promises"
import os from "os"
import path from "path"

import { expect, it } from "vitest"
import { availableCommandHistory } from "../commandOutputAvailability"
import { OutputInterceptor } from "../../integrations/terminal/OutputInterceptor"

it("only advertises unexpired output files belonging to the task", async () => {
	const storage = await mkdtemp(path.join(os.tmpdir(), "command-history-"))
	try {
		const dir = path.join(storage, "tasks", "task-a", "command-output")
		await mkdir(dir, { recursive: true })
		await writeFile(path.join(dir, "cmd-1.txt"), "available")
		await writeFile(path.join(dir, "cmd-2.txt"), "expired")
		await writeFile(path.join(dir, "cmd-4.txt"), "")
		const expired = new Date(Date.now() - OutputInterceptor.retentionMs - 1000)
		await utimes(path.join(dir, "cmd-2.txt"), expired, expired)
		const entries = [1, 2, 3, 4].map((id) => ({
			schemaVersion: 1 as const,
			command: "pytest",
			outcome: 1,
			artifact: `cmd-${id}.txt`,
		}))
		const result = await availableCommandHistory(entries, storage, "task-a")
		expect(result.map((entry) => entry.artifact)).toEqual(["cmd-1.txt", undefined, undefined, undefined])
		expect((await availableCommandHistory(entries, storage, "other-task")).every((entry) => !entry.artifact)).toBe(
			true,
		)
	} finally {
		await rm(storage, { recursive: true, force: true })
	}
})
