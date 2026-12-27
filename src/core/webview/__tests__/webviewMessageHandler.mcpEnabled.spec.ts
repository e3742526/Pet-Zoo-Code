// npx vitest run core/webview/__tests__/webviewMessageHandler.mcpEnabled.spec.ts

import * as fs from "fs/promises"
import * as os from "os"
import * as path from "path"

import { McpHub } from "../../../services/mcp/McpHub"
import { getMcpServerTools } from "../../prompts/tools/native-tools/mcp_server"
import type { ClineProvider } from "../ClineProvider"
import { webviewMessageHandler } from "../webviewMessageHandler"

const { connect } = vi.hoisted(() => ({ connect: vi.fn(async () => {}) }))

vi.mock("delay", () => ({ default: vi.fn().mockResolvedValue(undefined) }))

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
		request = async ({ method }: { method: string }) =>
			method === "tools/list"
				? { tools: [{ name: "ping", inputSchema: { type: "object" } }] }
				: { resources: [], resourceTemplates: [] }
	},
}))

vi.mock("chokidar", () => ({ default: { watch: vi.fn(() => ({ on: vi.fn(), close: vi.fn() })) } }))

describe("webviewMessageHandler - mcpEnabled with a real McpHub", () => {
	let directory: string
	let hub: McpHub
	let provider: ClineProvider
	let settings: Record<string, unknown>

	const startHub = async (mcpEnabled: boolean | undefined) => {
		settings = { mcpEnabled }
		// The double provides the setting store, the state reader, and the members that McpHub reads.
		provider = {
			cwd: directory,
			context: { extension: { packageJSON: { version: "1.0.0" } } },
			contextProxy: {
				getValue: (key: string) => settings[key],
				setValue: async (key: string, value: unknown) => {
					settings[key] = value
				},
			},
			ensureSettingsDirectoryExists: async () => directory,
			getMcpHub: () => hub,
			getState: async () => ({ ...settings }),
			postMessageToWebview: vi.fn(async () => {}),
			postStateToWebviewWithoutClineMessages: vi.fn(async () => {}),
		} as unknown as ClineProvider
		hub = new McpHub(provider)
		await hub.waitUntilReady()
		connect.mockClear()
	}
	const save = (mcpEnabled: boolean) =>
		webviewMessageHandler(provider, { type: "updateSettings", updatedSettings: { mcpEnabled } })
	const serverStatus = () => hub.connections.map(({ server }) => server.status)

	beforeEach(async () => {
		directory = await fs.mkdtemp(path.join(os.tmpdir(), "mcp-enabled-"))
		await fs.writeFile(
			path.join(directory, "mcp_settings.json"),
			JSON.stringify({ mcpServers: { demo: { command: "node", args: ["demo.js"] } } }),
		)
	})

	afterEach(async () => {
		await hub.dispose()
		await fs.rm(directory, { recursive: true, force: true })
	})

	it.each([
		{ from: true, to: false, before: "connected", after: "disconnected", tools: 0, connects: 0 },
		{ from: undefined, to: false, before: "connected", after: "disconnected", tools: 0, connects: 0 },
		{ from: false, to: true, before: "disconnected", after: "connected", tools: 1, connects: 1 },
	])("applies a change from $from to $to", async ({ from, to, before, after, tools, connects }) => {
		await startHub(from)
		expect(serverStatus()).toEqual([before])

		await save(to)

		expect(settings.mcpEnabled).toBe(to)
		expect(serverStatus()).toEqual([after])
		expect(getMcpServerTools(hub)).toHaveLength(tools)
		expect(connect).toHaveBeenCalledTimes(connects)
	})

	it.each([
		{ stored: true, saved: true, status: "connected" },
		{ stored: undefined, saved: true, status: "connected" },
		{ stored: false, saved: false, status: "disconnected" },
	])("keeps the connections when $stored is saved as $saved", async ({ stored, saved, status }) => {
		await startHub(stored)
		const connections = [...hub.connections]

		await save(saved)

		expect(settings.mcpEnabled).toBe(saved)
		expect(serverStatus()).toEqual([status])
		expect(connect).not.toHaveBeenCalled()
		expect(hub.connections).toHaveLength(connections.length)
		hub.connections.forEach((connection, index) => expect(connection).toBe(connections[index]))
	})
})
