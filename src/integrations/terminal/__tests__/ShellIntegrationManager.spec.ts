import * as fs from "fs"
import * as os from "os"
import * as path from "path"

import { ShellIntegrationManager } from "../ShellIntegrationManager"

vi.mock("vscode", () => ({ env: { appRoot: "/app" } }))

describe("ShellIntegrationManager.zshInitTmpDir", () => {
	let tmpRoot: string

	beforeEach(() => {
		tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "zdotdir-test-"))
		vi.stubEnv("TMPDIR", tmpRoot)
	})

	afterEach(() => {
		vi.unstubAllEnvs()
		vi.restoreAllMocks()
		fs.rmSync(tmpRoot, { recursive: true, force: true })
	})

	it("has written .zshrc when it returns, and removes it on cleanup", () => {
		vi.stubEnv("ZDOTDIR", "/custom/zsh")
		const env: Record<string, string> = {}

		const folder = ShellIntegrationManager.zshInitTmpDir(env)

		expect(fs.readFileSync(path.join(folder!, ".zshrc"), "utf8")).toContain("shellIntegration-rc.zsh")
		expect(env.ROO_ZDOTDIR).toBe("/custom/zsh")

		ShellIntegrationManager.terminalTmpDirs.set(7, folder!)
		expect(ShellIntegrationManager.zshCleanupTmpDir(7)).toBe(true)
		expect(fs.existsSync(folder!)).toBe(false)
	})

	it("returns undefined if the folder cannot be created", () => {
		vi.stubEnv("TMPDIR", path.join(tmpRoot, "missing"))
		vi.spyOn(console, "error").mockImplementation(() => {})
		const env: Record<string, string> = {}

		expect(ShellIntegrationManager.zshInitTmpDir(env)).toBeUndefined()
		expect(env).toEqual({})
	})
})
