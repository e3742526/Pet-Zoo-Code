import { randomUUID } from "node:crypto"
import * as fs from "fs"
import * as path from "path"

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Only an absent file represents a new store. Never log JSON parser errors with input excerpts. */
export function readStorageFile(file: string): Record<string, unknown> {
	const entry = fs.lstatSync(file, { throwIfNoEntry: false })
	if (!entry) return {}
	if (!entry.isFile()) throw new Error(`Expected a regular file at ${file}`)

	const contents = fs.readFileSync(file, "utf8")
	let parsed: unknown
	try {
		parsed = JSON.parse(contents)
	} catch {
		throw new Error(`Invalid JSON in ${file}. Repair the file before retrying.`)
	}
	if (!isRecord(parsed)) throw new Error(`Expected a JSON object in ${file}`)
	return parsed
}

/** Replace the store only after a complete private copy is ready. */
export function writeStorageFile(file: string, values: Record<string, unknown>): void {
	const dir = path.dirname(file)
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
	// Renaming in a writable directory can otherwise replace a read-only file.
	if (fs.lstatSync(file, { throwIfNoEntry: false })) fs.accessSync(file, fs.constants.W_OK)

	const tempPath = path.join(dir, `.${path.basename(file)}-${randomUUID()}.tmp`)
	const fd = fs.openSync(tempPath, "wx", 0o600)
	try {
		try {
			if (process.platform !== "win32") fs.fchmodSync(fd, 0o600)
			fs.writeFileSync(fd, JSON.stringify(values, null, 2))
		} finally {
			fs.closeSync(fd)
		}
		fs.renameSync(tempPath, file)
	} catch (error) {
		fs.rmSync(tempPath, { force: true })
		throw error
	}
}
