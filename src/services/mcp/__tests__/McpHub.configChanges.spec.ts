// npx vitest run services/mcp/__tests__/McpHub.configChanges.spec.ts

import * as fs from "fs/promises"
import * as os from "os"
import * as path from "path"

import chokidar from "chokidar"

import type { ClineProvider } from "../../../core/webview/ClineProvider"
import { McpHub } from "../McpHub"
import { updateMcpSettingsFile } from "../mcpSettingsFile"

const { connect, watchers } = vi.hoisted(() => ({
	connect: vi.fn(async () => {}),
	watchers: new Map<string, { closed: boolean }>(),
}))

vi.mock("delay", () => ({ default: vi.fn().mockResolvedValue(undefined) }))

vi.mock("vscode", () => ({
	workspace: { workspaceFolders: [], onDidChangeWorkspaceFolders: vi.fn() },
	window: { showErrorMessage: vi.fn(), showInformationMessage: vi.fn(), showWarningMessage: vi.fn() },
	Disposable: { from: vi.fn() },
}))

vi.mock("@modelcontextprotocol/sdk/client/stdio.js", () => ({
	StdioClientTransport: class {
		stderr = null
		start = async () => {}
		close = async () => {}
	},
	getDefaultEnvironment: () => ({}),
}))

vi.mock("@modelcontextprotocol/sdk/client/index.js", () => ({
	Client: class {
		connect = connect
		close = async () => {}
		getInstructions = () => undefined
		request = async () => ({ tools: [], resources: [], resourceTemplates: [] })
	},
}))

vi.mock("chokidar", () => ({
	default: {
		watch: vi.fn((target: string | string[]) => {
			const watcher = { closed: false }
			watchers.set(String(target), watcher)
			return {
				on: vi.fn(),
				close: () => {
					watcher.closed = true
				},
			}
		}),
	},
}))

describe("McpHub configuration changes", () => {
	let directory: string
	let settingsPath: string
	let hub: McpHub
	let postMessageToWebview: ReturnType<typeof vi.fn>

	const writeSettings = (settings: unknown) => fs.writeFile(settingsPath, JSON.stringify(settings))
	const readSettings = async (): Promise<unknown> => JSON.parse(await fs.readFile(settingsPath, "utf8"))
	const server = (name: string, extra: Record<string, unknown> = {}) => ({
		command: "node",
		args: [`${name}.js`],
		watchPaths: [`/watch/${name}`],
		...extra,
	})
	const startHub = async (mcpServers: Record<string, unknown>, otherKeys: Record<string, unknown> = {}) => {
		await writeSettings({ ...otherKeys, mcpServers })
		// The double has only the members that McpHub reads from its provider.
		const provider = {
			cwd: directory,
			ensureSettingsDirectoryExists: async () => directory,
			getState: async () => ({ mcpEnabled: true }),
			postMessageToWebview,
			context: { extension: { packageJSON: { version: "1.0.0" } } },
		} as unknown as ClineProvider
		hub = new McpHub(provider)
		await hub.waitUntilReady()
		connect.mockClear()
		vi.mocked(chokidar.watch).mockClear()
	}

	beforeEach(async () => {
		watchers.clear()
		connect.mockReset()
		connect.mockImplementation(async () => {})
		postMessageToWebview = vi.fn(async () => {})
		vi.spyOn(console, "error").mockImplementation(() => {})
		directory = await fs.mkdtemp(path.join(os.tmpdir(), "mcp-hub-"))
		settingsPath = path.join(directory, "mcp_settings.json")
	})

	afterEach(async () => {
		await hub.dispose()
		vi.unstubAllEnvs()
		vi.restoreAllMocks()
		await fs.rm(directory, { recursive: true, force: true })
	})

	it("does not reconnect an unchanged server that uses defaults and variables", async () => {
		vi.stubEnv("MCP_HUB_TEST_TOKEN", "token-value")
		const servers = { alpha: server("alpha", { env: { TOKEN: "${env:MCP_HUB_TEST_TOKEN}" } }) }
		await startHub(servers)

		await hub.updateServerConnections(servers)

		expect(connect).not.toHaveBeenCalled()
	})

	it.each([
		["an argument", { args: ["other.js"] }],
		["a value that has a default", { timeout: 120 }],
		["an environment value", { env: { TOKEN: "new" } }],
	])("reconnects a server after a change to %s", async (_name, change) => {
		await startHub({ alpha: server("alpha"), beta: server("beta") })

		await hub.updateServerConnections({ alpha: server("alpha", change), beta: server("beta") })

		expect(connect).toHaveBeenCalledTimes(1)
	})

	it("keeps the file watchers of unchanged servers", async () => {
		await startHub({ alpha: server("alpha"), beta: server("beta") })

		await hub.updateServerConnections({ alpha: server("alpha") })
		expect(watchers.get("/watch/alpha")?.closed).toBe(false)
		expect(watchers.get("/watch/beta")?.closed).toBe(true)

		await hub.updateServerConnections({ project: server("project") }, "project")
		expect(watchers.get("/watch/alpha")?.closed).toBe(false)
	})

	it("keeps the watchers of a global server when the project server with the same name goes away", async () => {
		await startHub({ alpha: server("alpha") })
		await hub.updateServerConnections({ alpha: server("project-alpha") }, "project")

		await hub.updateServerConnections({}, "project")

		expect(watchers.get("/watch/alpha")?.closed).toBe(false)
		expect(watchers.get("/watch/project-alpha")?.closed).toBe(true)
	})

	it.each([
		["a connection update", () => hub.updateServerConnections({ alpha: server("alpha") })],
		["a restart", () => hub.restartConnection("alpha", "global")],
	])("finishes %s when the settings file has a syntax error", async (_name, action) => {
		await startHub({ alpha: server("alpha") })
		await fs.writeFile(settingsPath, "{ not json")
		postMessageToWebview.mockClear()

		await action()

		expect(hub.isConnecting).toBe(false)
		expect(postMessageToWebview).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "mcpServers",
				mcpServers: [expect.objectContaining({ name: "alpha", status: "connected" })],
			}),
		)
	})

	it("clears the connecting state when an update fails", async () => {
		await startHub({ alpha: server("alpha") })
		vi.spyOn(hub, "deleteConnection").mockRejectedValue(new Error("close failed"))

		await expect(hub.updateServerConnections({})).rejects.toThrow("close failed")

		expect(hub.isConnecting).toBe(false)
	})

	it.each([
		["the timeout", () => hub.updateServerTimeout("alpha", 300)],
		["the disabled state", () => hub.toggleServerDisabled("alpha", true)],
		["the tool list", () => hub.toggleToolAlwaysAllow("alpha", "global", "search", true)],
		["the server list", () => hub.deleteServer("beta")],
	])("keeps the other settings keys when it changes %s", async (_name, action) => {
		await startHub({ alpha: server("alpha"), beta: server("beta") }, { $schema: "https://example.com/mcp.json" })

		await action()

		expect(await readSettings()).toMatchObject({
			$schema: "https://example.com/mcp.json",
			mcpServers: { alpha: { command: "node" } },
		})
	})

	it("keeps all changes when several writers change the settings at the same time", async () => {
		await startHub({ alpha: server("alpha"), beta: server("beta") })

		await Promise.all([
			hub.updateServerTimeout("alpha", 300),
			hub.toggleToolAlwaysAllow("alpha", "global", "search", true),
			hub.toggleToolAlwaysAllow("alpha", "global", "fetch", true),
			hub.updateServerTimeout("beta", 120),
			updateMcpSettingsFile(settingsPath, ({ mcpServers }) => {
				mcpServers.gamma = server("gamma")
			}),
		])

		expect(await readSettings()).toEqual({
			mcpServers: {
				alpha: server("alpha", { timeout: 300, alwaysAllow: expect.arrayContaining(["search", "fetch"]) }),
				beta: server("beta", { timeout: 120, alwaysAllow: [] }),
				gamma: server("gamma"),
			},
		})
	})

	it("watches paths after it replaces their variables", async () => {
		vi.stubEnv("MCP_HUB_TEST_DIRECTORY", "/resolved")
		await startHub({ alpha: server("alpha", { watchPaths: ["${env:MCP_HUB_TEST_DIRECTORY}/alpha"] }) })

		expect([...watchers.keys()]).toEqual(["/resolved/alpha"])
	})

	it("sends the timeout of a server to the webview, but no environment values", async () => {
		vi.stubEnv("MCP_HUB_TEST_TOKEN", "secret-value")
		await startHub({ alpha: server("alpha", { timeout: 90, env: { TOKEN: "${env:MCP_HUB_TEST_TOKEN}" } }) })
		postMessageToWebview.mockClear()

		await hub.toggleToolAlwaysAllow("alpha", "global", "search", true)

		const [message] = postMessageToWebview.mock.calls.at(-1) ?? []
		expect(JSON.stringify(message)).not.toContain("secret-value")
		expect(message.mcpServers).toEqual([expect.objectContaining({ name: "alpha", config: '{"timeout":90}' })])
		// The hub needs the full configuration.
		expect(hub.getAllServers()[0]?.config).toContain("secret-value")
	})

	it("applies a new timeout to the current connection", async () => {
		await startHub({ alpha: server("alpha") })
		const connection = hub.connections[0]
		if (connection?.type !== "connected") throw new Error("Expected a live connection")
		const request = vi.spyOn(connection.client, "request")

		await hub.updateServerTimeout("alpha", 300)
		await hub.callTool("alpha", "search", {})

		expect(request).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), { timeout: 300_000 })
		await hub.updateServerConnections({ alpha: server("alpha", { timeout: 300, alwaysAllow: [] }) })
		expect(connect).not.toHaveBeenCalled()
	})
})
