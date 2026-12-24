// npx vitest run utils/__tests__/safeWriteJson.permissions.spec.ts

import * as fs from "fs/promises"
import * as os from "os"
import * as path from "path"

import { writePrivateTempFile } from "../privateTempFile"
import { safeWriteJson } from "../safeWriteJson"

const permissions = async (filePath: string) => (await fs.stat(filePath)).mode & 0o777

describe.skipIf(process.platform === "win32")("file permissions and links", () => {
	let directory: string
	let filePath: string

	beforeEach(async () => {
		directory = await fs.mkdtemp(path.join(os.tmpdir(), "json-permissions-"))
		filePath = path.join(directory, "settings.json")
	})

	afterEach(async () => {
		await fs.rm(directory, { recursive: true, force: true })
	})

	it.each([0o600, 0o640, 0o664, 0o400])("keeps the permissions %o of an existing file", async (mode) => {
		await fs.writeFile(filePath, "{}")
		await fs.chmod(filePath, mode)

		await safeWriteJson(filePath, { value: 1 })

		expect(await permissions(filePath)).toBe(mode)
		expect(JSON.parse(await fs.readFile(filePath, "utf8"))).toEqual({ value: 1 })
	})

	it("uses the default permissions for a new file", async () => {
		const reference = path.join(directory, "reference.json")
		await fs.writeFile(reference, "{}")

		await safeWriteJson(filePath, { value: 1 })

		expect(await permissions(filePath)).toBe(await permissions(reference))
	})

	it("applies newFileMode to a new file only", async () => {
		const existing = path.join(directory, "existing.json")
		await fs.writeFile(existing, "{}")
		await fs.chmod(existing, 0o644)

		await safeWriteJson(filePath, {}, { newFileMode: 0o600 })
		await safeWriteJson(existing, {}, { newFileMode: 0o600 })

		expect(await permissions(filePath)).toBe(0o600)
		expect(await permissions(existing)).toBe(0o644)
	})

	it("writes through a link to its target", async () => {
		const target = path.join(directory, "dotfiles", "settings.json")
		await fs.mkdir(path.dirname(target))
		await fs.writeFile(target, '{"old":true}')
		await fs.symlink(target, filePath)

		await safeWriteJson(filePath, { value: 1 }, { merge: (existing, incoming) => ({ existing, incoming }) })

		expect((await fs.lstat(filePath)).isSymbolicLink()).toBe(true)
		expect(JSON.parse(await fs.readFile(target, "utf8"))).toEqual({
			existing: { old: true },
			incoming: { value: 1 },
		})
		expect(await fs.readdir(path.dirname(target))).toEqual(["settings.json"])
	})

	it("replaces a link that has no target", async () => {
		await fs.symlink(path.join(directory, "missing.json"), filePath)

		await safeWriteJson(filePath, { value: 1 })

		expect(JSON.parse(await fs.readFile(filePath, "utf8"))).toEqual({ value: 1 })
	})

	it("writes a private temporary file into a new private folder", async () => {
		const files = [await writePrivateTempFile("notes.md", "one"), await writePrivateTempFile("notes.md", "two")]
		try {
			expect(files[0]).not.toBe(files[1])
			expect(await fs.readFile(files[0], "utf8")).toBe("one")
			expect(await permissions(files[0])).toBe(0o600)
			expect(await permissions(path.dirname(files[0]))).toBe(0o700)
		} finally {
			await Promise.all(files.map((file) => fs.rm(path.dirname(file), { recursive: true, force: true })))
		}
	})
})
