import { execFileSync } from "node:child_process"
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, expect, it } from "vitest"

import { captureHandoffState } from "../handoffState"
import { workspaceIdentity } from "../process"
import { commandObservationSchema, formatCommandHistory, observeCommand } from "../../commandObservation"

const directories: string[] = []
afterEach(async () => {
	for (const dir of directories.splice(0)) await rm(dir, { recursive: true, force: true })
})

it("checks untracked bytes across the checkout from a subfolder without reading symlink targets", async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "dory-state-"))
	directories.push(dir)
	const repo = path.join(dir, "repo")
	execFileSync("git", ["init", "-q", repo])
	await mkdir(path.join(repo, "src"))
	const file = path.join(repo, "space and\nnewline")
	const outside = path.join(dir, "outside")
	await symlink(outside, path.join(repo, "link"))
	await writeFile(outside, "a")
	await writeFile(file, Buffer.from([0xff, 0]))
	const workspace = await workspaceIdentity(path.join(repo, "src"))
	const initial = await captureHandoffState(workspace)
	await writeFile(outside, "b")
	expect(await captureHandoffState(workspace)).toEqual(initial)
	await writeFile(file, Buffer.from([0xfe, 0]))
	const changed = await captureHandoffState(workspace)
	expect(changed.changes).toEqual(initial.changes)
	expect(changed.reviewedState).not.toEqual(initial.reviewedState)
	execFileSync("git", ["-C", repo, "add", "."])
	const staged = await captureHandoffState(workspace)
	await writeFile(file, Buffer.from([0xfd, 0]))
	const modified = await captureHandoffState(workspace)
	expect(modified.reviewedState).not.toEqual(staged.reviewedState)
	await writeFile(file, Buffer.from([0xfc, 0]))
	expect((await captureHandoffState(workspace)).reviewedState).not.toEqual(modified.reviewedState)
})

it("rejects incomplete checkout evidence", async () => {
	const workspace = await workspaceIdentity(tmpdir())
	await expect(
		captureHandoffState({
			...workspace,
			git: async () => {
				throw new Error("unavailable")
			},
		}),
	).rejects.toThrow()
})

it("keeps only short, known command labels and task-local artifact names", () => {
	const record = { ...observeCommand("/bin/zsh -lc 'pnpm test --token supersecret'", 1), artifact: "cmd-190.txt" }
	expect(commandObservationSchema.parse(record)).toEqual({
		schemaVersion: 1,
		command: "pnpm test",
		outcome: 1,
		artifact: "cmd-190.txt",
	})
	expect(formatCommandHistory([record])).not.toContain("cmd-190")
	expect(formatCommandHistory([record], true)).toContain("cmd-190.txt")
	expect(commandObservationSchema.safeParse({ ...record, command: "pnpm test --token secret" }).success).toBe(false)
	expect(observeCommand("pnpm --dir src exec vitest run file.spec.ts", 1).command).toEqual("vitest")
	expect(observeCommand("pnpm test || true", 0).command).toEqual("shell")
	expect(formatCommandHistory([{ ...record, artifact: "../../secret" }], true)).not.toContain("secret")
	expect(observeCommand("echo secret", "unknown")).toEqual({
		schemaVersion: 1,
		command: "shell",
		outcome: "unknown",
	})
	expect(
		formatCommandHistory([record, ...Array.from({ length: 8 }, () => observeCommand("echo", "unknown"))]),
	).not.toContain("pnpm")
})
