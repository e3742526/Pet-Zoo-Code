import { applyChunksToContent, ApplyPatchError, processAllHunks } from "../apply"
import { parsePatch, type UpdateFileChunk } from "../parser"

describe("apply-patch apply", () => {
	describe("applyChunksToContent", () => {
		it("should apply simple replacement", () => {
			const original = "foo\nbar\n"
			const chunks: UpdateFileChunk[] = [
				{
					changeContext: null,
					oldLines: ["foo", "bar"],
					newLines: ["foo", "baz"],
					isEndOfFile: false,
				},
			]
			const result = applyChunksToContent(original, "test.txt", chunks)
			expect(result).toBe("foo\nbaz\n")
		})

		it("should apply insertion", () => {
			const original = "foo\nbar\n"
			const chunks: UpdateFileChunk[] = [
				{
					changeContext: null,
					oldLines: ["foo"],
					newLines: ["foo", "inserted"],
					isEndOfFile: false,
				},
			]
			const result = applyChunksToContent(original, "test.txt", chunks)
			expect(result).toBe("foo\ninserted\nbar\n")
		})

		it("should apply deletion", () => {
			const original = "foo\nbar\nbaz\n"
			const chunks: UpdateFileChunk[] = [
				{
					changeContext: null,
					oldLines: ["foo", "bar"],
					newLines: ["foo"],
					isEndOfFile: false,
				},
			]
			const result = applyChunksToContent(original, "test.txt", chunks)
			expect(result).toBe("foo\nbaz\n")
		})

		it("should apply multiple chunks", () => {
			const original = "foo\nbar\nbaz\nqux\n"
			const chunks: UpdateFileChunk[] = [
				{
					changeContext: null,
					oldLines: ["foo", "bar"],
					newLines: ["foo", "BAR"],
					isEndOfFile: false,
				},
				{
					changeContext: null,
					oldLines: ["baz", "qux"],
					newLines: ["baz", "QUX"],
					isEndOfFile: false,
				},
			]
			const result = applyChunksToContent(original, "test.txt", chunks)
			expect(result).toBe("foo\nBAR\nbaz\nQUX\n")
		})

		it("should use context to find location", () => {
			const original = "class Foo:\n    def bar(self):\n        pass\n"
			const chunks: UpdateFileChunk[] = [
				{
					changeContext: "def bar(self):",
					oldLines: ["        pass"],
					newLines: ["        return 123"],
					isEndOfFile: false,
				},
			]
			const result = applyChunksToContent(original, "test.py", chunks)
			expect(result).toBe("class Foo:\n    def bar(self):\n        return 123\n")
		})

		it("should throw when context not found", () => {
			const original = "foo\nbar\n"
			const chunks: UpdateFileChunk[] = [
				{
					changeContext: "nonexistent",
					oldLines: ["foo"],
					newLines: ["baz"],
					isEndOfFile: false,
				},
			]
			expect(() => applyChunksToContent(original, "test.txt", chunks)).toThrow(ApplyPatchError)
			expect(() => applyChunksToContent(original, "test.txt", chunks)).toThrow("Failed to find context")
		})

		it("should throw when old lines not found", () => {
			const original = "foo\nbar\n"
			const chunks: UpdateFileChunk[] = [
				{
					changeContext: null,
					oldLines: ["nonexistent"],
					newLines: ["baz"],
					isEndOfFile: false,
				},
			]
			expect(() => applyChunksToContent(original, "test.txt", chunks)).toThrow(ApplyPatchError)
			expect(() => applyChunksToContent(original, "test.txt", chunks)).toThrow("Failed to find expected lines")
		})

		it("should handle pure addition (empty oldLines)", () => {
			const original = "foo\nbar\n"
			const chunks: UpdateFileChunk[] = [
				{
					changeContext: null,
					oldLines: [],
					newLines: ["added"],
					isEndOfFile: false,
				},
			]
			const result = applyChunksToContent(original, "test.txt", chunks)
			// Pure addition goes at the end
			expect(result).toBe("foo\nbar\nadded\n")
		})

		it("should handle isEndOfFile flag", () => {
			const original = "foo\nbar\nbaz\n"
			const chunks: UpdateFileChunk[] = [
				{
					changeContext: null,
					oldLines: ["baz"],
					newLines: ["BAZ", "qux"],
					isEndOfFile: true,
				},
			]
			const result = applyChunksToContent(original, "test.txt", chunks)
			expect(result).toBe("foo\nbar\nBAZ\nqux\n")
		})

		it("should handle interleaved changes", () => {
			const original = "a\nb\nc\nd\ne\nf\n"
			const chunks: UpdateFileChunk[] = [
				{
					changeContext: null,
					oldLines: ["a", "b"],
					newLines: ["a", "B"],
					isEndOfFile: false,
				},
				{
					changeContext: null,
					oldLines: ["d", "e"],
					newLines: ["d", "E"],
					isEndOfFile: false,
				},
			]
			const result = applyChunksToContent(original, "test.txt", chunks)
			expect(result).toBe("a\nB\nc\nd\nE\nf\n")
		})

		it("should preserve trailing newline in result", () => {
			const original = "foo\nbar"
			const chunks: UpdateFileChunk[] = [
				{
					changeContext: null,
					oldLines: ["bar"],
					newLines: ["baz"],
					isEndOfFile: false,
				},
			]
			const result = applyChunksToContent(original, "test.txt", chunks)
			// Should add trailing newline
			expect(result).toBe("foo\nbaz\n")
		})

		it("should handle trailing empty line in pattern", () => {
			const original = "foo\nbar\n"
			const chunks: UpdateFileChunk[] = [
				{
					changeContext: null,
					oldLines: ["foo", "bar", ""],
					newLines: ["foo", "baz", ""],
					isEndOfFile: false,
				},
			]
			// Should still work by stripping trailing empty
			const result = applyChunksToContent(original, "test.txt", chunks)
			expect(result).toBe("foo\nbaz\n")
		})
	})
	describe("processAllHunks", () => {
		// Each case reads from this disk snapshot. Later sections of a patch must see the
		// result of earlier sections, because the tool applies them in order.
		const disk: Record<string, string> = { "a.txt": "one\ntwo\n", "keep.txt": "keep\n" }
		const readFile = async (filePath: string) => {
			if (!Object.hasOwn(disk, filePath)) throw new Error(`ENOENT: ${filePath}`)
			return disk[filePath]
		}
		const process = (patch: string) => processAllHunks(parsePatch(patch).hunks, readFile)

		it("applies a second section for the same file to the result of the first", async () => {
			const changes = await process(
				[
					"*** Begin Patch",
					"*** Update File: a.txt",
					"@@",
					"-one",
					"+ONE",
					"*** Update File: a.txt",
					"@@",
					"-two",
					"+TWO",
					"*** End Patch",
				].join("\n"),
			)
			expect(changes.map((change) => change.newContent)).toEqual(["ONE\ntwo\n", "ONE\nTWO\n"])
			expect(changes[1].originalContent).toBe("ONE\ntwo\n")
		})

		it("updates a file that an earlier section added or moved into place", async () => {
			const added = await process(
				[
					"*** Begin Patch",
					"*** Add File: new.txt",
					"+first",
					"*** Update File: new.txt",
					"@@",
					"-first",
					"+second",
					"*** End Patch",
				].join("\n"),
			)
			expect(added[1]).toMatchObject({ originalContent: "first\n", newContent: "second\n" })

			const moved = await process(
				[
					"*** Begin Patch",
					"*** Update File: a.txt",
					"*** Move to: b.txt",
					"@@",
					"-one",
					"+ONE",
					"*** Update File: b.txt",
					"@@",
					"-two",
					"+TWO",
					"*** End Patch",
				].join("\n"),
			)
			expect(moved[1]).toMatchObject({ path: "b.txt", newContent: "ONE\nTWO\n" })
		})

		it("refuses to update a file that an earlier section deleted or moved away", async () => {
			await expect(
				process(
					[
						"*** Begin Patch",
						"*** Delete File: a.txt",
						"*** Update File: a.txt",
						"@@",
						"-one",
						"+ONE",
						"*** End Patch",
					].join("\n"),
				),
			).rejects.toThrow(ApplyPatchError)
			await expect(
				process(
					[
						"*** Begin Patch",
						"*** Update File: a.txt",
						"*** Move to: b.txt",
						"@@",
						"-one",
						"+ONE",
						"*** Update File: a.txt",
						"@@",
						"-two",
						"+TWO",
						"*** End Patch",
					].join("\n"),
				),
			).rejects.toThrow(ApplyPatchError)
		})

		it("still reads independent files from disk", async () => {
			const changes = await process(
				[
					"*** Begin Patch",
					"*** Update File: a.txt",
					"@@",
					"-one",
					"+ONE",
					"*** Update File: keep.txt",
					"@@",
					"-keep",
					"+kept",
					"*** End Patch",
				].join("\n"),
			)
			expect(changes.map((change) => change.originalContent)).toEqual(["one\ntwo\n", "keep\n"])
		})
	})
})
