import { createHash } from "node:crypto"
import { constants } from "node:fs"
import { lstat, open, readlink, realpath } from "node:fs/promises"
import path from "node:path"

import { fingerprint, type workspaceIdentity } from "./process"

type Workspace = Awaited<ReturnType<typeof workspaceIdentity>>

// Never equate two incomplete snapshots. Bound local I/O and fail the review if a file
// disappears, is a special file, or cannot be inspected within the review budget.
async function untrackedDigest(workspace: Workspace) {
	const names = await workspace.git(["-C", workspace.root, "ls-files", "--others", "--exclude-standard", "-z"])
	const files = names.split("\0").filter(Boolean)
	if (files.length > 2048) throw new Error("Too many untracked files. Review the checkout before continuing.")
	let remaining = 64 * 1024 * 1024
	const digest = createHash("sha256")
	for (const name of files) {
		const file = path.resolve(workspace.root, name)
		const parent = path.dirname(file)
		if (
			name.includes("\uFFFD") ||
			path.relative(workspace.root, file) !== name ||
			(await realpath(parent)) !== parent
		)
			throw new Error("An untracked path changed or is unsupported. Review the checkout before continuing.")
		const info = await lstat(file)
		digest.update(JSON.stringify([name, info.mode]))
		if (info.isSymbolicLink()) {
			digest.update(
				createHash("sha256")
					.update(await readlink(file, { encoding: "buffer" }))
					.digest(),
			)
			continue
		}
		if (!info.isFile()) throw new Error("Cannot verify an untracked file. Review the checkout before continuing.")
		remaining -= info.size
		if (remaining < 0) throw new Error("Untracked files exceed 64 MiB. Review the checkout before continuing.")
		const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
		try {
			const hash = createHash("sha256")
			let bytes = 0
			if (info.size) {
				for await (const chunk of handle.createReadStream({ end: info.size - 1, autoClose: false })) {
					hash.update(chunk)
					bytes += chunk.length
				}
			}
			const after = await handle.stat()
			if (
				bytes !== info.size ||
				after.size !== info.size ||
				after.ctimeMs !== info.ctimeMs ||
				after.ino !== info.ino
			)
				throw new Error("An untracked file changed during review. Prepare the handoff again.")
			digest.update(hash.digest())
		} finally {
			await handle.close()
		}
	}
	return digest.digest("hex")
}

export async function captureHandoffState(workspace: Workspace) {
	const diff = ["diff", "--no-ext-diff", "--no-textconv", "--full-index"]
	try {
		const base = await workspace.git(["rev-parse", "--verify", "--quiet", "HEAD"]).catch((error: unknown) => {
			// An unborn branch has no commit. Other failures must not disable revision checks.
			if (error instanceof Error && "code" in error && error.code === 1) return undefined
			throw error
		})
		const [changes, tracked, staged, untracked] = await Promise.all([
			workspace.git(["status", "--porcelain=v1", "--untracked-files=all"]),
			workspace.git([...diff, ...(base ? [base] : [])]),
			workspace.git([...diff, "--cached", "--raw", "--no-abbrev", "-z"]),
			untrackedDigest(workspace),
		])
		return {
			base: base ?? "No commit yet",
			changes,
			reviewedState: fingerprint(base ?? "", changes, tracked, staged, untracked),
		}
	} catch (error) {
		if (error instanceof Error && !("code" in error)) throw error
		throw new Error("Dory could not verify the Git checkout. Check the files and prepare the handoff again.")
	}
}
