// npx vitest run services/marketplace/__tests__/SimpleInstaller.mcp.spec.ts

import * as fs from "fs/promises"
import * as os from "os"
import * as path from "path"

import type * as vscode from "vscode"

import type { MarketplaceItem } from "@roo-code/types"

import { SimpleInstaller } from "../SimpleInstaller"

const { workspace } = vi.hoisted(() => ({ workspace: { path: "" } }))

vi.mock("vscode", () => ({
	workspace: {
		get workspaceFolders() {
			return [{ uri: { fsPath: workspace.path }, name: "test", index: 0 }]
		},
	},
}))

describe("SimpleInstaller MCP settings", () => {
	const item: Extract<MarketplaceItem, { type: "mcp" }> = {
		id: "test-mcp",
		name: "Test MCP",
		description: "A test MCP server for testing",
		type: "mcp",
		url: "https://example.com/mcp",
		content: JSON.stringify({ command: "test-server", args: ["--test"] }),
	}
	let installer: SimpleInstaller
	let settingsPath: string

	const writeSettings = async (text: string) => {
		await fs.mkdir(path.dirname(settingsPath), { recursive: true })
		await fs.writeFile(settingsPath, text)
	}
	const readSettings = async (): Promise<unknown> => JSON.parse(await fs.readFile(settingsPath, "utf8"))

	beforeEach(async () => {
		workspace.path = await fs.mkdtemp(path.join(os.tmpdir(), "simple-installer-"))
		settingsPath = path.join(workspace.path, ".roo", "mcp.json")
		// A project installation does not use the extension context.
		installer = new SimpleInstaller({} as vscode.ExtensionContext)
	})

	afterEach(async () => {
		await fs.rm(workspace.path, { recursive: true, force: true })
	})

	it("keeps quotes, paths, and placeholder text in parameter values", async () => {
		const label = '"C:\\Local Tools" {{SUFFIX}} $&'
		const config = {
			command: "test-server",
			args: ["--label={{LABEL}}", "{{SUFFIX}}", "{{UNDECLARED}}"],
			env: { LABEL: "{{LABEL}}" },
		}

		await installer.installItem(
			{
				...item,
				content: JSON.stringify(config),
				parameters: [
					{ key: "LABEL", name: "Label", optional: false },
					{ key: "SUFFIX", name: "Suffix", optional: false },
				],
			},
			{ target: "project", parameters: { LABEL: label, SUFFIX: "plain", UNDECLARED: "ignored" } },
		)

		expect(await readSettings()).toEqual({
			mcpServers: {
				"test-mcp": {
					command: config.command,
					args: [`--label=${label}`, "plain", "{{UNDECLARED}}"],
					env: { LABEL: label },
				},
			},
		})
	})

	it.each([
		{ selectedIndex: 1, parameters: { ITEM: "item", OPTION: "method" } },
		{ selectedIndex: 0, parameters: { ITEM: "item", OPTION: "method", _selectedIndex: 1 } },
		{ selectedIndex: 1, parameters: { ITEM: "item", OPTION: "method", _selectedIndex: 8 } },
	])("applies parameters to the selected method with options %j", async (selection) => {
		await installer.installItem(
			{
				...item,
				parameters: [{ key: "ITEM", name: "Item", optional: false }],
				content: [
					{ name: "First", content: '{"command":"first"}' },
					{
						name: "Second",
						content: '{"command":"second","args":["{{ITEM}}","{{OPTION}}"]}',
						parameters: [{ key: "OPTION", name: "Method option", optional: false }],
					},
				],
			},
			{ target: "project", ...selection },
		)

		expect(await readSettings()).toEqual({
			mcpServers: { "test-mcp": { command: "second", args: ["item", "method"] } },
		})
	})

	it("adds the server to the existing settings and returns its line", async () => {
		await writeSettings('{"other":1,"mcpServers":{"existing":{"command":"existing","args":[]}}}')

		const { filePath, line } = await installer.installItem(item, { target: "project" })

		expect(filePath).toBe(settingsPath)
		expect(await readSettings()).toEqual({
			other: 1,
			mcpServers: {
				existing: { command: "existing", args: [] },
				"test-mcp": { command: "test-server", args: ["--test"] },
			},
		})
		const lines = (await fs.readFile(settingsPath, "utf8")).split("\n")
		expect(lines[(line ?? 0) - 1]).toContain('"test-mcp"')
	})

	it("keeps all servers when several installations and removals overlap", async () => {
		await writeSettings('{"mcpServers":{"test-mcp":{},"kept":{}}}')

		await Promise.all([
			installer.removeItem(item, { target: "project" }),
			...["one", "two", "three"].map((id) => installer.installItem({ ...item, id }, { target: "project" })),
		])

		const settings = await readSettings()
		expect(Object.keys((settings as { mcpServers: object }).mcpServers).sort()).toEqual([
			"kept",
			"one",
			"three",
			"two",
		])
	})

	it.each([
		["install", () => installer.installItem(item, { target: "project" })],
		["remove", () => installer.removeItem(item, { target: "project" })],
	])("does not %s a server when the settings file is not valid JSON", async (action, run) => {
		const text = '{ "mcpServers": { invalid json'
		await writeSettings(text)

		await expect(run()).rejects.toThrow(`Cannot ${action} MCP server: The .roo/mcp.json file contains invalid JSON`)
		expect(await fs.readFile(settingsPath, "utf8")).toBe(text)
	})

	it("removes only the selected server", async () => {
		await writeSettings('{"other":1,"mcpServers":{"test-mcp":{},"kept":{}}}')

		await installer.removeItem(item, { target: "project" })

		expect(await readSettings()).toEqual({ other: 1, mcpServers: { kept: {} } })
	})

	it("does not create a settings file when it removes a server", async () => {
		await expect(installer.removeItem(item, { target: "project" })).resolves.toBeUndefined()

		expect(await fs.readdir(workspace.path)).toEqual([])
	})
})
