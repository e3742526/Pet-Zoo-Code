import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, beforeEach, expect, it, vi } from "vitest"

import { compactSearch } from "../compactSearch"
import { searchMatchingLines } from "../../ripgrep"
import { TEST_WASM_DIR } from "../../tree-sitter/__tests__/wasm"
import type { VectorStoreSearchResult } from "../interfaces"

const editor = vi.hoisted(() => ({
	textDocuments: [] as { isDirty: boolean; uri: { scheme: string; fsPath: string } }[],
}))
const diagnostics = vi.hoisted(() =>
	vi.fn(() => [] as { severity: number; range: { start: { line: number } }; message: string }[]),
)
vi.mock("vscode", () => ({
	workspace: editor,
	Uri: { file: (name: string) => name },
	languages: { getDiagnostics: diagnostics },
	DiagnosticSeverity: { Error: 0 },
}))
vi.mock("../../ripgrep", () => ({ searchMatchingLines: vi.fn() }))
vi.mock("../../tree-sitter/languageParser", async (importOriginal) => {
	const original = await importOriginal<typeof import("../../tree-sitter/languageParser")>()
	return {
		loadRequiredLanguageParsers: (files: string[]) => original.loadRequiredLanguageParsers(files, TEST_WASM_DIR),
	}
})

let cwd: string
const code = ["function refreshSession() {", "  return 1", "}", "refreshSession()"]
const filePath = "src/session.ts"
const line = (n: number) => ({
	filePath,
	startLine: n,
	endLine: n,
	codeChunk: code[n - 1],
	matchedText: [n === 2 ? "return" : "refreshSession"],
})
const indexed = (file: string, codeChunk = code.slice(0, 3).join("\n")): VectorStoreSearchResult => ({
	id: file,
	score: 0.9,
	payload: { filePath: file, codeChunk, startLine: 1, endLine: 3 },
})
const local = vi.mocked(searchMatchingLines)
const scope = () => ({ cwd, directory: "src" })

beforeEach(async () => {
	cwd = await realpath(await mkdtemp(path.join(tmpdir(), "dory-locations-")))
	await mkdir(path.join(cwd, "src"))
	await writeFile(path.join(cwd, filePath), code.join("\r\n"))
	editor.textDocuments = []
	local.mockReset().mockResolvedValue([])
})
afterEach(async () => {
	await rm(cwd, { recursive: true, force: true })
})

it("merges local hits and a current index range using the real TypeScript grammar", async () => {
	local.mockResolvedValue([line(4), line(1), line(2)])
	const result = await compactSearch(scope(), {
		query: "refreshSession",
		allowLocal: true,
		searchIndex: async () => [indexed(filePath)],
	})
	expect(result.results).toHaveLength(2)
	expect(result.results[0]).toMatchObject({
		filePath,
		startLine: 1,
		endLine: 3,
		codeChunk: "index, text, definition",
	})
	expect(result.output).toContain('"src/session.ts":4-4 (text)')
	expect(result.output).not.toContain("return 1")
})

it("reports a matching IDE error without disclosing the diagnostic message", async () => {
	diagnostics.mockReturnValueOnce([{ severity: 0, range: { start: { line: 1 } }, message: "private diagnostic" }])
	local.mockResolvedValue([line(1), line(4)])
	const { output } = await compactSearch(scope(), { regex: "refreshSession" })
	expect(output).toContain("1-3 (text, definition, IDE error)")
	expect(output).not.toContain("private diagnostic")
	expect(output).toContain("4-4 (text)")
})

it("finds a definition without an index or online connection", async () => {
	local.mockResolvedValue([line(1)])
	const result = await compactSearch(scope(), { regex: "refreshSession", glob: "*.ts" })
	expect(local).toHaveBeenCalledWith(path.join(cwd, "src"), "refreshSession", "*.ts")
	expect(result.output).toContain("1-3 (text, definition)")
})

it("discards stale, ignored, out-of-scope, aliased, missing and unsaved results before returning any paths", async () => {
	for (const file of ["ignored", "dirty", "stale"])
		await writeFile(path.join(cwd, "src", file + ".ts"), code.join("\n"))
	await writeFile(path.join(cwd, "outside.ts"), code.join("\n"))
	await symlink(path.join(cwd, "outside.ts"), path.join(cwd, "src/link.ts"))
	editor.textDocuments = [{ isDirty: true, uri: { scheme: "file", fsPath: path.join(cwd, "src/dirty.ts") } }]
	const searchIndex = async () => [
		...["ignored", "dirty", "missing", "link", "../outside"].map((file) => indexed("src/" + file + ".ts")),
		indexed("src/stale.ts", "previous code"),
		indexed(filePath),
	]
	const result = await compactSearch(
		{ ...scope(), ignore: { validateAccess: (file) => !file.includes("ignored.ts") } },
		{ query: "refresh", allowLocal: false, searchIndex },
	)
	expect(local).not.toHaveBeenCalled()
	expect(result.results.map((r) => r.filePath)).toEqual([filePath])
	expect(result.output).not.toMatch(/dirty\.ts|ignored\.ts|stale\.ts|missing\.ts|link\.ts|outside\.ts|previous code/)
})

it("states the limits when no current locations survive and local search is disabled", async () => {
	editor.textDocuments = [{ isDirty: true, uri: { scheme: "file", fsPath: path.join(cwd, filePath) } }]
	const result = await compactSearch(scope(), {
		query: "refreshSession",
		allowLocal: false,
		searchIndex: async () => [indexed(filePath)],
	})
	expect(result.results).toHaveLength(0)
	expect(result.output).toContain("Local search was not used")
	expect(result.output).toContain("Unsaved")
	expect(result.output).toContain("does not prove absence")
	expect(result.output).not.toContain(filePath)
})

it("states that a result limit can omit other locations", async () => {
	const lines = Array.from({ length: 16 }, (_, index) => "line " + index)
	await writeFile(path.join(cwd, "src/data.txt"), lines.join("\n"))
	local.mockResolvedValue(
		lines.map((codeChunk, index) => ({
			filePath: "src/data.txt",
			startLine: index + 1,
			endLine: index + 1,
			codeChunk,
			matchedText: ["line"],
		})),
	)
	const result = await compactSearch(scope(), { regex: "line" })
	expect(result.results).toHaveLength(10)
	expect(result.results.some((entry) => entry.startLine === 16)).toBe(false)
	expect(result.output).toContain("bounded")
	expect(result.output).toContain("does not prove absence")
})

it("reports why local search cannot run when a query has no usable terms", async () => {
	const result = await compactSearch(scope(), {
		query: "a b",
		allowLocal: true,
		searchIndex: async () => [indexed(filePath)],
	})
	expect(local).not.toHaveBeenCalled()
	expect(result.results).toHaveLength(1)
	expect(result.output).toContain("query has no usable terms")
})

it.each(["..", "linked"])("refuses an outside search root %s before either backend", async (directory) => {
	await symlink(tmpdir(), path.join(cwd, "linked"))
	const searchIndex = vi.fn(async () => [])
	await expect(
		compactSearch({ cwd, directory }, { query: "refresh", allowLocal: true, searchIndex }),
	).rejects.toThrow()
	expect(local).not.toHaveBeenCalled()
	expect(searchIndex).not.toHaveBeenCalled()
})

it("keeps the search usable on index failure and caps the list", async () => {
	const lines = Array.from({ length: 16 }, (_, index) => "line " + index)
	await writeFile(path.join(cwd, "src/data.txt"), lines.join("\n"))
	local.mockResolvedValue(
		lines.map((codeChunk, index) => ({
			filePath: "src/data.txt",
			startLine: index + 1,
			endLine: index + 1,
			codeChunk,
			matchedText: ["line"],
		})),
	)
	const result = await compactSearch(scope(), {
		query: "line",
		allowLocal: true,
		searchIndex: async () => {
			throw new Error("offline")
		},
	})
	expect(result.output).toContain("Index search unavailable")
	expect(result.output.length).toBeLessThanOrEqual(3200)
	expect(result.results).toHaveLength(10)
})
