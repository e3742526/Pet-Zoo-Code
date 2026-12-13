import { mkdtemp, readFile, writeFile, utimes, rm, truncate, readdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { OutputInterceptor } from "../OutputInterceptor"

it("keeps a live output file through cleanup and removes it after the writer finishes", async () => {
	const storageDir = await mkdtemp(path.join(tmpdir(), "dory-active-"))
	const output = new OutputInterceptor({
		executionId: "4",
		taskId: "task",
		command: "test",
		storageDir,
		previewSize: "small",
	})
	try {
		const body = "x".repeat(6000)
		output.write(body)
		await vi.waitFor(async () => expect(await readFile(output.getArtifactPath(), "utf8")).toBe(body))
		await OutputInterceptor.cleanupByIds(storageDir, new Set())
		output.write("tail")
		const result = await output.finalize()
		expect(result.artifactPath).toBe(output.getArtifactPath())
		expect(await readFile(output.getArtifactPath(), "utf8")).toBe(body + "tail")
		await OutputInterceptor.cleanupByIds(storageDir, new Set())
		expect(await readdir(storageDir)).toEqual([])
	} finally {
		await output.finalize()
		await rm(storageDir, { recursive: true, force: true })
	}
})

it("retains a preview if the output directory cannot be created", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "dory-unavailable-"))
	try {
		await writeFile(path.join(root, "file"), "keep")
		const storageDir = path.join(root, "file", "output")
		const output = new OutputInterceptor({
			executionId: "5",
			taskId: "task",
			command: "test",
			storageDir,
			previewSize: "small",
		})
		output.write("head" + "x".repeat(6000))
		output.write("tail")
		const result = await output.finalize()
		expect(result).toMatchObject({ artifactPath: null, truncated: true, totalBytes: 6008 })
		expect(result.preview).toMatch(/^head[\s\S]*tail$/)
		expect(await readFile(path.join(root, "file"), "utf8")).toBe("keep")
	} finally {
		await rm(root, { recursive: true, force: true })
	}
})

it("keeps recent task output within the disk budget and removes orphaned IDs on rewind", async () => {
	const storageDir = await mkdtemp(path.join(tmpdir(), "dory-output-"))
	try {
		const file = (id: string) => path.join(storageDir, "cmd-" + id + ".txt")
		await writeFile(file("1"), "old")
		await utimes(file("1"), 1, 1)
		await writeFile(file("2"), "")
		await truncate(file("2"), 64 * 1024 * 1024)
		const earlier = new Date(Date.now() - 60_000)
		await utimes(file("2"), earlier, earlier)
		await writeFile(path.join(storageDir, "other.txt"), "unrelated")
		const output = new OutputInterceptor({
			executionId: "3",
			taskId: "task",
			command: "test",
			storageDir,
			previewSize: "small",
		})
		const body = "x".repeat(12_000) + "final line"
		output.write(body)
		expect((await output.finalize()).artifactPath).toBe(file("3"))
		await OutputInterceptor.prune(storageDir)
		expect(await readFile(file("3"), "utf8")).toBe(body)
		expect((await readdir(storageDir)).sort()).toEqual(["cmd-3.txt", "other.txt"])
		await OutputInterceptor.cleanupByIds(storageDir, new Set())
		expect(await readdir(storageDir)).toEqual(["other.txt"])
	} finally {
		await rm(storageDir, { recursive: true, force: true })
	}
})
