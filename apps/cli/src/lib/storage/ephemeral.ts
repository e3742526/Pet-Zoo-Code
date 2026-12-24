import path from "path"
import os from "os"
import fs from "fs"

/** Creates a new directory that only the current user can open. */
export async function createEphemeralStorageDir(): Promise<string> {
	return fs.promises.mkdtemp(path.join(os.tmpdir(), "roo-cli-"))
}
