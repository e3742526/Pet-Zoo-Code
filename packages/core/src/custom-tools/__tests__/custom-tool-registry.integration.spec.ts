// pnpm --filter @roo-code/core test src/custom-tools/__tests__/custom-tool-registry.integration.spec.ts

import fs from "fs"
import os from "os"
import path from "path"
import { fileURLToPath } from "url"

import { CustomToolRegistry } from "../custom-tool-registry.js"

const __dirname = path.dirname(fileURLToPath(import.meta.url))

const TEST_FIXTURES_DIR = path.join(__dirname, "fixtures")
const TEST_FIXTURES_OVERRIDE_DIR = path.join(__dirname, "fixtures-override")

describe.sequential("CustomToolRegistry integration", () => {
	let registry: CustomToolRegistry
	let suiteCacheRoot: string

	beforeAll(() => {
		suiteCacheRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pet-zoo-tool-registry-"))
	})

	afterAll(() => {
		fs.rmSync(suiteCacheRoot, { recursive: true, force: true })
	})

	beforeEach(() => {
		registry = new CustomToolRegistry({ cacheDir: path.join(suiteCacheRoot, "cache") })
	})

	describe("loadFromDirectory", () => {
		it("should load tools from TypeScript files", async () => {
			const result = await registry.loadFromDirectory(TEST_FIXTURES_DIR)

			expect(result.loaded).toContain("simple")
			expect(registry.has("simple")).toBe(true)
		}, 300_000)

		it("should handle named exports", async () => {
			const result = await registry.loadFromDirectory(TEST_FIXTURES_DIR)

			expect(result.loaded).toContain("multi_toolA")
			expect(result.loaded).toContain("multi_toolB")
		}, 30_000)

		it("should report validation failures", async () => {
			const result = await registry.loadFromDirectory(TEST_FIXTURES_DIR)

			const invalidFailure = result.failed.find((failure) => failure.file === "invalid.ts")
			expect(invalidFailure).toBeDefined()
			expect(invalidFailure?.error).toContain("Invalid tool definition")
		}, 30_000)

		it("should return empty results for non-existent directory", async () => {
			const result = await registry.loadFromDirectory("/nonexistent/path")

			expect(result.loaded).toHaveLength(0)
			expect(result.failed).toHaveLength(0)
		})

		it("should skip non-tool exports silently", async () => {
			const result = await registry.loadFromDirectory(TEST_FIXTURES_DIR)

			expect(result.loaded).toContain("mixed_validTool")
			expect(result.loaded).not.toContain("mixed_someString")
			expect(result.loaded).not.toContain("mixed_someNumber")
			expect(result.loaded).not.toContain("mixed_someObject")
		}, 30_000)

		it("should support args as alias for parameters", async () => {
			const result = await registry.loadFromDirectory(TEST_FIXTURES_DIR)

			expect(result.loaded).toContain("legacy")

			const tool = registry.get("legacy")
			expect(tool?.parameters).toBeDefined()
		}, 30_000)
	})

	describe("clearCache", () => {
		it("should clear the TypeScript compilation cache", async () => {
			await registry.loadFromDirectory(TEST_FIXTURES_DIR)
			registry.clearCache()

			registry.clear()
			const result = await registry.loadFromDirectory(TEST_FIXTURES_DIR)

			expect(result.loaded).toContain("cached")
		}, 300_000)
	})

	describe.skipIf(process.platform === "win32")("private compilation cache", () => {
		let fixture: string
		let tools: string
		let cacheDir: string

		beforeEach(() => {
			fixture = fs.mkdtempSync(path.join(os.tmpdir(), "pet-zoo-tool-cache-"))
			tools = path.join(fixture, "tools")
			cacheDir = path.join(fixture, "cache")
			fs.mkdirSync(tools)
			fs.writeFileSync(
				path.join(tools, "simple.ts"),
				'export default { name: "simple", description: "Test tool", execute: () => "ok" }',
			)
			fs.writeFileSync(path.join(tools, ".env"), "MODE=test\n")
		})

		afterEach(() => {
			fs.rmSync(fixture, { recursive: true, force: true })
		})

		it("publishes a private bundle that another registry can reuse", async () => {
			const first = new CustomToolRegistry({ cacheDir })
			const second = new CustomToolRegistry({ cacheDir })
			const results = await Promise.all([first.loadFromDirectory(tools), second.loadFromDirectory(tools)])

			expect(results).toEqual([
				{ loaded: ["simple"], failed: [] },
				{ loaded: ["simple"], failed: [] },
			])
			const entries = fs.readdirSync(cacheDir)
			expect(entries).toHaveLength(1)
			const [entry] = entries
			if (!entry) throw new Error("Missing published tool cache entry")
			const toolCacheDir = path.join(cacheDir, entry)
			const bundle = path.join(toolCacheDir, "bundle.mjs")
			const env = path.join(toolCacheDir, ".env")
			for (const file of [cacheDir, toolCacheDir, bundle, env]) {
				expect(fs.statSync(file).mode & 0o077).toBe(0)
			}
			expect(fs.readFileSync(env, "utf8")).toBe("MODE=test\n")

			const reused = new CustomToolRegistry({ cacheDir })
			expect(await reused.loadFromDirectory(tools)).toEqual({ loaded: ["simple"], failed: [] })
			expect(fs.readdirSync(cacheDir)).toEqual(entries)

			fs.chmodSync(bundle, 0o644)
			const rejected = await reused.loadFromDirectory(tools)
			expect(rejected.loaded).toEqual([])
			expect(rejected.failed).toEqual([
				{ file: "simple.ts", error: expect.stringContaining("Unsafe custom tool cache file") },
			])
		}, 30_000)

		it("keeps only the newest cache entry of each tool", async () => {
			const registry = new CustomToolRegistry({ cacheDir })
			const source = (name: string, text: string) =>
				`export default { name: "${name}", description: "${text}", execute: () => "ok" }`
			fs.writeFileSync(path.join(tools, "other.ts"), source("other", "Other tool"))
			await registry.loadFromDirectory(tools)
			const firstEntries = fs.readdirSync(cacheDir)
			// An entry of an earlier version, and a folder that the registry did not make.
			fs.mkdirSync(path.join(cacheDir, "0123456789abcdef"))
			fs.mkdirSync(path.join(cacheDir, "notes"))

			fs.writeFileSync(path.join(tools, "simple.ts"), source("simple", "Edited tool"))
			const result = await registry.loadFromDirectoryIfStale(tools)

			expect(result.failed).toEqual([])
			expect(registry.get("simple")?.description).toBe("Edited tool")
			const entries = fs.readdirSync(cacheDir).filter((entry) => entry !== "notes")
			expect(entries).toHaveLength(2)
			expect(entries.filter((entry) => firstEntries.includes(entry))).toEqual([])
			expect(fs.existsSync(path.join(cacheDir, "notes"))).toBe(true)
		}, 30_000)

		it("declines a cache directory accessible to other users", async () => {
			fs.mkdirSync(cacheDir)
			fs.chmodSync(cacheDir, 0o755)
			const registry = new CustomToolRegistry({ cacheDir })

			const result = await registry.loadFromDirectory(tools)

			expect(result.loaded).toEqual([])
			expect(result.failed).toEqual([
				{ file: "simple.ts", error: expect.stringContaining("Unsafe custom tool cache") },
			])
			expect(fs.readdirSync(cacheDir)).toEqual([])
		}, 30_000)
	})

	describe("loadFromDirectories", () => {
		it("should load tools from multiple directories", async () => {
			const result = await registry.loadFromDirectories([TEST_FIXTURES_DIR, TEST_FIXTURES_OVERRIDE_DIR])

			expect(result.loaded).toContain("simple")
			expect(result.loaded).toContain("unique_override")
			expect(result.loaded).toContain("multi_toolA")
		}, 60_000)

		it("should allow later directories to override earlier ones", async () => {
			await registry.loadFromDirectories([TEST_FIXTURES_DIR, TEST_FIXTURES_OVERRIDE_DIR])

			const simpleTool = registry.get("simple")
			expect(simpleTool).toBeDefined()
			expect(simpleTool?.description).toBe("Simple tool - OVERRIDDEN")
		}, 60_000)

		it("should preserve order: first directory loaded first, second overrides", async () => {
			await registry.loadFromDirectories([TEST_FIXTURES_OVERRIDE_DIR, TEST_FIXTURES_DIR])

			const simpleTool = registry.get("simple")
			expect(simpleTool).toBeDefined()
			expect(simpleTool?.description).toBe("Simple tool")
		}, 60_000)

		it("should handle non-existent directories in the array", async () => {
			const result = await registry.loadFromDirectories([
				"/nonexistent/path",
				TEST_FIXTURES_DIR,
				"/another/nonexistent",
			])

			expect(result.loaded).toContain("simple")
			expect(result.failed).toHaveLength(1)
		}, 60_000)

		it("should handle empty array", async () => {
			const result = await registry.loadFromDirectories([])

			expect(result.loaded).toHaveLength(0)
			expect(result.failed).toHaveLength(0)
		})

		it("should combine results from all directories", async () => {
			const result = await registry.loadFromDirectories([TEST_FIXTURES_DIR, TEST_FIXTURES_OVERRIDE_DIR])

			const simpleCount = result.loaded.filter((name) => name === "simple").length
			expect(simpleCount).toBe(2)
		}, 60_000)
	})

	describe("loadFromDirectoriesIfStale", () => {
		it("should load tools from multiple directories when stale", async () => {
			const result = await registry.loadFromDirectoriesIfStale([TEST_FIXTURES_DIR, TEST_FIXTURES_OVERRIDE_DIR])

			expect(result.loaded).toContain("simple")
			expect(result.loaded).toContain("unique_override")
		}, 60_000)

		it("should not reload if directories are not stale", async () => {
			await registry.loadFromDirectoriesIfStale([TEST_FIXTURES_DIR])
			registry.clear()

			const result = await registry.loadFromDirectoriesIfStale([TEST_FIXTURES_DIR])

			expect(result.loaded).toEqual([])
		}, 30_000)

		it("should handle mixed stale and non-stale directories", async () => {
			await registry.loadFromDirectoriesIfStale([TEST_FIXTURES_DIR])

			const result = await registry.loadFromDirectoriesIfStale([TEST_FIXTURES_DIR, TEST_FIXTURES_OVERRIDE_DIR])

			expect(result.loaded).toContain("simple")
			expect(result.loaded).toContain("unique_override")
		}, 60_000)

		describe("after a file change", () => {
			let root: string
			let globalTools: string
			let projectTools: string

			const writeTool = (directory: string, file: string, name: string, description: string) =>
				fs.writeFileSync(
					path.join(directory, file),
					`export default { name: "${name}", description: "${description}", execute: () => "ok" }`,
				)
			const load = () => registry.loadFromDirectoriesIfStale([globalTools, projectTools])

			beforeEach(() => {
				root = fs.mkdtempSync(path.join(os.tmpdir(), "pet-zoo-tool-changes-"))
				globalTools = path.join(root, "global")
				projectTools = path.join(root, "project")
				fs.mkdirSync(globalTools)
				fs.mkdirSync(projectTools)
				fs.writeFileSync(path.join(root, "package.json"), '{"type":"module"}')
			})

			afterEach(() => {
				fs.rmSync(root, { recursive: true, force: true })
			})

			it.each(["tool.ts", "tool.js"])(
				"loads an edited %s again",
				async (file) => {
					writeTool(projectTools, file, "edited", "First")
					await load()
					expect(registry.get("edited")?.description).toBe("First")

					writeTool(projectTools, file, "edited", "Second version")
					await load()

					expect(registry.get("edited")?.description).toBe("Second version")
				},
				30_000,
			)

			it("loads an edited CommonJS tool again", async () => {
				fs.writeFileSync(path.join(root, "package.json"), "{}")
				const file = path.join(projectTools, "tool.js")
				const source = (description: string) =>
					`module.exports = { tool: { name: "cjs", description: "${description}", execute: () => "ok" } }`
				fs.writeFileSync(file, source("First"))
				await load()
				expect(registry.get("cjs")?.description).toBe("First")

				fs.writeFileSync(file, source("Second version"))
				await load()

				expect(registry.get("cjs")?.description).toBe("Second version")
			})

			it("loads a tool again after an edit to a file that it imports", async () => {
				const helper = path.join(projectTools, "helper.ts")
				fs.writeFileSync(helper, 'export const text = "First"')
				fs.writeFileSync(
					path.join(projectTools, "tool.ts"),
					'import { text } from "./helper"\nexport default { name: "a", description: text, execute: () => "ok" }',
				)
				await load()

				fs.writeFileSync(helper, 'export const text = "Second version"')
				await load()

				expect(registry.get("a")?.description).toBe("Second version")
			}, 30_000)

			it("removes a tool whose file is gone and keeps registered tools", async () => {
				registry.register({ name: "manual", description: "Registered", execute: async () => "ok" })
				writeTool(projectTools, "one.js", "one", "One")
				writeTool(projectTools, "two.js", "two", "Two")
				await load()

				fs.rmSync(path.join(projectTools, "one.js"))
				await load()
				expect(registry.list().sort()).toEqual(["manual", "two"])

				fs.rmSync(projectTools, { recursive: true })
				await load()
				expect(registry.list()).toEqual(["manual"])
			})

			it("keeps the project override when only the global directory changes", async () => {
				writeTool(globalTools, "tool.js", "shared", "Global")
				writeTool(projectTools, "tool.js", "shared", "Project")
				await load()

				writeTool(globalTools, "tool.js", "shared", "Global, edited")
				await load()
				expect(registry.get("shared")?.description).toBe("Project")

				fs.rmSync(path.join(projectTools, "tool.js"))
				await load()
				expect(registry.get("shared")?.description).toBe("Global, edited")
			})
		})
	})
})
