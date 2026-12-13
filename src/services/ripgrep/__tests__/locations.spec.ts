import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { expect, it, vi } from "vitest"
import { compactSearch } from "../../code-index/compactSearch"
import { regexSearchFiles } from ".."
import { TEST_WASM_DIR } from "../../tree-sitter/__tests__/wasm"

vi.mock("vscode", () => ({ env: { appRoot: process.env.VSCODE_APP_ROOT }, workspace: { textDocuments: [] } }))
vi.mock("../../tree-sitter/languageParser", async (importOriginal) => {
	const original = await importOriginal<typeof import("../../tree-sitter/languageParser")>()
	return {
		loadRequiredLanguageParsers: (files: string[]) => original.loadRequiredLanguageParsers(files, TEST_WASM_DIR),
	}
})

// Use the same bundled executable as the extension. Unit tests cover machines without a VS Code installation.
it.runIf(process.env.VSCODE_APP_ROOT)(
	"locates one function with the bundled ripgrep and the TypeScript parser",
	async () => {
		const cwd = await mkdtemp(path.join(tmpdir(), "dory-rg-"))
		try {
			const file = "session.ts"
			const lines = [
				"function refreshSession() {",
				...Array.from({ length: 8 }, (_, i) => "  const value" + i + " = refreshSession()"),
				"}",
			]
			await writeFile(path.join(cwd, file), lines.join("\n"))
			await writeFile(path.join(cwd, "skip.js"), lines.join("\n"))
			const full = await regexSearchFiles(cwd, cwd, "refreshSession", "*.ts")
			const { results, output } = await compactSearch({ cwd }, { regex: "refreshSession", glob: "*.ts" })
			expect(results).toHaveLength(1)
			expect(results[0]).toMatchObject({ filePath: file, startLine: 1, endLine: 10 })
			expect(full).toContain("const value7")
			expect(output).not.toContain("const value7")
			expect(output.length).toBeLessThan(full.length)
		} finally {
			await rm(cwd, { recursive: true, force: true })
		}
	},
)

it.runIf(process.env.VSCODE_APP_ROOT)(
	"keeps a named declaration ahead of earlier test descriptions and calls",
	async () => {
		const cwd = await mkdtemp(path.join(tmpdir(), "dory-rg-many-"))
		try {
			const references = [
				'describe("refreshSession", () => {',
				...Array.from({ length: 6 }, () => "  refreshSession()"),
				"})",
			]
			await Promise.all(
				Array.from({ length: 26 }, (_, i) => writeFile(path.join(cwd, "a" + i + ".ts"), references.join("\n"))),
			)
			await writeFile(path.join(cwd, "z.ts"), "export function refreshSession() { return 0 }")
			const { results } = await compactSearch({ cwd }, { regex: "refreshSession", glob: "*.ts" })
			expect(results[0]).toMatchObject({ filePath: "z.ts", codeChunk: "text, definition" })
			expect(results.length).toBe(10)
			expect(results.slice(1).every((result) => result.codeChunk === "text")).toBe(true)
		} finally {
			await rm(cwd, { recursive: true, force: true })
		}
	},
)
