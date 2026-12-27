// Compatibility facade for MCP connections, transport lifecycle, and settings.
import * as fs from "fs/promises"
import * as path from "path"
import { EventEmitter } from "node:events"

import * as vscode from "vscode"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import type { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import type { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { CallToolResultSchema, ReadResourceResultSchema } from "@modelcontextprotocol/sdk/types.js"
import chokidar, { FSWatcher } from "chokidar"
import delay from "delay"
import deepEqual from "fast-deep-equal"

import type {
	McpResource,
	McpResourceResponse,
	McpResourceTemplate,
	McpServer,
	McpTool,
	McpToolCallResponse,
} from "@roo-code/types"

import { t } from "../../i18n"

import { ClineProvider } from "../../core/webview/ClineProvider"

import { GlobalFileNames } from "../../shared/globalFileNames"
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js"

import { fileExistsAtPath } from "../../utils/fs"
import { SecretStorageService } from "./SecretStorageService"
import { McpOAuthClientProvider } from "./McpOAuthClientProvider"
import { arePathsEqual, getWorkspacePath } from "../../utils/path"
import { injectVariables } from "../../utils/config"
import { safeWriteJson } from "../../utils/safeWriteJson"
import { updateMcpSettingsFile } from "./mcpSettingsFile"
import { serversForWebview } from "./webviewServers"
import { sanitizeMcpName, toolNamesMatch } from "../../utils/mcp-name"
import { ToolRouter } from "../tools/ToolRouter"

import { McpCapabilities } from "./McpCapabilities"
import { McpOAuthFlow } from "./McpOAuthFlow"
import { McpSettingsSchema, ServerConfigSchema, validateServerConfig, type ServerConfig } from "./mcpConfigSchema"
import {
	DisableReason,
	type ConnectedMcpConnection,
	type DisconnectedMcpConnection,
	type McpConnection,
} from "./mcpConnection"
import { createSseTransport, createStdioTransport } from "./mcpTransports"

export { ServerConfigSchema } from "./mcpConfigSchema"
export {
	DisableReason,
	type ConnectedMcpConnection,
	type DisconnectedMcpConnection,
	type McpConnection,
} from "./mcpConnection"

export class McpHub {
	private readonly serverListEvents = new EventEmitter()
	private readonly capabilities = new McpCapabilities(
		(name, source) => this.findConnection(name, source),
		() => this.getProjectMcpPath(),
		() => this.getMcpSettingsFilePath(),
	)
	private serverListKey?: string

	public onServerListChanged(listener: () => void): { dispose(): void } {
		const safeListener = () => {
			try {
				void Promise.resolve(listener()).catch((error: unknown) => {
					console.error("[McpHub] Server-list change listener failed:", error)
				})
			} catch (error) {
				console.error("[McpHub] Server-list change listener failed:", error)
			}
		}
		this.serverListEvents.on("changed", safeListener)
		return {
			dispose: () => {
				this.serverListEvents.off("changed", safeListener)
			},
		}
	}

	private providerRef: WeakRef<ClineProvider>
	private disposables: vscode.Disposable[] = []
	private settingsWatcher?: vscode.FileSystemWatcher
	private fileWatchers: Map<string, FSWatcher[]> = new Map()
	private projectMcpWatcher?: vscode.FileSystemWatcher
	private isDisposed: boolean = false
	connections: McpConnection[] = []
	isConnecting: boolean = false
	private refCount: number = 0 // Reference counter for active clients
	private configChangeDebounceTimers: Map<string, NodeJS.Timeout> = new Map()
	private isProgrammaticUpdate: boolean = false
	private flagResetTimer?: NodeJS.Timeout
	private sanitizedNameRegistry: Map<string, string> = new Map()
	private initializationPromise: Promise<void>
	private secretStorage?: SecretStorageService
	private readonly serverUpdates = new Map<string, Promise<void>>()
	private reauthPromises: Map<string, Promise<"reconnected" | undefined>> = new Map()
	private readonly oauthFlow = new McpOAuthFlow({
		getSecretStorage: () => this.secretStorage,
		isDisposed: () => this.isDisposed,
		findConnection: (name, source) => this.findConnection(name, source),
		deleteConnection: (name, source) => this.deleteConnection(name, source),
		connectToServer: (name, config, source) => this.connectToServer(name, config, source),
		validateServerConfig: (config, name) => this.validateServerConfig(config, name),
		appendErrorMessage: (connection, error) => this.appendErrorMessage(connection, error),
		notifyWebviewOfServerChanges: () => this.notifyWebviewOfServerChanges(),
		complete: (...args) => this._completeOAuthFlow(...args),
	})
	private readonly _oauthWatchers = this.oauthFlow.watchers

	constructor(
		provider: ClineProvider,
		secretStorage?: SecretStorageService,
		private readonly publishServers?: (message: { type: "mcpServers"; mcpServers: McpServer[] }) => Promise<void>,
	) {
		this.providerRef = new WeakRef(provider)
		this.disposables.push(ToolRouter.getInstance().registerHub(this))
		if (secretStorage) {
			this.secretStorage = secretStorage
		}
		void this.watchMcpSettingsFile().catch((error) => {
			console.error("[McpHub] Failed to watch MCP settings file:", error)
		})
		this.watchProjectMcpFile().catch(console.error)
		this.setupWorkspaceFoldersWatcher()
		this.initializationPromise = Promise.all([
			this.initializeGlobalMcpServers(),
			this.initializeProjectMcpServers(),
		]).then(() => {})
	}

	/**
	 * Waits until all MCP servers have finished their initial connection attempts.
	 * Each server individually handles its own timeout, so this will not block indefinitely.
	 */
	async waitUntilReady(): Promise<void> {
		await this.initializationPromise
	}

	/**
	 * Registers a client (e.g., ClineProvider) using this hub.
	 * Increments the reference count.
	 */
	public registerClient(): void {
		this.refCount++
	}

	/**
	 * Whether the hub has been disposed. A disposed hub has closed its connections and watchers and cannot be reused.
	 */
	public get disposed(): boolean {
		return this.isDisposed
	}

	/**
	 * Unregisters a client. Decrements the reference count.
	 * If the count reaches zero, disposes the hub.
	 */
	public async unregisterClient(): Promise<void> {
		this.refCount--

		if (this.refCount <= 0) {
			console.log("McpHub: Last client unregistered. Disposing hub.")
			await this.dispose()
		}
	}

	/**
	 * Validates and normalizes server configuration
	 * @param config The server configuration to validate
	 * @param serverName Optional server name for error messages
	 * @returns The validated configuration
	 * @throws Error if the configuration is invalid
	 */
	private validateServerConfig(config: unknown, serverName?: string): ServerConfig {
		return validateServerConfig(config, serverName)
	}
	/**
	 * Formats and displays error messages to the user
	 * @param message The error message prefix
	 * @param error The error object
	 */
	private showErrorMessage(message: string, error: unknown): void {
		console.error(`${message}:`, error)
	}

	public setupWorkspaceFoldersWatcher(): void {
		// Skip if test environment is detected
		if (process.env.NODE_ENV === "test") {
			return
		}

		this.disposables.push(
			vscode.workspace.onDidChangeWorkspaceFolders(async () => {
				await this.updateProjectMcpServers()
				await this.watchProjectMcpFile()
			}),
		)
	}

	/**
	 * Debounced wrapper for handling config file changes
	 */
	private debounceConfigChange(filePath: string, source: "global" | "project"): void {
		// Skip processing if this is a programmatic update to prevent unnecessary server restarts
		if (this.isProgrammaticUpdate) {
			return
		}

		const key = `${source}-${filePath}`

		// Clear existing timer if any
		const existingTimer = this.configChangeDebounceTimers.get(key)
		if (existingTimer) {
			clearTimeout(existingTimer)
		}

		// Set new timer
		const timer = setTimeout(async () => {
			this.configChangeDebounceTimers.delete(key)
			await this.handleConfigFileChange(filePath, source)
		}, 500) // 500ms debounce

		this.configChangeDebounceTimers.set(key, timer)
	}

	private async handleConfigFileChange(filePath: string, source: "global" | "project"): Promise<void> {
		try {
			const content = await fs.readFile(filePath, "utf-8")
			let config: unknown

			try {
				config = JSON.parse(content)
			} catch (parseError) {
				const errorMessage = t("mcp:errors.invalid_settings_syntax")
				console.error(errorMessage, parseError)
				vscode.window.showErrorMessage(errorMessage)
				return
			}

			const result = McpSettingsSchema.safeParse(config)

			if (!result.success) {
				const errorMessages = result.error.issues
					.map((err) => `${err.path.join(".")}: ${err.message}`)
					.join("\n")
				vscode.window.showErrorMessage(t("mcp:errors.invalid_settings_validation", { errorMessages }))
				return
			}

			await this.updateServerConnections(result.data.mcpServers || {}, source)
		} catch (error) {
			// Check if the error is because the file doesn't exist
			if (error.code === "ENOENT" && source === "project") {
				// File was deleted, clean up project MCP servers
				await this.cleanupProjectMcpServers()
				await this.notifyWebviewOfServerChanges()
				vscode.window.showInformationMessage(t("mcp:info.project_config_deleted"))
			} else {
				this.showErrorMessage(t("mcp:errors.failed_update_project"), error)
			}
		}
	}

	private async watchProjectMcpFile(): Promise<void> {
		// Skip if test environment is detected or VSCode APIs are not available
		if (process.env.NODE_ENV === "test" || !vscode.workspace.createFileSystemWatcher) {
			return
		}

		// Clean up existing project MCP watcher if it exists
		if (this.projectMcpWatcher) {
			this.projectMcpWatcher.dispose()
			this.projectMcpWatcher = undefined
		}

		if (!vscode.workspace.workspaceFolders?.length) {
			return
		}

		const workspaceFolder = this.providerRef.deref()?.cwd ?? getWorkspacePath()
		const projectMcpPattern = new vscode.RelativePattern(workspaceFolder, ".roo/mcp.json")

		// Create a file system watcher for the project MCP file pattern
		this.projectMcpWatcher = vscode.workspace.createFileSystemWatcher(projectMcpPattern)

		// Watch for file changes
		const changeDisposable = this.projectMcpWatcher.onDidChange((uri) => {
			this.debounceConfigChange(uri.fsPath, "project")
		})

		// Watch for file creation
		const createDisposable = this.projectMcpWatcher.onDidCreate((uri) => {
			this.debounceConfigChange(uri.fsPath, "project")
		})

		// Watch for file deletion
		const deleteDisposable = this.projectMcpWatcher.onDidDelete(async () => {
			// Clean up all project MCP servers when the file is deleted
			await this.cleanupProjectMcpServers()
			await this.notifyWebviewOfServerChanges()
			vscode.window.showInformationMessage(t("mcp:info.project_config_deleted"))
		})

		this.disposables.push(
			vscode.Disposable.from(changeDisposable, createDisposable, deleteDisposable, this.projectMcpWatcher),
		)
	}

	private async updateProjectMcpServers(): Promise<void> {
		try {
			const projectMcpPath = await this.getProjectMcpPath()
			if (!projectMcpPath) return

			const content = await fs.readFile(projectMcpPath, "utf-8")
			let config: unknown

			try {
				config = JSON.parse(content)
			} catch (parseError) {
				const errorMessage = t("mcp:errors.invalid_settings_syntax")
				console.error(errorMessage, parseError)
				vscode.window.showErrorMessage(errorMessage)
				return
			}

			// Validate configuration structure
			const result = McpSettingsSchema.safeParse(config)
			if (result.success) {
				await this.updateServerConnections(result.data.mcpServers || {}, "project")
			} else {
				// Format validation errors for better user feedback
				const errorMessages = result.error.issues
					.map((err) => `${err.path.join(".")}: ${err.message}`)
					.join("\n")
				console.error("Invalid project MCP settings format:", errorMessages)
				vscode.window.showErrorMessage(t("mcp:errors.invalid_settings_validation", { errorMessages }))
			}
		} catch (error) {
			this.showErrorMessage(t("mcp:errors.failed_update_project"), error)
		}
	}

	private async cleanupProjectMcpServers(): Promise<void> {
		// Disconnect and remove all project MCP servers
		const projectConnections = this.connections.filter((conn) => conn.server.source === "project")

		for (const conn of projectConnections) {
			await this.deleteConnection(conn.server.name, "project")
		}

		// Clear project servers from the connections list
		await this.updateServerConnections({}, "project", false)
	}

	getServers(): McpServer[] {
		// Only return enabled servers, deduplicating by name with project servers taking priority
		const enabledConnections = this.connections.filter((conn) => !conn.server.disabled)

		// Deduplicate by server name: project servers take priority over global servers
		const serversByName = new Map<string, McpServer>()
		for (const conn of enabledConnections) {
			const existing = serversByName.get(conn.server.name)
			if (!existing) {
				serversByName.set(conn.server.name, conn.server)
			} else if (conn.server.source === "project" && existing.source !== "project") {
				// Project server overrides global server with the same name
				serversByName.set(conn.server.name, conn.server)
			}
			// If existing is project and current is global, keep existing (project wins)
		}

		return Array.from(serversByName.values())
	}

	getAllServers(): McpServer[] {
		// Return all servers regardless of state
		return this.connections.map((conn) => conn.server)
	}

	async getMcpServersPath(): Promise<string> {
		const provider = this.providerRef.deref()
		if (!provider) {
			throw new Error("Provider not available")
		}
		const mcpServersPath = await provider.ensureMcpServersDirectoryExists()
		return mcpServersPath
	}

	async getMcpSettingsFilePath(): Promise<string> {
		const provider = this.providerRef.deref()
		if (!provider) {
			throw new Error("Provider not available")
		}
		const mcpSettingsFilePath = path.join(
			await provider.ensureSettingsDirectoryExists(),
			GlobalFileNames.mcpSettings,
		)
		const fileExists = await fileExistsAtPath(mcpSettingsFilePath)
		if (!fileExists) {
			// Create the default settings file under the advisory lock. The merge
			// callback preserves any config a concurrent process wrote between the
			// existence check above and the locked read, instead of blindly
			// truncating it (see #1371).
			await safeWriteJson(
				mcpSettingsFilePath,
				{ mcpServers: {} },
				{
					prettyPrint: true,
					merge: (existing) => {
						const parsed = existing as { mcpServers?: unknown } | null
						// Arrays satisfy `typeof === "object"` but are not a valid
						// mcpServers map; preserve only a plain object, otherwise the
						// file would be rewritten with a value McpSettingsSchema
						// rejects on the next load.
						if (
							parsed &&
							parsed.mcpServers &&
							!Array.isArray(parsed.mcpServers) &&
							typeof parsed.mcpServers === "object"
						) {
							return existing
						}
						return { mcpServers: {} }
					},
				},
			)
		}
		return mcpSettingsFilePath
	}

	private async watchMcpSettingsFile(): Promise<void> {
		// Skip if test environment is detected or VSCode APIs are not available
		if (process.env.NODE_ENV === "test" || !vscode.workspace.createFileSystemWatcher) {
			return
		}

		// Clean up existing settings watcher if it exists
		if (this.settingsWatcher) {
			this.settingsWatcher.dispose()
			this.settingsWatcher = undefined
		}

		const settingsPath = await this.getMcpSettingsFilePath()
		const settingsPattern = new vscode.RelativePattern(path.dirname(settingsPath), path.basename(settingsPath))

		// Create a file system watcher for the global MCP settings file
		this.settingsWatcher = vscode.workspace.createFileSystemWatcher(settingsPattern)

		// Watch for file changes
		const changeDisposable = this.settingsWatcher.onDidChange((uri) => {
			if (arePathsEqual(uri.fsPath, settingsPath)) {
				this.debounceConfigChange(settingsPath, "global")
			}
		})

		// Watch for file creation
		const createDisposable = this.settingsWatcher.onDidCreate((uri) => {
			if (arePathsEqual(uri.fsPath, settingsPath)) {
				this.debounceConfigChange(settingsPath, "global")
			}
		})

		this.disposables.push(vscode.Disposable.from(changeDisposable, createDisposable, this.settingsWatcher))
	}

	private async initializeMcpServers(source: "global" | "project"): Promise<void> {
		try {
			const configPath =
				source === "global" ? await this.getMcpSettingsFilePath() : await this.getProjectMcpPath()

			if (!configPath) {
				return
			}

			const content = await fs.readFile(configPath, "utf-8")
			const config = JSON.parse(content)
			const result = McpSettingsSchema.safeParse(config)

			if (result.success) {
				// Pass all servers including disabled ones - they'll be handled in updateServerConnections
				await this.updateServerConnections(result.data.mcpServers || {}, source, false)
			} else {
				const errorMessages = result.error.issues
					.map((err) => `${err.path.join(".")}: ${err.message}`)
					.join("\n")
				console.error(`Invalid ${source} MCP settings format:`, errorMessages)
				vscode.window.showErrorMessage(t("mcp:errors.invalid_settings_validation", { errorMessages }))

				if (source === "global") {
					// Still try to connect with the raw config, but show warnings
					try {
						await this.updateServerConnections(config.mcpServers || {}, source, false)
					} catch (error) {
						this.showErrorMessage(`Failed to initialize ${source} MCP servers with raw config`, error)
					}
				}
			}
		} catch (error) {
			if (error instanceof SyntaxError) {
				const errorMessage = t("mcp:errors.invalid_settings_syntax")
				console.error(errorMessage, error)
				vscode.window.showErrorMessage(errorMessage)
			} else {
				this.showErrorMessage(`Failed to initialize ${source} MCP servers`, error)
			}
		}
	}

	private async initializeGlobalMcpServers(): Promise<void> {
		await this.initializeMcpServers("global")
	}

	// Get project-level MCP configuration path
	private async getProjectMcpPath(): Promise<string | null> {
		const workspacePath = this.providerRef.deref()?.cwd ?? getWorkspacePath()
		const projectMcpDir = path.join(workspacePath, ".roo")
		const projectMcpPath = path.join(projectMcpDir, "mcp.json")

		try {
			await fs.access(projectMcpPath)
			return projectMcpPath
		} catch {
			return null
		}
	}

	// Initialize project-level MCP servers
	private async initializeProjectMcpServers(): Promise<void> {
		await this.initializeMcpServers("project")
	}

	/**
	 * Creates a placeholder connection for disabled servers or when MCP is globally disabled
	 * @param name The server name
	 * @param config The server configuration
	 * @param source The source of the server (global or project)
	 * @param reason The reason for creating a placeholder (mcpDisabled or serverDisabled)
	 * @returns A placeholder DisconnectedMcpConnection object
	 */
	private createPlaceholderConnection(
		name: string,
		config: ServerConfig,
		source: "global" | "project",
		reason: DisableReason,
	): DisconnectedMcpConnection {
		return {
			type: "disconnected",
			server: {
				name,
				config: JSON.stringify(config),
				status: "disconnected",
				disabled: reason === DisableReason.SERVER_DISABLED ? true : config.disabled,
				source,
				projectPath: source === "project" ? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath : undefined,
				errorHistory: [],
			},
			client: null,
			transport: null,
		}
	}

	/**
	 * Checks if MCP is globally enabled
	 * @returns Promise<boolean> indicating if MCP is enabled
	 */
	private async isMcpEnabled(): Promise<boolean> {
		const provider = this.providerRef.deref()
		if (!provider) {
			return true // Default to enabled if provider is not available
		}
		const state = await provider.getState()
		return state.mcpEnabled ?? true
	}

	private async connectToServer(
		name: string,
		config: ServerConfig,
		source: "global" | "project" = "global",
	): Promise<void> {
		// Remove existing connection if it exists with the same source
		await this.deleteConnection(name, source)

		// Register the sanitized name for O(1) lookup
		const sanitizedName = sanitizeMcpName(name)
		this.sanitizedNameRegistry.set(sanitizedName, name)

		// Check if MCP is globally enabled
		const mcpEnabled = await this.isMcpEnabled()
		if (!mcpEnabled) {
			// Still create a connection object to track the server, but don't actually connect
			const connection = this.createPlaceholderConnection(name, config, source, DisableReason.MCP_DISABLED)
			this.connections.push(connection)
			return
		}

		// Skip connecting to disabled servers
		if (config.disabled) {
			// Still create a connection object to track the server, but don't actually connect
			const connection = this.createPlaceholderConnection(name, config, source, DisableReason.SERVER_DISABLED)
			this.connections.push(connection)
			return
		}

		let pendingAuthProvider: McpOAuthClientProvider | undefined
		try {
			const client = new Client(
				{
					name: "Roo Code",
					version: this.providerRef.deref()?.context.extension?.packageJSON?.version ?? "1.0.0",
				},
				{
					capabilities: {},
				},
			)

			let transport: StdioClientTransport | SSEClientTransport | StreamableHTTPClientTransport
			let streamableHttpAuthProvider: McpOAuthClientProvider | undefined

			// Inject variables to the config (environment, magic variables,...)
			const configInjected = await this.injectConfigVariables(config)

			// A watched path can also contain variables.
			this.setupFileWatcher(name, configInjected, source)

			if (configInjected.type === "stdio") {
				transport = createStdioTransport(configInjected)

				// Set up stdio specific error handling
				transport.onerror = async (error) => {
					console.error(`Transport error for "${name}":`, error)
					const connection = this.findConnection(name, source)
					if (connection) {
						connection.server.status = "disconnected"
						this.appendErrorMessage(connection, error instanceof Error ? error.message : `${error}`)
					}
					await this.notifyWebviewOfServerChanges()
				}

				transport.onclose = async () => {
					const connection = this.findConnection(name, source)
					if (connection) {
						connection.server.status = "disconnected"
					}
					await this.notifyWebviewOfServerChanges()
				}

				// transport.stderr is only available after the process has been started. However we can't start it separately from the .connect() call because it also starts the transport. And we can't place this after the connect call since we need to capture the stderr stream before the connection is established, in order to capture errors during the connection process.
				// As a workaround, we start the transport ourselves, and then monkey-patch the start method to no-op so that .connect() doesn't try to start it again.
				await transport.start()
				const stderrStream = transport.stderr
				if (stderrStream) {
					stderrStream.on("data", async (data: Buffer) => {
						const output = data.toString()
						// Check if output contains INFO level log
						const isInfoLog = /INFO/i.test(output)

						if (isInfoLog) {
							// Log normal informational messages
							console.log(`Server "${name}" info:`, output)
						} else {
							// Treat as error log
							console.error(`Server "${name}" stderr:`, output)
							const connection = this.findConnection(name, source)
							if (connection) {
								this.appendErrorMessage(connection, output)
								if (connection.server.status === "disconnected") {
									await this.notifyWebviewOfServerChanges()
								}
							}
						}
					})
				} else {
					console.error(`No stderr stream for ${name}`)
				}
			} else if (configInjected.type === "streamable-http") {
				if (!this.secretStorage) {
					throw new Error("SecretStorageService not initialized — call setSecretStorage() before connecting")
				}

				// Decide whether to perform OAuth discovery (RFC 9728 + RFC 8414)
				// upfront or skip it to avoid a wasted network round-trip for
				// non-OAuth servers.
				//
				// Three cases:
				//  1. SecretStorage has OAuth data → known OAuth server → discover
				//  2. In-memory negative cache says non-OAuth → skip discovery
				//  3. Unknown server (first connection) → discover once, cache result
				const oauthClientId = configInjected.oauth?.clientId
				const hasOAuthData = await this.secretStorage.hasOAuthData(configInjected.url, oauthClientId)
				const knownNonOAuth = McpOAuthClientProvider.isKnownNonOAuth(configInjected.url)
				const skipDiscovery = !oauthClientId && !hasOAuthData && knownNonOAuth

				const authProvider = await McpOAuthClientProvider.create(configInjected.url, this.secretStorage, name, {
					skipDiscovery,
					...configInjected.oauth,
				})
				pendingAuthProvider = authProvider
				if (this.isDisposed) {
					await authProvider.close()
					return
				}

				// Pre-register the OAuth client so the SDK can skip its own
				// registration step (broken for path-prefixed issuers — see
				// utils/oauth.ts for upstream issue links).
				// Skip when discovery was skipped — there's no metadata to register with.
				if (!skipDiscovery && !oauthClientId) {
					try {
						await authProvider.registerClientIfNeeded()
					} catch {
						// Registration may not be supported — the SDK will attempt its own.
					}
				}

				transport = new StreamableHTTPClientTransport(new URL(configInjected.url), {
					authProvider,
					requestInit: { headers: configInjected.headers },
				})

				// Set up Streamable HTTP specific error handling
				transport.onerror = async (error) => {
					console.error(`Transport error for "${name}" (streamable-http):`, error)
					const connection = this.findConnection(name, source)
					if (connection && connection.type === "connected") {
						if (error instanceof UnauthorizedError && authProvider) {
							// If we're already in the OAuth / polling flow, ignore transport
							// retries that surface another 401 — the poll or _completeOAuthFlow
							// will reconnect from scratch once tokens arrive.
							if (connection.server.status === "connecting") {
								return
							}

							// Mid-session re-auth triggered by a tool call (401)
							connection.server.status = "connecting"

							const reauthKey = `${name}:${source}`
							let reauthPromise = this.reauthPromises.get(reauthKey)
							if (!reauthPromise) {
								reauthPromise = this._initiateOAuthFlow(
									name,
									source,
									JSON.parse(connection.server.config),
									authProvider,
									transport as StreamableHTTPClientTransport,
									connection as ConnectedMcpConnection,
								)
									.catch((err) => {
										console.error(`OAuth flow failed for "${name}":`, err)
										return undefined
									})
									.finally(() => {
										this.reauthPromises.delete(reauthKey)
									})
								this.reauthPromises.set(reauthKey, reauthPromise)
							}
							return
						}

						connection.server.status = "disconnected"
						this.appendErrorMessage(connection, error instanceof Error ? error.message : `${error}`)
					} else if (connection) {
						connection.server.status = "disconnected"
						this.appendErrorMessage(connection, error instanceof Error ? error.message : `${error}`)
					}
					await this.notifyWebviewOfServerChanges()
				}

				transport.onclose = async () => {
					const connection = this.findConnection(name, source)
					if (connection) {
						// If OAuth is in progress, don't overwrite "connecting" with "disconnected".
						// The transport will close/retry while we await the browser flow or poll;
						// the reconnect path (deleteConnection + connectToServer) handles cleanup.
						if (connection.server.status === "connecting") {
							return
						}
						connection.server.status = "disconnected"
					}
					await this.notifyWebviewOfServerChanges()
				}

				// Keep a reference so the UnauthorizedError handler can use it.
				streamableHttpAuthProvider = authProvider
			} else if (configInjected.type === "sse") {
				transport = createSseTransport(configInjected)

				// Set up SSE specific error handling
				transport.onerror = async (error) => {
					console.error(`Transport error for "${name}":`, error)
					const connection = this.findConnection(name, source)
					if (connection) {
						connection.server.status = "disconnected"
						this.appendErrorMessage(connection, error instanceof Error ? error.message : `${error}`)
					}
					await this.notifyWebviewOfServerChanges()
				}

				transport.onclose = async () => {
					const connection = this.findConnection(name, source)
					if (connection) {
						connection.server.status = "disconnected"
					}
					await this.notifyWebviewOfServerChanges()
				}
			} else {
				// Should not happen if validateServerConfig is correct
				throw new Error(`Unsupported MCP server type: ${(configInjected as { type: unknown }).type}`)
			}

			// Only override transport.start for stdio transports that have already been started
			if (configInjected.type === "stdio") {
				transport.start = async () => {}
			}

			// Create a connected connection
			const connection: ConnectedMcpConnection = {
				type: "connected",
				server: {
					name,
					config: JSON.stringify(configInjected),
					status: "connecting",
					disabled: configInjected.disabled,
					source,
					projectPath: source === "project" ? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath : undefined,
					errorHistory: [],
				},
				client,
				transport,
				authProvider: streamableHttpAuthProvider,
			}
			this.connections.push(connection)
			pendingAuthProvider = undefined

			// Connect (this will automatically start the transport)
			try {
				await client.connect(transport)
			} catch (connectError) {
				if (connectError instanceof UnauthorizedError && streamableHttpAuthProvider && configInjected.url) {
					// The server requires OAuth.
					McpOAuthClientProvider.clearNonOAuthCache(configInjected.url)

					// If discovery was skipped (provider has no metadata), we need to
					// tear down and reconnect with full discovery now that we know
					// this is an OAuth server. The reconnect will do discovery since
					// the negative cache was cleared and no SecretStorage data exists yet.
					if (!streamableHttpAuthProvider.hasMetadata) {
						await streamableHttpAuthProvider.close()
						await this.deleteConnection(name, source)
						void this.connectToServer(name, config, source)
						return
					}

					// Mark this connection as "connecting" and detach the toast +
					// browser flow from the initialization path so that
					// waitUntilReady() resolves immediately and the MCP panel can load.
					connection.server.status = "connecting"

					void this._initiateOAuthFlow(
						name,
						source,
						config,
						streamableHttpAuthProvider,
						transport as StreamableHTTPClientTransport,
						connection,
					)

					return
				}
				// Non-OAuth error — let the outer catch handle it.
				await streamableHttpAuthProvider?.close()
				throw connectError
			}

			// Successful connection — close callback server if it was started.
			// We keep the authProvider on the connection so it can handle mid-session 401s.
			await streamableHttpAuthProvider?.close()

			connection.server.status = "connected"
			connection.server.error = ""
			connection.server.instructions = client.getInstructions()

			// Initial fetch of tools and resources
			connection.server.tools = await this.fetchToolsList(name, source)
			connection.server.resources = await this.fetchResourcesList(name, source)
			connection.server.resourceTemplates = await this.fetchResourceTemplatesList(name, source)
		} catch (error) {
			await pendingAuthProvider?.close()
			// Update status with error
			const connection = this.findConnection(name, source)
			if (connection) {
				connection.server.status = "disconnected"
				this.appendErrorMessage(connection, error instanceof Error ? error.message : `${error}`)
			}
			throw error
		}
	}

	private _initiateOAuthFlow(
		name: string,
		source: "global" | "project",
		config: ServerConfig,
		authProvider: McpOAuthClientProvider,
		transport: StreamableHTTPClientTransport,
		connection: ConnectedMcpConnection,
	): Promise<"reconnected" | undefined> {
		return this.oauthFlow.initiate(name, source, config, authProvider, transport, connection)
	}

	private _completeOAuthFlow(
		authProvider: McpOAuthClientProvider,
		transport: StreamableHTTPClientTransport,
		connection: ConnectedMcpConnection,
		name: string,
		source: "global" | "project",
		cancellationToken: vscode.CancellationToken,
	): Promise<"reconnected" | undefined> {
		return this.oauthFlow.complete(authProvider, transport, connection, name, source, cancellationToken)
	}

	private appendErrorMessage(connection: McpConnection, error: string, level: "error" | "warn" | "info" = "error") {
		const MAX_ERROR_LENGTH = 1000
		const truncatedError =
			error.length > MAX_ERROR_LENGTH
				? `${error.substring(0, MAX_ERROR_LENGTH)}...(error message truncated)`
				: error

		// Add to error history
		if (!connection.server.errorHistory) {
			connection.server.errorHistory = []
		}

		connection.server.errorHistory.push({
			message: truncatedError,
			timestamp: Date.now(),
			level,
		})

		// Keep only the last 100 errors
		if (connection.server.errorHistory.length > 100) {
			connection.server.errorHistory = connection.server.errorHistory.slice(-100)
		}

		// Update current error display
		connection.server.error = truncatedError
	}

	/**
	 * Helper method to find a connection by server name and source
	 * @param serverName The name of the server to find
	 * @param source Optional source to filter by (global or project)
	 * @returns The matching connection or undefined if not found
	 */
	private findConnection(serverName: string, source?: "global" | "project"): McpConnection | undefined {
		// If source is specified, only find servers with that source
		if (source !== undefined) {
			return this.connections.find((conn) => conn.server.name === serverName && conn.server.source === source)
		}

		// If no source is specified, first look for project servers, then global servers
		// This ensures that when servers have the same name, project servers are prioritized
		const projectConn = this.connections.find(
			(conn) => conn.server.name === serverName && conn.server.source === "project",
		)
		if (projectConn) return projectConn

		// If no project server is found, look for global servers
		return this.connections.find(
			(conn) => conn.server.name === serverName && (conn.server.source === "global" || !conn.server.source),
		)
	}

	/**
	 * Find a connection by sanitized server name.
	 * This is used when parsing MCP tool responses where the server name has been
	 * sanitized (e.g., hyphens replaced with underscores) for API compliance.
	 * Uses fuzzy matching to handle cases where models convert hyphens to underscores.
	 * @param sanitizedServerName The sanitized server name from the API tool call
	 * @returns The original server name if found, or null if no match
	 */
	public findServerNameBySanitizedName(sanitizedServerName: string): string | null {
		// First, check for an exact match
		const exactMatch = this.connections.find((conn) => conn.server.name === sanitizedServerName)
		if (exactMatch) {
			return exactMatch.server.name
		}

		// Check the registry for sanitized name mapping
		const registryMatch = this.sanitizedNameRegistry.get(sanitizedServerName)
		if (registryMatch) {
			return registryMatch
		}

		// Use fuzzy matching: treat hyphens and underscores as equivalent
		const fuzzyMatch = this.connections.find((conn) => toolNamesMatch(conn.server.name, sanitizedServerName))
		if (fuzzyMatch) {
			return fuzzyMatch.server.name
		}

		return null
	}

	private fetchToolsList(serverName: string, source?: "global" | "project"): Promise<McpTool[]> {
		return this.capabilities.fetchToolsList(serverName, source)
	}

	private fetchResourcesList(serverName: string, source?: "global" | "project"): Promise<McpResource[]> {
		return this.capabilities.fetchResourcesList(serverName, source)
	}

	private fetchResourceTemplatesList(
		serverName: string,
		source?: "global" | "project",
	): Promise<McpResourceTemplate[]> {
		return this.capabilities.fetchResourceTemplatesList(serverName, source)
	}

	async deleteConnection(name: string, source?: "global" | "project"): Promise<void> {
		// Cancel any active OAuth token watchers for this connection
		const watcherKey = `${name}:${source}`
		const watcher = this._oauthWatchers.get(watcherKey)
		if (watcher) {
			watcher.unsubscribe()
			clearTimeout(watcher.abortHandle)
			this._oauthWatchers.delete(watcherKey)
		}

		// Clean up file watchers for this server
		this.removeFileWatchersForServer(name, source)

		// If source is provided, only delete connections from that source
		const connections = source
			? this.connections.filter((conn) => conn.server.name === name && conn.server.source === source)
			: this.connections.filter((conn) => conn.server.name === name)

		for (const connection of connections) {
			try {
				if (connection.type === "connected") {
					await connection.transport.close()
					await connection.client.close()
					await connection.authProvider?.close()
				}
			} catch (error) {
				console.error(`Failed to close transport or auth provider for ${name}:`, error)
			}
		}

		// Remove the connections from the array
		this.connections = this.connections.filter((conn) => {
			if (conn.server.name !== name) return true
			if (source && conn.server.source !== source) return true
			return false
		})

		// Remove from sanitized name registry if no more connections with this name exist
		const remainingConnections = this.connections.filter((conn) => conn.server.name === name)
		if (remainingConnections.length === 0) {
			const sanitizedName = sanitizeMcpName(name)
			this.sanitizedNameRegistry.delete(sanitizedName)
		}
	}

	async updateServerConnections(
		newServers: Record<string, unknown>,
		source: "global" | "project" = "global",
		manageConnectingState: boolean = true,
	): Promise<void> {
		if (manageConnectingState) {
			this.isConnecting = true
		}
		try {
			// Filter connections by source
			const currentConnections = this.connections.filter(
				(conn) => conn.server.source === source || (!conn.server.source && source === "global"),
			)
			const currentNames = new Set(currentConnections.map((conn) => conn.server.name))
			const newNames = new Set(Object.keys(newServers))

			// Delete removed servers
			for (const name of currentNames) {
				if (!newNames.has(name)) {
					await this.deleteConnection(name, source)
				}
			}

			// Update or add servers. connectToServer replaces the file watchers of its server,
			// and the watchers of an unchanged server stay active.
			for (const [name, config] of Object.entries(newServers)) {
				// Only consider connections that match the current source
				const currentConnection = this.findConnection(name, source)

				// Validate and transform the config
				let validatedConfig: ServerConfig
				try {
					validatedConfig = this.validateServerConfig(config, name)
				} catch (error) {
					this.showErrorMessage(`Invalid configuration for MCP server "${name}"`, error)
					continue
				}

				if (!currentConnection) {
					// New server
					try {
						await this.connectToServer(name, validatedConfig, source)
					} catch (error) {
						this.showErrorMessage(`Failed to connect to new MCP server ${name}`, error)
					}
				} else if (await this.isConfigChanged(currentConnection, validatedConfig)) {
					// Existing server with changed config
					try {
						await this.connectToServer(name, validatedConfig, source)
					} catch (error) {
						this.showErrorMessage(`Failed to reconnect MCP server ${name}`, error)
					}
				}
				// If server exists with same config, do nothing
			}
			await this.notifyWebviewOfServerChanges()
		} finally {
			if (manageConnectingState) {
				this.isConnecting = false
			}
		}
	}

	/** Replaces the variables (environment, magic variables,...) in a server config. */
	private async injectConfigVariables(config: ServerConfig): Promise<ServerConfig> {
		return (await injectVariables(config, {
			env: process.env,
			workspaceFolder: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? "",
		})) as ServerConfig
	}

	/**
	 * Compares a validated config with the config of a connection. A live connection keeps its
	 * config after variable injection. A placeholder connection keeps it as validated.
	 */
	private async isConfigChanged(connection: McpConnection, config: ServerConfig): Promise<boolean> {
		const current: unknown = JSON.parse(connection.server.config)
		// Compare the JSON form, because the stored text has no undefined values.
		const isCurrent = (candidate: ServerConfig) => deepEqual(current, JSON.parse(JSON.stringify(candidate)))
		return !isCurrent(config) && !isCurrent(await this.injectConfigVariables(config))
	}

	/** Records a change that was saved to the settings file without a new connection. */
	private updateConnectionConfig(connection: McpConnection, update: Record<string, unknown>): void {
		try {
			connection.server.config = JSON.stringify({ ...JSON.parse(connection.server.config), ...update })
		} catch (error) {
			// The file has the change. The connection gets it when the server restarts.
			console.error(`Failed to update the config of server ${connection.server.name}:`, error)
		}
	}

	private setupFileWatcher(name: string, config: ServerConfig, source: "global" | "project" = "global") {
		// Initialize an empty array for this server if it doesn't exist
		const key = `${source}:${name}`
		if (!this.fileWatchers.has(key)) {
			this.fileWatchers.set(key, [])
		}

		const watchers = this.fileWatchers.get(key) || []

		// Only stdio type has args
		if (config.type === "stdio") {
			// Setup watchers for custom watchPaths if defined
			if (config.watchPaths && config.watchPaths.length > 0) {
				const watchPathsWatcher = chokidar.watch(config.watchPaths, {
					// persistent: true,
					// ignoreInitial: true,
					// awaitWriteFinish: true,
				})

				watchPathsWatcher.on("change", async (changedPath) => {
					try {
						// Pass the source from the config to restartConnection
						await this.restartConnection(name, source)
					} catch (error) {
						console.error(`Failed to restart server ${name} after change in ${changedPath}:`, error)
					}
				})

				watchers.push(watchPathsWatcher)
			}

			// Also setup the fallback build/index.js watcher if applicable
			const filePath = config.args?.find((arg: string) => arg.includes("build/index.js"))
			if (filePath) {
				// we use chokidar instead of onDidSaveTextDocument because it doesn't require the file to be open in the editor
				const indexJsWatcher = chokidar.watch(filePath, {
					// persistent: true,
					// ignoreInitial: true,
					// awaitWriteFinish: true, // This helps with atomic writes
				})

				indexJsWatcher.on("change", async () => {
					try {
						// Pass the source from the config to restartConnection
						await this.restartConnection(name, source)
					} catch (error) {
						console.error(`Failed to restart server ${name} after change in ${filePath}:`, error)
					}
				})

				watchers.push(indexJsWatcher)
			}

			// Update the fileWatchers map with all watchers for this server
			if (watchers.length > 0) {
				this.fileWatchers.set(key, watchers)
			}
		}
	}

	private removeAllFileWatchers() {
		this.fileWatchers.forEach((watchers) => watchers.forEach((watcher) => watcher.close()))
		this.fileWatchers.clear()
	}

	private removeFileWatchersForServer(serverName: string, source?: "global" | "project") {
		// The global and the project settings can each have a server with this name.
		for (const key of source ? [`${source}:${serverName}`] : [`global:${serverName}`, `project:${serverName}`]) {
			this.fileWatchers.get(key)?.forEach((watcher) => watcher.close())
			this.fileWatchers.delete(key)
		}
	}

	/** Do not let restart and disable replace the same transport at the same time. */
	private async serializeServerUpdate(
		name: string,
		source: "global" | "project",
		operation: () => Promise<void>,
	): Promise<void> {
		const key = source + ":" + name
		const previous = this.serverUpdates.get(key) ?? Promise.resolve()
		const next = previous.then(operation, operation)
		this.serverUpdates.set(key, next)
		try {
			await next
		} finally {
			if (this.serverUpdates.get(key) === next) this.serverUpdates.delete(key)
		}
	}

	async restartConnection(serverName: string, source?: "global" | "project"): Promise<void> {
		this.isConnecting = true

		try {
			// Check if MCP is globally enabled
			const mcpEnabled = await this.isMcpEnabled()
			if (!mcpEnabled) {
				return
			}

			// Get existing connection and update its status
			const connection = this.findConnection(serverName, source)
			if (connection?.server.config && !connection.server.disabled) {
				vscode.window.showInformationMessage(t("mcp:info.server_restarting", { serverName }))
				connection.server.status = "connecting"
				connection.server.error = ""
				await this.notifyWebviewOfServerChanges()
				await delay(500) // artificial delay to show user that server is restarting
				await this.serializeServerUpdate(serverName, connection.server.source ?? "global", async () => {
					// A disable can replace this connection with a placeholder during the delay.
					if (
						this.isDisposed ||
						this.findConnection(serverName, connection.server.source) !== connection ||
						connection.server.disabled
					)
						return
					const config = connection.server.config
					try {
						await this.deleteConnection(serverName, connection.server.source)
						// Parse the config to validate it
						const parsedConfig = JSON.parse(config)
						try {
							// Validate the config
							const validatedConfig = this.validateServerConfig(parsedConfig, serverName)

							// Clear OAuth tokens for streamable-http servers on restart
							if (validatedConfig.type === "streamable-http" && this.secretStorage) {
								await this.secretStorage.deleteOAuthData(
									validatedConfig.url,
									validatedConfig.oauth?.clientId,
								)
							}

							// Try to connect again using validated config
							await this.connectToServer(
								serverName,
								validatedConfig,
								connection.server.source || "global",
							)
							vscode.window.showInformationMessage(t("mcp:info.server_connected", { serverName }))
						} catch (validationError) {
							this.showErrorMessage(
								`Invalid configuration for MCP server "${serverName}"`,
								validationError,
							)
						}
					} catch (error) {
						this.showErrorMessage(`Failed to restart ${serverName} MCP server connection`, error)
					}
				})
			}

			await this.notifyWebviewOfServerChanges()
		} finally {
			this.isConnecting = false
		}
	}

	public async refreshAllConnections(): Promise<void> {
		if (this.isConnecting) {
			return
		}

		// Check if MCP is globally enabled
		const mcpEnabled = await this.isMcpEnabled()
		if (!mcpEnabled) {
			// Clear all existing connections
			const existingConnections = [...this.connections]
			for (const conn of existingConnections) {
				await this.deleteConnection(conn.server.name, conn.server.source)
			}

			// Still initialize servers to track them, but they won't connect
			await this.initializeMcpServers("global")
			await this.initializeMcpServers("project")

			await this.notifyWebviewOfServerChanges()
			return
		}

		this.isConnecting = true

		try {
			// Clear all existing connections first
			const existingConnections = [...this.connections]
			for (const conn of existingConnections) {
				await this.deleteConnection(conn.server.name, conn.server.source)
			}

			// Re-initialize all servers from scratch
			// This ensures proper initialization including fetching tools, resources, etc.
			await this.initializeMcpServers("global")
			await this.initializeMcpServers("project")

			await delay(100)

			await this.notifyWebviewOfServerChanges()
		} catch (error) {
			this.showErrorMessage("Failed to refresh MCP servers", error)
		} finally {
			this.isConnecting = false
		}
	}

	private async notifyWebviewOfServerChanges(): Promise<void> {
		// Notify internal consumers before filesystem or webview work can fail.
		const key = JSON.stringify(
			this.connections.map(({ server }) => ({
				name: server.name,
				source: server.source,
				config: server.config,
				status: server.status,
				disabled: server.disabled,
				tools: server.tools,
			})),
		)
		if (key !== this.serverListKey) {
			this.serverListKey = key
			this.serverListEvents.emit("changed")
		}
		// Get global server order from settings file
		let globalServerOrder: string[] = []
		try {
			const settingsPath = await this.getMcpSettingsFilePath()
			const config = JSON.parse(await fs.readFile(settingsPath, "utf-8"))
			globalServerOrder = Object.keys(config.mcpServers || {})
		} catch (error) {
			// The order is cosmetic. The webview still needs the current server states.
			console.error("[McpHub] Could not read the global MCP server order:", error)
		}

		// Get project server order if available
		const projectMcpPath = await this.getProjectMcpPath()
		let projectServerOrder: string[] = []
		if (projectMcpPath) {
			try {
				const projectContent = await fs.readFile(projectMcpPath, "utf-8")
				const projectConfig = JSON.parse(projectContent)
				projectServerOrder = Object.keys(projectConfig.mcpServers || {})
			} catch {
				// Silently continue with empty project server order
			}
		}

		// Sort connections: first project servers in their defined order, then global servers in their defined order
		// This ensures that when servers have the same name, project servers are prioritized
		const sortedConnections = [...this.connections].sort((a, b) => {
			const aIsGlobal = a.server.source === "global" || !a.server.source
			const bIsGlobal = b.server.source === "global" || !b.server.source

			// If both are global or both are project, sort by their respective order
			if (aIsGlobal && bIsGlobal) {
				const indexA = globalServerOrder.indexOf(a.server.name)
				const indexB = globalServerOrder.indexOf(b.server.name)
				return indexA - indexB
			} else if (!aIsGlobal && !bIsGlobal) {
				const indexA = projectServerOrder.indexOf(a.server.name)
				const indexB = projectServerOrder.indexOf(b.server.name)
				return indexA - indexB
			}

			// Project servers come before global servers (reversed from original)
			return aIsGlobal ? 1 : -1
		})

		const message = {
			type: "mcpServers" as const,
			mcpServers: serversForWebview(sortedConnections.map((c) => c.server)),
		}
		try {
			if (this.publishServers) await this.publishServers(message)
			else await this.providerRef.deref()?.postMessageToWebview(message)
		} catch (error) {
			console.error("[McpHub] Error calling targetProvider.postMessageToWebview:", error)
		}
	}

	public async toggleServerDisabled(
		serverName: string,
		disabled: boolean,
		source?: "global" | "project",
	): Promise<void> {
		const target = source ?? this.findConnection(serverName)?.server.source ?? "global"
		return this.serializeServerUpdate(serverName, target, () =>
			this.setServerDisabled(serverName, disabled, target),
		)
	}

	private async setServerDisabled(
		serverName: string,
		disabled: boolean,
		source: "global" | "project",
	): Promise<void> {
		try {
			// Find the connection to determine if it's a global or project server
			const connection = this.findConnection(serverName, source)
			if (!connection) {
				throw new Error(`Server ${serverName}${source ? ` with source ${source}` : ""} not found`)
			}

			const serverSource = connection.server.source || "global"
			// Update the server config in the appropriate file
			await this.updateServerConfig(serverName, { disabled }, serverSource)

			// Update the connection object
			if (connection) {
				try {
					connection.server.disabled = disabled

					// If disabling a connected server, disconnect it
					if (disabled && connection.server.status !== "disconnected") {
						// Clean up file watchers when disabling
						this.removeFileWatchersForServer(serverName, serverSource)
						await this.deleteConnection(serverName, serverSource)
						// Re-add as a disabled connection
						// Re-read config from file to get updated disabled state
						const updatedConfig = await this.readServerConfigFromFile(serverName, serverSource)
						await this.connectToServer(serverName, updatedConfig, serverSource)
					} else if (!disabled && connection.server.status === "disconnected") {
						// If enabling a disabled server, connect it
						// Re-read config from file to get updated disabled state
						const updatedConfig = await this.readServerConfigFromFile(serverName, serverSource)
						await this.deleteConnection(serverName, serverSource)
						// When re-enabling, file watchers will be set up in connectToServer
						await this.connectToServer(serverName, updatedConfig, serverSource)
					} else if (connection.server.status === "connected") {
						// Only refresh capabilities if connected
						connection.server.tools = await this.fetchToolsList(serverName, serverSource)
						connection.server.resources = await this.fetchResourcesList(serverName, serverSource)
						connection.server.resourceTemplates = await this.fetchResourceTemplatesList(
							serverName,
							serverSource,
						)
					}
				} catch (error) {
					console.error(`Failed to refresh capabilities for ${serverName}:`, error)
				}
			}

			await this.notifyWebviewOfServerChanges()
		} catch (error) {
			this.showErrorMessage(`Failed to update server ${serverName} state`, error)
			throw error
		}
	}

	/**
	 * Helper method to read a server's configuration from the appropriate settings file
	 * @param serverName The name of the server to read
	 * @param source Whether to read from the global or project config
	 * @returns The validated server configuration
	 */
	private async readServerConfigFromFile(
		serverName: string,
		source: "global" | "project" = "global",
	): Promise<ServerConfig> {
		// Determine which config file to read
		let configPath: string
		if (source === "project") {
			const projectMcpPath = await this.getProjectMcpPath()
			if (!projectMcpPath) {
				throw new Error("Project MCP configuration file not found")
			}
			configPath = projectMcpPath
		} else {
			configPath = await this.getMcpSettingsFilePath()
		}

		// Ensure the settings file exists and is accessible
		try {
			await fs.access(configPath)
		} catch (error) {
			console.error("Settings file not accessible:", error)
			throw new Error("Settings file not accessible")
		}

		// Read and parse the config file
		const content = await fs.readFile(configPath, "utf-8")
		const config = JSON.parse(content)

		// Validate the config structure
		if (!config || typeof config !== "object") {
			throw new Error("Invalid config structure")
		}

		if (!config.mcpServers || typeof config.mcpServers !== "object") {
			throw new Error("No mcpServers section in config")
		}

		if (!config.mcpServers[serverName]) {
			throw new Error(`Server ${serverName} not found in config`)
		}

		// Validate and return the server config
		return this.validateServerConfig(config.mcpServers[serverName], serverName)
	}

	/**
	 * Helper method to update a server's configuration in the appropriate settings file
	 * @param serverName The name of the server to update
	 * @param configUpdate The configuration updates to apply
	 * @param source Whether to update the global or project config
	 */
	private async updateServerConfig(
		serverName: string,
		configUpdate: Record<string, unknown>,
		source: "global" | "project" = "global",
	): Promise<void> {
		// Determine which config file to update
		let configPath: string
		if (source === "project") {
			const projectMcpPath = await this.getProjectMcpPath()
			if (!projectMcpPath) {
				throw new Error("Project MCP configuration file not found")
			}
			configPath = projectMcpPath
		} else {
			configPath = await this.getMcpSettingsFilePath()
		}

		// Ensure the settings file exists and is accessible
		try {
			await fs.access(configPath)
		} catch (error) {
			console.error("Settings file not accessible:", error)
			throw new Error("Settings file not accessible")
		}

		// Set flag to prevent file watcher from triggering server restart
		if (this.flagResetTimer) {
			clearTimeout(this.flagResetTimer)
		}
		this.isProgrammaticUpdate = true
		try {
			await updateMcpSettingsFile(configPath, ({ mcpServers }) => {
				const serverConfig = { ...mcpServers[serverName], ...configUpdate }
				mcpServers[serverName] = { ...serverConfig, alwaysAllow: serverConfig.alwaysAllow || [] }
			})
		} finally {
			// Reset flag after watcher debounce period (non-blocking)
			this.flagResetTimer = setTimeout(() => {
				this.isProgrammaticUpdate = false
				this.flagResetTimer = undefined
			}, 600)
		}
	}

	public async updateServerTimeout(
		serverName: string,
		timeout: number,
		source?: "global" | "project",
	): Promise<void> {
		try {
			// Find the connection to determine if it's a global or project server
			const connection = this.findConnection(serverName, source)
			if (!connection) {
				throw new Error(`Server ${serverName}${source ? ` with source ${source}` : ""} not found`)
			}

			// Update the server config in the appropriate file
			await this.updateServerConfig(serverName, { timeout }, connection.server.source || "global")
			// Tool calls and the webview read the timeout from the connection.
			this.updateConnectionConfig(connection, { timeout })

			await this.notifyWebviewOfServerChanges()
		} catch (error) {
			this.showErrorMessage(`Failed to update server ${serverName} timeout settings`, error)
			throw error
		}
	}

	public async deleteServer(serverName: string, source?: "global" | "project"): Promise<void> {
		try {
			// Find the connection to determine if it's a global or project server
			const connection = this.findConnection(serverName, source)
			if (!connection) {
				throw new Error(`Server ${serverName}${source ? ` with source ${source}` : ""} not found`)
			}

			const serverSource = connection.server.source || "global"
			// Determine config file based on server source
			const isProjectServer = serverSource === "project"
			let configPath: string

			if (isProjectServer) {
				// Get project MCP config path
				const projectMcpPath = await this.getProjectMcpPath()
				if (!projectMcpPath) {
					throw new Error("Project MCP configuration file not found")
				}
				configPath = projectMcpPath
			} else {
				// Get global MCP settings path
				configPath = await this.getMcpSettingsFilePath()
			}

			// Ensure the settings file exists and is accessible
			try {
				await fs.access(configPath)
			} catch {
				throw new Error("Settings file not accessible")
			}

			// Remove the server from the settings
			let isRemoved = false
			const { mcpServers } = await updateMcpSettingsFile(configPath, ({ mcpServers }) => {
				isRemoved = !!mcpServers[serverName]
				delete mcpServers[serverName]
				return isRemoved
			})

			if (isRemoved) {
				// Update server connections with the correct source
				await this.updateServerConnections(mcpServers, serverSource)

				vscode.window.showInformationMessage(t("mcp:info.server_deleted", { serverName }))
			} else {
				vscode.window.showWarningMessage(t("mcp:info.server_not_found", { serverName }))
			}
		} catch (error) {
			this.showErrorMessage(`Failed to delete MCP server ${serverName}`, error)
			throw error
		}
	}

	async readResource(serverName: string, uri: string, source?: "global" | "project"): Promise<McpResourceResponse> {
		const connection = this.findConnection(serverName, source)
		if (!connection || connection.type !== "connected") {
			throw new Error(`No connection found for server: ${serverName}${source ? ` with source ${source}` : ""}`)
		}
		if (connection.server.disabled) {
			throw new Error(`Server "${serverName}" is disabled`)
		}
		return await connection.client.request(
			{
				method: "resources/read",
				params: {
					uri,
				},
			},
			ReadResourceResultSchema,
		)
	}

	async callTool(
		serverName: string,
		toolName: string,
		toolArguments?: Record<string, unknown>,
		source?: "global" | "project",
	): Promise<McpToolCallResponse> {
		const connection = this.findConnection(serverName, source)
		if (!connection || connection.type !== "connected") {
			throw new Error(
				`No connection found for server: ${serverName}${source ? ` with source ${source}` : ""}. Please make sure to use MCP servers available under 'Connected MCP Servers'.`,
			)
		}
		if (connection.server.disabled) {
			throw new Error(`Server "${serverName}" is disabled and cannot be used`)
		}

		let timeout: number
		try {
			const parsedConfig = ServerConfigSchema.parse(JSON.parse(connection.server.config))
			timeout = (parsedConfig.timeout ?? 60) * 1000
		} catch (error) {
			console.error("Failed to parse server config for timeout:", error)
			// Default to 60 seconds if parsing fails
			timeout = 60 * 1000
		}

		try {
			return await connection.client.request(
				{
					method: "tools/call",
					params: {
						name: toolName,
						arguments: toolArguments,
					},
				},
				CallToolResultSchema,
				{
					timeout,
				},
			)
		} catch (error) {
			if (error instanceof UnauthorizedError && connection.authProvider) {
				// Mid-session re-auth triggered by a tool call (401)
				connection.server.status = "connecting"

				const reauthKey = `${serverName}:${source || connection.server.source || "global"}`
				let reauthPromise = this.reauthPromises.get(reauthKey)

				if (!reauthPromise) {
					reauthPromise = this._initiateOAuthFlow(
						serverName,
						source || connection.server.source || "global",
						JSON.parse(connection.server.config),
						connection.authProvider,
						connection.transport as StreamableHTTPClientTransport,
						connection,
					).finally(() => {
						this.reauthPromises.delete(reauthKey)
					})
					this.reauthPromises.set(reauthKey, reauthPromise)
				}

				const outcome = await reauthPromise

				// After re-auth completes, the connection has been replaced.
				// We need to find the new connection and retry the tool call.
				const newConnection = this.findConnection(serverName, source)
				// Cancellation and timeout also settle the progress promise. Only a fresh, live
				// connection for the same server can confirm that sign-in succeeded.
				if (
					outcome !== "reconnected" ||
					!newConnection ||
					newConnection === connection ||
					newConnection.type !== "connected" ||
					newConnection.server.status !== "connected" ||
					newConnection.server.disabled ||
					newConnection.server.source !== connection.server.source ||
					newConnection.server.config !== connection.server.config
				) {
					throw new Error(`Failed to reconnect to server ${serverName} after OAuth`)
				}

				try {
					return await newConnection.client.request(
						{
							method: "tools/call",
							params: {
								name: toolName,
								arguments: toolArguments,
							},
						},
						CallToolResultSchema,
						{
							timeout,
						},
					)
				} catch (retryError) {
					if (retryError instanceof UnauthorizedError) {
						throw new Error(
							`Authentication succeeded but server "${serverName}" still rejected the request. ` +
								`This may indicate a token audience mismatch or server-side configuration issue.`,
						)
					}
					throw retryError
				}
			}
			throw error
		}
	}

	/**
	 * Helper method to update a specific tool list (alwaysAllow or disabledTools)
	 * in the appropriate settings file.
	 * @param serverName The name of the server to update
	 * @param source Whether to update the global or project config
	 * @param toolName The name of the tool to add or remove
	 * @param listName The name of the list to modify ("alwaysAllow" or "disabledTools")
	 * @param addTool Whether to add (true) or remove (false) the tool from the list
	 */
	private async updateServerToolList(
		serverName: string,
		source: "global" | "project",
		toolName: string,
		listName: "alwaysAllow" | "disabledTools",
		addTool: boolean,
	): Promise<void> {
		// Find the connection with matching name and source
		const connection = this.findConnection(serverName, source)

		if (!connection) {
			throw new Error(`Server ${serverName} with source ${source} not found`)
		}

		// Determine the correct config path based on the source
		let configPath: string
		if (source === "project") {
			// Get project MCP config path
			const projectMcpPath = await this.getProjectMcpPath()
			if (!projectMcpPath) {
				throw new Error("Project MCP configuration file not found")
			}
			configPath = projectMcpPath
		} else {
			// Get global MCP settings path
			configPath = await this.getMcpSettingsFilePath()
		}

		// Normalize path for cross-platform compatibility
		// Use a consistent path format for both reading and writing
		const normalizedPath = process.platform === "win32" ? configPath.replace(/\\/g, "/") : configPath

		let targetList: string[] = []

		// Set flag to prevent file watcher from triggering server restart
		if (this.flagResetTimer) {
			clearTimeout(this.flagResetTimer)
		}
		this.isProgrammaticUpdate = true
		try {
			await updateMcpSettingsFile(normalizedPath, ({ mcpServers }) => {
				const serverConfig = (mcpServers[serverName] ||= { type: "stdio", command: "node", args: [] })
				const current = serverConfig[listName]
				const tools = new Set<string>(Array.isArray(current) ? current : [])
				if (addTool) tools.add(toolName)
				else {
					// A wildcard would immediately restore the unchecked permission. Preserve
					// the other advertised tools as explicit grants, including disabled tools.
					if (listName === "alwaysAllow" && tools.delete("*") && toolName !== "*") {
						for (const tool of connection.server.tools ?? []) if (tool.name !== "*") tools.add(tool.name)
					}
					tools.delete(toolName)
				}
				targetList = [...tools]
				serverConfig[listName] = targetList
			})
		} finally {
			// Reset flag after watcher debounce period (non-blocking)
			this.flagResetTimer = setTimeout(() => {
				this.isProgrammaticUpdate = false
				this.flagResetTimer = undefined
			}, 600)
		}

		this.updateConnectionConfig(connection, { [listName]: targetList })
		connection.server.tools = await this.fetchToolsList(serverName, source)
		await this.notifyWebviewOfServerChanges()
	}

	async toggleToolAlwaysAllow(
		serverName: string,
		source: "global" | "project",
		toolName: string,
		shouldAllow: boolean,
	): Promise<void> {
		try {
			await this.updateServerToolList(serverName, source, toolName, "alwaysAllow", shouldAllow)
		} catch (error) {
			this.showErrorMessage(
				`Failed to toggle always allow for tool "${toolName}" on server "${serverName}" with source "${source}"`,
				error,
			)
			throw error
		}
	}

	async toggleToolEnabledForPrompt(
		serverName: string,
		source: "global" | "project",
		toolName: string,
		isEnabled: boolean,
	): Promise<void> {
		try {
			// When isEnabled is true, we want to remove the tool from the disabledTools list.
			// When isEnabled is false, we want to add the tool to the disabledTools list.
			const addToolToDisabledList = !isEnabled
			await this.updateServerToolList(serverName, source, toolName, "disabledTools", addToolToDisabledList)
		} catch (error) {
			this.showErrorMessage(`Failed to update settings for tool ${toolName}`, error)
			throw error // Re-throw to ensure the error is properly handled
		}
	}

	/**
	 * Handles enabling/disabling MCP globally
	 * @param enabled Whether MCP should be enabled or disabled
	 * @returns Promise<void>
	 */
	async handleMcpEnabledChange(enabled: boolean): Promise<void> {
		if (!enabled) {
			// If MCP is being disabled, disconnect all servers with error handling
			const existingConnections = [...this.connections]
			const disconnectionErrors: Array<{ serverName: string; error: string }> = []

			for (const conn of existingConnections) {
				try {
					await this.deleteConnection(conn.server.name, conn.server.source)
				} catch (error) {
					const errorMessage = error instanceof Error ? error.message : String(error)
					disconnectionErrors.push({
						serverName: conn.server.name,
						error: errorMessage,
					})
					console.error(`Failed to disconnect MCP server ${conn.server.name}: ${errorMessage}`)
				}
			}

			// If there were errors, notify the user
			if (disconnectionErrors.length > 0) {
				const errorSummary = disconnectionErrors.map((e) => `${e.serverName}: ${e.error}`).join("\n")
				vscode.window.showWarningMessage(
					t("mcp:errors.disconnect_servers_partial", {
						count: disconnectionErrors.length,
						errors: errorSummary,
					}),
				)
			}

			// Re-initialize servers to track them in disconnected state
			try {
				await this.refreshAllConnections()
			} catch (error) {
				console.error(`Failed to refresh MCP connections after disabling: ${error}`)
				vscode.window.showErrorMessage(t("mcp:errors.refresh_after_disable"))
			}
		} else {
			// If MCP is being enabled, reconnect all servers
			try {
				await this.refreshAllConnections()
			} catch (error) {
				console.error(`Failed to refresh MCP connections after enabling: ${error}`)
				vscode.window.showErrorMessage(t("mcp:errors.refresh_after_enable"))
			}
		}
	}

	async dispose(): Promise<void> {
		// Prevent multiple disposals
		if (this.isDisposed) {
			return
		}

		this.isDisposed = true

		// Clear all debounce timers
		for (const timer of this.configChangeDebounceTimers.values()) {
			clearTimeout(timer)
		}

		this.configChangeDebounceTimers.clear()

		// Clear flag reset timer and reset programmatic update flag
		if (this.flagResetTimer) {
			clearTimeout(this.flagResetTimer)
			this.flagResetTimer = undefined
		}

		this.isProgrammaticUpdate = false

		// Cancel all active OAuth token watchers and in-flight reauth promises
		for (const { unsubscribe, abortHandle } of this._oauthWatchers.values()) {
			unsubscribe()
			clearTimeout(abortHandle)
		}
		this._oauthWatchers.clear()
		this.reauthPromises.clear()

		this.removeAllFileWatchers()

		for (const connection of this.connections) {
			try {
				await this.deleteConnection(connection.server.name, connection.server.source)
			} catch (error) {
				console.error(`Failed to close connection for ${connection.server.name}:`, error)
			}
		}

		this.connections = []
		this.serverListEvents.emit("changed")
		this.serverListEvents.removeAllListeners()

		if (this.settingsWatcher) {
			this.settingsWatcher.dispose()
			this.settingsWatcher = undefined
		}

		if (this.projectMcpWatcher) {
			this.projectMcpWatcher.dispose()
			this.projectMcpWatcher = undefined
		}

		this.disposables.forEach((d) => d.dispose())
	}
}
