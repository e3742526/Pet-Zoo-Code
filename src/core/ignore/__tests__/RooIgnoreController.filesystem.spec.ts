// npx vitest run core/ignore/__tests__/RooIgnoreController.filesystem.spec.ts

import * as fs from "fs"
import * as os from "os"
import * as path from "path"

import { RooIgnoreController } from "../RooIgnoreController"

vi.mock("vscode", () => {
	const subscribe = () => ({ dispose: () => {} })
	return {
		RelativePattern: class {},
		workspace: {
			createFileSystemWatcher: () => ({
				onDidChange: subscribe,
				onDidCreate: subscribe,
				onDidDelete: subscribe,
				dispose: () => {},
			}),
		},
	}
})

// These cases need real symlinks. The other suites replace fs with a mock.
describe("RooIgnoreController on a real file system", () => {
	let base: string
	let workspace: string
	let controllers: RooIgnoreController[]

	const createController = async (cwd: string) => {
		const controller = new RooIgnoreController(cwd)
		controllers.push(controller)
		await controller.initialize()
		return controller
	}

	beforeEach(() => {
		controllers = []
		base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rooignore-")))
		workspace = path.join(base, "workspace")
		fs.mkdirSync(path.join(workspace, "secrets"), { recursive: true })
		fs.writeFileSync(path.join(workspace, ".rooignore"), "secrets/\nlinked.env\n")
		fs.writeFileSync(path.join(workspace, "secrets", "key.txt"), "key")
		fs.writeFileSync(path.join(workspace, "readme.md"), "readme")
		fs.writeFileSync(path.join(base, "outside.env"), "outside")
		fs.symlinkSync(path.join(base, "outside.env"), path.join(workspace, "linked.env"))
		fs.symlinkSync(path.join(workspace, "secrets"), path.join(workspace, "alias"))
		fs.symlinkSync(workspace, path.join(base, "workspace-link"))
	})

	afterEach(() => {
		controllers.forEach((controller) => controller.dispose())
		fs.rmSync(base, { recursive: true, force: true })
	})

	describe.each([
		["the real workspace path", "workspace"],
		["a symlink to the workspace", "workspace-link"],
	])("with %s as cwd", (_name, folder) => {
		it.each([
			["secrets/key.txt", false],
			["alias/key.txt", false],
			["alias/new.txt", false],
			["linked.env", false],
			["readme.md", true],
			["src/new.ts", true],
			["../outside.env", true],
		])("validateAccess(%s) is %s", async (filePath, allowed) => {
			const cwd = path.join(base, folder)
			const controller = await createController(cwd)
			expect(controller.validateAccess(filePath)).toBe(allowed)
			expect(controller.validateAccess(path.join(cwd, filePath))).toBe(allowed)
		})
	})

	it.runIf(process.platform !== "win32")("checks absolute paths in commands", async () => {
		const controller = await createController(workspace)
		const secret = path.join(workspace, "secrets/key.txt")
		expect(controller.validateCommand(`cat ${secret}`)).toBe(secret)
		expect(controller.validateCommand(`cat ${path.join(workspace, "readme.md")}`)).toBeUndefined()
		expect(controller.validateCommand("cat /etc/hosts")).toBeUndefined()
	})

	it.each([
		['cat "secrets/key.txt"', "secrets/key.txt"],
		["cat 'secrets/key.txt'", "secrets/key.txt"],
		["cd . && cat secrets/key.txt", "secrets/key.txt"],
		["echo $(cat secrets/key.txt)", "secrets/key.txt"],
		['grep "a|b" secrets/key.txt', "secrets/key.txt"],
		["cd . && cat readme.md", undefined],
		["ls secrets && cat readme.md", undefined],
	])("validateCommand(%s) returns %s", async (command, expected) => {
		const controller = await createController(workspace)
		expect(controller.validateCommand(command)).toBe(expected)
	})

	it("keeps the current patterns while it loads .rooignore again", async () => {
		const controller = await createController(workspace)
		const reload = controller.initialize()
		expect(controller.validateAccess("secrets/key.txt")).toBe(false)
		await reload
		expect(controller.validateAccess("secrets/key.txt")).toBe(false)
	})

	it("keeps the current patterns when the new load fails", async () => {
		const controller = await createController(workspace)
		const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {})
		try {
			// A directory exists at the path, but it is not a readable file.
			fs.rmSync(path.join(workspace, ".rooignore"))
			fs.mkdirSync(path.join(workspace, ".rooignore"))
			await controller.initialize()
			expect(consoleSpy).toHaveBeenCalledWith("Unexpected error loading .rooignore:", expect.any(Error))
			expect(controller.validateAccess("secrets/key.txt")).toBe(false)
		} finally {
			consoleSpy.mockRestore()
		}
	})

	it("allows access again after .rooignore is deleted", async () => {
		const controller = await createController(workspace)
		fs.rmSync(path.join(workspace, ".rooignore"))
		await controller.initialize()
		expect(controller.validateAccess("secrets/key.txt")).toBe(true)
	})
})
