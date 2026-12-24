import * as fs from "fs/promises"
import * as os from "os"
import * as path from "path"

/**
 * Writes a file that only the current user can read, in a new temporary folder. On Linux all
 * users share the temporary folder, so conversation content must not go directly into it.
 * @returns the path of the new file
 */
export async function writePrivateTempFile(name: string, content: string | Uint8Array): Promise<string> {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), "dory-"))
	const filePath = path.join(directory, name)
	await fs.writeFile(filePath, content, { encoding: "utf8", mode: 0o600 })
	return filePath
}
