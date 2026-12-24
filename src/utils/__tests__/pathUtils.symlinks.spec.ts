// npx vitest run utils/__tests__/pathUtils.symlinks.spec.ts

import * as fs from "fs"
import * as os from "os"
import * as path from "path"
import * as vscode from "vscode"

import { isPathOutsideWorkspace, resolveSymlinksInPath } from "../pathUtils"

vi.mock("vscode", () => ({ workspace: { workspaceFolders: [] } }))

describe("workspace containment through symlinks", () => {
	let base: string
	let workspace: string

	const openFolder = (folder: string) => {
		Object.assign(vscode.workspace, { workspaceFolders: [{ uri: { fsPath: folder } }] })
	}

	beforeEach(() => {
		base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "containment-")))
		workspace = path.join(base, "workspace")
		fs.mkdirSync(path.join(workspace, "src"), { recursive: true })
		fs.mkdirSync(path.join(base, "home"))
		fs.symlinkSync(path.join(base, "home"), path.join(workspace, "docs"))
		fs.symlinkSync(path.join(base, "absent"), path.join(workspace, "dangling"))
		fs.symlinkSync(path.join(workspace, "src"), path.join(workspace, "alias"))
		fs.symlinkSync(workspace, path.join(base, "workspace-link"))
	})

	afterEach(() => {
		fs.rmSync(base, { recursive: true, force: true })
	})

	describe.each(["workspace", "workspace-link"])("with %s as the workspace folder", (folder) => {
		it.each([
			["src/index.ts", false],
			["new/folder/file.ts", false],
			["alias/index.ts", false],
			["..data/file.ts", false],
			[".", false],
			["docs/authorized_keys", true],
			["docs/new/file.txt", true],
			["dangling", true],
			["../home/file.txt", true],
			["../workspace-other/file.txt", true],
		])("%s is outside: %s", (filePath, outside) => {
			const root = path.join(base, folder)
			openFolder(root)
			expect(isPathOutsideWorkspace(path.join(root, filePath))).toBe(outside)
		})
	})

	it("treats every path as outside when no folder is open", () => {
		Object.assign(vscode.workspace, { workspaceFolders: undefined })
		expect(isPathOutsideWorkspace(path.join(workspace, "src"))).toBe(true)
	})

	it("adds the missing tail to the resolved ancestor", () => {
		expect(resolveSymlinksInPath(path.join(workspace, "docs", "a", "b.txt"))).toBe(
			path.join(base, "home", "a", "b.txt"),
		)
	})
})
