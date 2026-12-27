// npx vitest run __tests__/extension.spec.ts

import type * as vscode from "vscode"
import type { WebviewMessage } from "@roo-code/types"

import { makeCompositeDisposable, makeEventEmitter, makeExtensionContext } from "../test-utils/vscode"

vi.mock("vscode", () => ({
	Disposable: { from: (...subscriptions: vscode.Disposable[]) => makeCompositeDisposable(...subscriptions) },
	window: {
		createOutputChannel: vi.fn().mockReturnValue({
			appendLine: vi.fn(),
		}),
		registerWebviewViewProvider: vi.fn(),
		registerUriHandler: vi.fn(),
		tabGroups: {
			onDidChangeTabs: vi.fn(),
		},
		onDidChangeActiveTextEditor: vi.fn().mockReturnValue({ dispose: vi.fn() }),
	},
	workspace: {
		registerTextDocumentContentProvider: vi.fn(),
		getConfiguration: vi.fn().mockReturnValue({
			get: vi.fn().mockReturnValue([]),
		}),
		createFileSystemWatcher: vi.fn().mockReturnValue({
			onDidCreate: vi.fn(),
			onDidChange: vi.fn(),
			onDidDelete: vi.fn(),
			dispose: vi.fn(),
		}),
		onDidChangeWorkspaceFolders: vi.fn(),
	},
	languages: {
		registerCodeActionsProvider: vi.fn(),
	},
	commands: {
		executeCommand: vi.fn(),
	},
	env: {
		language: "en",
	},
	ExtensionMode: {
		Production: 1,
	},
}))

vi.mock("dotenv", () => ({
	config: vi.fn(),
}))

// Mock fs so the extension module can safely check for optional .env.
vi.mock("fs", () => ({
	existsSync: vi.fn().mockReturnValue(false),
}))

const { initZooCodeAuth, initializeModelCacheRefresh } = vi.hoisted(() => ({
	initZooCodeAuth: vi.fn(),
	initializeModelCacheRefresh: vi.fn(),
}))
vi.mock("../services/zoo-code-auth", () => ({ initZooCodeAuth }))

const { watchLocalModels, disposeLocalModels } = vi.hoisted(() => {
	const disposeLocalModels = vi.fn()
	return {
		disposeLocalModels,
		watchLocalModels: vi.fn((_notify: (text: string) => void) => ({ dispose: disposeLocalModels })),
	}
})
vi.mock("../services/runtime-catalog", () => ({ watchLocalModels, currentLocalModels: () => "" }))

const mockTelemetryServiceInstance = {
	register: vi.fn(),
	setProvider: vi.fn(),
	shutdown: vi.fn(),
	updateTelemetryState: vi.fn(),
}

vi.mock("@roo-code/telemetry", () => ({
	TelemetryService: {
		createInstance: vi.fn().mockReturnValue(mockTelemetryServiceInstance),
		hasInstance: vi.fn().mockReturnValue(true),
		get instance() {
			return mockTelemetryServiceInstance
		},
	},
}))

vi.mock("../utils/outputChannelLogger", () => ({
	createOutputChannelLogger: vi.fn().mockReturnValue(vi.fn()),
	createDualLogger: vi.fn().mockReturnValue(vi.fn()),
}))

vi.mock("../shared/package", () => ({
	Package: {
		name: "test-extension",
		outputChannel: "Test Output",
		version: "1.0.0",
	},
}))

vi.mock("../core/config/ContextProxy", () => ({
	ContextProxy: {
		getInstance: vi.fn().mockResolvedValue({
			getValue: vi.fn(),
			setValue: vi.fn(),
			getValues: vi.fn().mockReturnValue({}),
			getProviderSettings: vi.fn().mockReturnValue({}),
			getGlobalState: vi.fn().mockReturnValue("enabled"),
		}),
	},
}))

vi.mock("../integrations/editor/DiffViewProvider", () => ({
	DIFF_VIEW_URI_SCHEME: "test-diff-scheme",
}))

vi.mock("../integrations/terminal/TerminalRegistry", () => ({
	TerminalRegistry: {
		initialize: vi.fn(),
		cleanup: vi.fn(),
	},
}))

vi.mock("../services/mcp/McpServerManager", () => ({
	McpServerManager: {
		cleanup: vi.fn().mockResolvedValue(undefined),
		getInstance: vi.fn().mockResolvedValue(null),
		unregisterProvider: vi.fn(),
	},
}))

vi.mock("../services/code-index/code-index-manager-registry", () => ({
	CodeIndexManagerRegistry: {
		getOrCreate: vi.fn().mockReturnValue(null),
		disposeAll: vi.fn(),
	},
}))

vi.mock("../utils/migrateSettings", () => ({
	migrateSettings: vi.fn().mockResolvedValue(undefined),
}))

vi.mock("../utils/autoImportSettings", () => ({
	autoImportSettings: vi.fn().mockResolvedValue(undefined),
}))

vi.mock("../extension/api", () => ({
	API: vi.fn().mockImplementation(function () {
		return {}
	}),
}))

vi.mock("../activate/registerCommands", () => ({ openClineInNewTab: vi.fn() }))

vi.mock("../activate", () => ({
	handleUri: vi.fn(),
	registerCommands: vi.fn(),
	registerCodeActions: vi.fn(),
	registerTerminalActions: vi.fn(),
	CodeActionProvider: vi.fn().mockImplementation(function () {
		return {
			providedCodeActionKinds: [],
		}
	}),
}))

vi.mock("../i18n", () => ({
	t: vi.fn((key) => key),
}))

// Mock ClineProvider
vi.mock("../core/webview/ClineProvider", async () => {
	const mockInstance = {
		resolveWebviewView: vi.fn(),
		postMessageToWebview: vi.fn(),
		postStateToWebview: vi.fn(),
		postStateToWebviewWithoutClineMessages: vi.fn().mockResolvedValue(undefined),
		getState: vi.fn().mockResolvedValue({}),
		providerSettingsManager: {},
		contextProxy: { getGlobalState: vi.fn() },
		customModesManager: {},
		upsertProviderProfile: vi.fn().mockResolvedValue(undefined),
	}
	return {
		ClineProvider: Object.assign(
			vi.fn().mockImplementation(function () {
				return mockInstance
			}),
			{
				// Static method used by extension.ts
				getVisibleInstance: vi.fn().mockReturnValue(mockInstance),
				getAllInstances: vi.fn().mockReturnValue([]),
				sideBarId: "pet-zoo-code.SidebarProvider",
			},
		),
	}
})

// Mock modelCache to prevent network requests during module loading
vi.mock("../api/providers/fetchers/modelCache", () => ({
	flushModels: vi.fn(),
	getModels: vi.fn().mockResolvedValue([]),
	initializeModelCacheRefresh,
	refreshModels: vi.fn().mockResolvedValue({}),
}))

describe("extension.ts", () => {
	let mockContext: vscode.ExtensionContext

	beforeEach(() => {
		vi.clearAllMocks()

		mockContext = {
			extensionPath: "/test/path",
			globalState: {
				get: vi.fn().mockReturnValue(undefined),
				update: vi.fn(),
			},
			subscriptions: [],
		} as unknown as vscode.ExtensionContext
	})

	test("reports failure to initialize allowed commands before starting the sidebar", async () => {
		vi.resetModules()
		const { activate } = await import("../extension")
		const { ClineProvider } = await import("../core/webview/ClineProvider")
		const failure = new Error("Cannot save allowed commands")
		vi.mocked(mockContext.globalState.update).mockImplementation(async (key) => {
			if (key === "allowedCommands") throw failure
		})
		await expect(activate(mockContext)).rejects.toBe(failure)
		expect(ClineProvider).not.toHaveBeenCalled()
	})

	test("shares the extension-owned focus tracker with the sidebar and code actions and disposes its listeners", async () => {
		vi.resetModules()
		const { WebviewFocusTracker } = await import("../core/webview/WebviewFocusTracker")
		const { ClineProvider } = await import("../core/webview/ClineProvider")
		const { ContextProxy } = await import("../core/config/ContextProxy")
		const { registerCodeActions } = await import("../activate")
		const vscode = await import("vscode")
		const { activate } = await import("../extension")

		await activate(mockContext)

		const trackers = mockContext.subscriptions.filter((entry) => entry instanceof WebviewFocusTracker)
		expect(trackers).toHaveLength(1)
		const tracker = trackers[0]
		const outputChannel = vi.mocked(vscode.window.createOutputChannel).mock.results[0].value
		expect(ClineProvider).toHaveBeenCalledExactlyOnceWith(
			mockContext,
			outputChannel,
			"sidebar",
			await ContextProxy.getInstance(mockContext),
			tracker,
		)
		expect(registerCodeActions).toHaveBeenCalledExactlyOnceWith(mockContext, tracker)

		const messages = makeEventEmitter<WebviewMessage>()
		const disposed = makeEventEmitter<void>()
		const provider = ClineProvider.getVisibleInstance()!
		tracker.init(provider, { webview: { onDidReceiveMessage: messages.event }, onDidDispose: disposed.event })
		messages.fire({ type: "webviewDidFocus" })
		expect(tracker.getLastActiveProvider()).toBe(provider)

		// Dispose the exact instance owned by the extension, rather than a separate test tracker.
		tracker.dispose()
		messages.fire({ type: "webviewDidFocus" })
		expect(tracker.getLastActiveProvider()).toBeUndefined()
	})

	test("keeps focus trackers independent across extension activations", async () => {
		vi.resetModules()
		const { WebviewFocusTracker } = await import("../core/webview/WebviewFocusTracker")
		const { registerCodeActions } = await import("../activate")
		const { activate } = await import("../extension")
		const secretChanges = makeEventEmitter<vscode.SecretStorageChangeEvent>()
		const secondContext = makeExtensionContext({
			secrets: {
				get: vi.fn().mockResolvedValue(undefined),
				store: vi.fn().mockResolvedValue(undefined),
				delete: vi.fn().mockResolvedValue(undefined),
				onDidChange: secretChanges.event,
			},
		})

		await activate(mockContext)
		await activate(secondContext)

		const firstTracker = mockContext.subscriptions.find((entry) => entry instanceof WebviewFocusTracker)
		const secondTracker = secondContext.subscriptions.find((entry) => entry instanceof WebviewFocusTracker)
		expect(firstTracker).toBeInstanceOf(WebviewFocusTracker)
		expect(secondTracker).toBeInstanceOf(WebviewFocusTracker)
		expect(secondTracker).not.toBe(firstTracker)
		expect(registerCodeActions).toHaveBeenNthCalledWith(1, mockContext, firstTracker)
		expect(registerCodeActions).toHaveBeenNthCalledWith(2, secondContext, secondTracker)
		firstTracker?.dispose()
		secondTracker?.dispose()
		secretChanges.dispose()
	})

	test("injects a factory instance with this activation's dependencies without reading the sidebar tracker", async () => {
		vi.resetModules()
		const { API } = await import("../extension/api")
		const { openClineInNewTab } = await import("../activate/registerCommands")
		const { ClineProviderFactory } = await import("../core/webview/ClineProviderFactory")
		const { WebviewFocusTracker } = await import("../core/webview/WebviewFocusTracker")
		const { ClineProvider } = await import("../core/webview/ClineProvider")
		const { activate } = await import("../extension")
		const vscode = await import("vscode")
		await activate(mockContext)

		const tracker = mockContext.subscriptions.find((entry) => entry instanceof WebviewFocusTracker)
		const outputChannel = vi.mocked(vscode.window.createOutputChannel).mock.results[0].value
		const sidebar = vi.mocked(ClineProvider).mock.results[0].value
		const providerFactory = vi.mocked(API).mock.calls[0][2]
		expect(providerFactory).toBeInstanceOf(ClineProviderFactory)
		expect(sidebar.webviewFocusTracker).toBeUndefined()
		expect(openClineInNewTab).not.toHaveBeenCalled()
		vi.mocked(openClineInNewTab).mockResolvedValueOnce(sidebar)

		await expect(providerFactory.createInNewTab()).resolves.toBe(sidebar)
		expect(openClineInNewTab).toHaveBeenCalledExactlyOnceWith({
			context: mockContext,
			outputChannel,
			webviewFocusTracker: tracker,
		})
		tracker?.dispose()
	})

	test("initializes the code index scope and registers it for extension cleanup", async () => {
		vi.resetModules()
		const { CodeIndexScope } = await import("../services/code-index/code-index-scope")
		const init = vi.spyOn(CodeIndexScope.prototype, "init")
		const dispose = vi.spyOn(CodeIndexScope.prototype, "dispose")
		try {
			const { activate } = await import("../extension")
			await activate(mockContext)

			const scopes = mockContext.subscriptions.filter((entry) => entry instanceof CodeIndexScope)
			expect(scopes).toHaveLength(1)
			expect(init).toHaveBeenCalledExactlyOnceWith()
			expect(init.mock.contexts[0]).toBe(scopes[0])
			expect(dispose).not.toHaveBeenCalled()
			scopes[0].dispose()
			expect(dispose).toHaveBeenCalledExactlyOnceWith()
		} finally {
			init.mockRestore()
			dispose.mockRestore()
		}
	})

	test("publishes indexing status to matching providers and logs delivery failures", async () => {
		vi.resetModules()
		const { CodeIndexScope } = await import("../services/code-index/code-index-scope")
		const { ClineProvider } = await import("../core/webview/ClineProvider")
		const log = vi.spyOn(console, "error").mockImplementation(() => {})
		const provider = ClineProvider.getVisibleInstance()!
		Object.defineProperty(provider, "workspacePath", { configurable: true, value: "/workspace" })
		const getAll = vi.mocked(ClineProvider.getAllInstances)
		const post = vi.mocked(provider.postMessageToWebview)
		getAll.mockReturnValue([provider, provider])
		post.mockRejectedValueOnce(new Error("delivery failed")).mockResolvedValue(undefined)
		try {
			const { activate } = await import("../extension")
			await activate(mockContext)
			const scope = mockContext.subscriptions.find((entry) => entry instanceof CodeIndexScope)!
			const status = {
				systemStatus: "Standby" as const,
				message: "Ready",
				processedItems: 0,
				totalItems: 0,
				currentItemUnit: "blocks",
				workspacePath: "/workspace",
				workspaceEnabled: true,
				autoEnableDefault: true,
			}
			scope["statusManager"]!["publishStatus"](status)
			await Promise.resolve()
			expect(post).toHaveBeenCalledTimes(2)
			expect(post).toHaveBeenCalledWith({ type: "indexingStatusUpdate", values: status })
			expect(log).toHaveBeenCalledWith(
				"[CodeIndexStatusManager] Failed to publish indexing status:",
				expect.objectContaining({ message: "delivery failed" }),
			)
			scope.dispose()
		} finally {
			log.mockRestore()
			getAll.mockReturnValue([])
			post.mockReset()
			Reflect.deleteProperty(provider, "workspacePath")
		}
	})

	test.each([
		{ workspacePath: "/other-workspace", receivesStatus: false },
		{ workspacePath: "/workspace", receivesStatus: true },
		{ workspacePath: undefined, receivesStatus: true },
		{ workspacePath: "", receivesStatus: true },
	])(
		"routes status for provider workspace=$workspacePath with receivesStatus=$receivesStatus",
		async ({ workspacePath, receivesStatus }) => {
			vi.resetModules()
			const { CodeIndexScope } = await import("../services/code-index/code-index-scope")
			const { ClineProvider } = await import("../core/webview/ClineProvider")
			const provider = ClineProvider.getVisibleInstance()!
			Object.defineProperty(provider, "workspacePath", { configurable: true, value: workspacePath })
			const getAll = vi.mocked(ClineProvider.getAllInstances)
			getAll.mockReturnValue([provider])
			try {
				const { activate } = await import("../extension")
				await activate(mockContext)
				const scope = mockContext.subscriptions.find((entry) => entry instanceof CodeIndexScope)!
				const status = {
					systemStatus: "Indexing" as const,
					message: "Processing confidential.ts",
					processedItems: 1,
					totalItems: 2,
					currentItemUnit: "files",
					workspacePath: "/workspace",
					workspaceEnabled: true,
					autoEnableDefault: true,
				}
				scope["statusManager"]!["publishStatus"](status)
				await Promise.resolve()
				if (receivesStatus) {
					expect(provider.postMessageToWebview).toHaveBeenCalledExactlyOnceWith({
						type: "indexingStatusUpdate",
						values: status,
					})
				} else {
					expect(provider.postMessageToWebview).not.toHaveBeenCalled()
				}
				scope.dispose()
			} finally {
				getAll.mockReturnValue([])
				Reflect.deleteProperty(provider, "workspacePath")
			}
		},
	)

	test.each([new Error("scope initialization failed"), "scope initialization failed"])(
		"continues activation and logs code index scope initialization failure: %s",
		async (error) => {
			vi.resetModules()
			const { CodeIndexScope } = await import("../services/code-index/code-index-scope")
			const init = vi.spyOn(CodeIndexScope.prototype, "init").mockImplementationOnce(() => {
				throw error
			})
			try {
				const { activate } = await import("../extension")
				await expect(activate(mockContext)).resolves.toBeDefined()

				const vscode = await import("vscode")
				const channel = vi.mocked(vscode.window.createOutputChannel).mock.results.at(-1)?.value
				expect(channel?.appendLine).toHaveBeenCalledWith(
					"[CodeIndexScope] Failed to initialize: scope initialization failed",
				)
				expect(mockContext.subscriptions.filter((entry) => entry instanceof CodeIndexScope)).toHaveLength(1)
			} finally {
				init.mockRestore()
			}
		},
	)

	test("registers the Copilot model broadcast against every provider instance and the output channel", async () => {
		vi.resetModules()
		const disposable = { dispose: vi.fn() }
		const registerCopilotModelBroadcast = vi.fn().mockReturnValue(disposable)
		vi.doMock("../services/language-models/copilotModelBroadcast", () => ({ registerCopilotModelBroadcast }))
		try {
			const { ClineProvider } = await import("../core/webview/ClineProvider")
			const vscode = await import("vscode")
			const { activate } = await import("../extension")

			await activate(mockContext)

			expect(registerCopilotModelBroadcast).toHaveBeenCalledTimes(1)
			const { getTargets, log } = registerCopilotModelBroadcast.mock.calls[0][0]

			const instances = [{ id: "first" }, { id: "second" }]
			vi.mocked(ClineProvider.getAllInstances).mockReturnValue(instances as never)
			expect(getTargets()).toBe(instances)

			const outputChannel = vi.mocked(vscode.window.createOutputChannel).mock.results[0].value
			log("copilot broadcast message")
			expect(outputChannel.appendLine).toHaveBeenCalledWith("copilot broadcast message")

			expect(mockContext.subscriptions).toContain(disposable)
		} finally {
			vi.doUnmock("../services/language-models/copilotModelBroadcast")
		}
	})

	test("does not call dotenv.config when optional .env does not exist", async () => {
		vi.resetModules()
		vi.clearAllMocks()

		const fs = await import("fs")
		vi.mocked(fs.existsSync).mockReturnValue(false)

		const dotenv = await import("dotenv")

		const { activate } = await import("../extension")
		await activate(mockContext)

		expect(dotenv.config).not.toHaveBeenCalled()
	})

	test("calls dotenv.config when optional .env exists", async () => {
		vi.resetModules()
		vi.clearAllMocks()

		const fs = await import("fs")
		vi.mocked(fs.existsSync).mockReturnValue(true)

		const dotenv = await import("dotenv")

		const { activate } = await import("../extension")
		await activate(mockContext)

		expect(dotenv.config).toHaveBeenCalledTimes(1)
	})

	test("watches the local model catalog, sends a change to each provider, and stops with the extension", async () => {
		const { activate } = await import("../extension")
		const { ClineProvider } = await import("../core/webview/ClineProvider")
		const postMessageToWebview = vi.fn(async () => {})
		// The catalog listener uses only `postMessageToWebview` of each provider.
		const views = [{ postMessageToWebview }] as unknown as ReturnType<typeof ClineProvider.getAllInstances>
		const getAllInstances = vi.spyOn(ClineProvider, "getAllInstances").mockReturnValue(views)
		try {
			await activate(mockContext)
			expect(watchLocalModels).toHaveBeenCalledOnce()
			const [notify] = watchLocalModels.mock.calls[0]
			notify("catalog")
			expect(postMessageToWebview).toHaveBeenCalledExactlyOnceWith({
				type: "state",
				state: { localModelCatalog: "catalog" },
			})
			expect(mockContext.subscriptions).toContainEqual({ dispose: disposeLocalModels })
		} finally {
			getAllInstances.mockRestore()
		}
	})

	test("activates without initializing inherited services or refreshing public catalogs", async () => {
		const { TelemetryService } = await import("@roo-code/telemetry")
		const { activate } = await import("../extension")

		await expect(activate(mockContext)).resolves.toBeDefined()
		expect(TelemetryService.instance.register).not.toHaveBeenCalled()
		expect(initializeModelCacheRefresh).not.toHaveBeenCalled()
		expect(initZooCodeAuth).not.toHaveBeenCalled()
	})

	describe("deactivate", () => {
		beforeEach(() => {
			vi.resetModules()
		})

		test("disposes every provider before the MCP cleanup, and continues when one fails", async () => {
			const { ClineProvider } = await import("../core/webview/ClineProvider")
			const { McpServerManager } = await import("../services/mcp/McpServerManager")
			const order: string[] = []
			const healthy = { dispose: vi.fn(async () => void order.push("provider")) }
			const failing = { dispose: vi.fn().mockRejectedValue(new Error("dispose failed")) }
			const providers = [failing, healthy] satisfies Pick<InstanceType<typeof ClineProvider>, "dispose">[]
			// The deactivation code calls only `dispose()` on each provider.
			vi.mocked(ClineProvider.getAllInstances).mockReturnValue(
				providers as unknown as ReturnType<typeof ClineProvider.getAllInstances>,
			)
			vi.mocked(McpServerManager.cleanup).mockImplementation(async () => void order.push("mcp"))

			const { activate, deactivate } = await import("../extension")
			await activate(mockContext)

			await expect(deactivate()).resolves.toBeUndefined()

			expect(failing.dispose).toHaveBeenCalledTimes(1)
			expect(healthy.dispose).toHaveBeenCalledTimes(1)
			expect(order).toEqual(["provider", "mcp"])
		})

		test("still runs terminal cleanup when telemetry shutdown rejects", async () => {
			const { TelemetryService } = await import("@roo-code/telemetry")
			const { Terminal } = await import("../integrations/terminal/Terminal")
			const { TerminalRegistry } = await import("../integrations/terminal/TerminalRegistry")
			const { CodeIndexManagerRegistry } = await import("../services/code-index/code-index-manager-registry")

			vi.mocked(TelemetryService.instance.shutdown).mockRejectedValue(new Error("shutdown failed"))
			const setTerminalProfileSpy = vi.spyOn(Terminal, "setTerminalProfile")

			const { activate, deactivate } = await import("../extension")
			await activate(mockContext)

			await expect(deactivate()).resolves.toBeUndefined()

			expect(setTerminalProfileSpy).toHaveBeenCalledWith(undefined)
			expect(TerminalRegistry.cleanup).toHaveBeenCalledTimes(1)
			expect(CodeIndexManagerRegistry.disposeAll).toHaveBeenCalledTimes(1)

			setTerminalProfileSpy.mockRestore()
		})

		// Review finding: every other TelemetryService call site touched by this PR checks
		// hasInstance() first; deactivate()'s shutdown call didn't. Not a crash today (the mock
		// always resolves), but TelemetryService.instance throws for real if no instance exists,
		// so the guard keeps this call site consistent with the rest of the file.
		test("does not touch TelemetryService.instance when no instance exists", async () => {
			const { TelemetryService } = await import("@roo-code/telemetry")
			const { Terminal } = await import("../integrations/terminal/Terminal")
			const { TerminalRegistry } = await import("../integrations/terminal/TerminalRegistry")
			const { CodeIndexManagerRegistry } = await import("../services/code-index/code-index-manager-registry")

			const setTerminalProfileSpy = vi.spyOn(Terminal, "setTerminalProfile")

			const { activate, deactivate } = await import("../extension")
			await activate(mockContext)

			// Flip to false only after activate() completes, so this only exercises
			// deactivate()'s own guard rather than any hasInstance() check during activation.
			vi.mocked(TelemetryService.hasInstance).mockReturnValue(false)

			// Model the real singleton failure mode: TelemetryService.instance throws when no
			// instance exists. If deactivate()'s hasInstance() guard were ever removed, this
			// throw would surface instead of the assertion below silently passing regardless.
			const instanceGetterSpy = vi.spyOn(TelemetryService, "instance", "get").mockImplementation(() => {
				throw new Error("TelemetryService not initialized")
			})

			await expect(deactivate()).resolves.toBeUndefined()

			expect(instanceGetterSpy).not.toHaveBeenCalled()
			expect(mockTelemetryServiceInstance.shutdown).not.toHaveBeenCalled()
			expect(setTerminalProfileSpy).toHaveBeenCalledWith(undefined)
			expect(TerminalRegistry.cleanup).toHaveBeenCalledTimes(1)
			expect(CodeIndexManagerRegistry.disposeAll).toHaveBeenCalledTimes(1)

			instanceGetterSpy.mockRestore()
			setTerminalProfileSpy.mockRestore()
		})
	})
})
