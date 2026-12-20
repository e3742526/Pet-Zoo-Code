import type { SecretStorage } from "vscode"

import { GLOBAL_SECRET_KEYS, SECRET_STATE_KEYS, providerIdentifiers } from "@roo-code/types"

import { makeEventEmitter, makeExtensionContext } from "../../../test-utils/vscode"
import { ContextProxy } from "../ContextProxy"
import { ProviderSettingsManager } from "../ProviderSettingsManager"

// Profile activation reads the saved configuration without constructing a live provider.
vi.mock("../../../api", () => ({ buildApiHandler: vi.fn() }))

function localSecrets(initial: Record<string, string> = {}) {
	const values = new Map(Object.entries(initial))
	const secrets = {
		keys: vi.fn(async () => [...values.keys()]),
		get: vi.fn(async (key: string) => values.get(key)),
		store: vi.fn(async (key: string, value: string) => {
			values.set(key, value)
		}),
		delete: vi.fn(async (key: string) => {
			values.delete(key)
		}),
		onDidChange: makeEventEmitter<{ key: string }>().event,
	} satisfies SecretStorage & { keys(): Promise<string[]> }

	const context = makeExtensionContext({ secrets })
	const proxy = new ContextProxy(context)
	return { context, proxy, values, secrets }
}

describe("ContextProxy secret loading", () => {
	it.each([undefined, "second"])("uses only the selected MiMo profile's key (%s)", async (secondKey) => {
		const { context, proxy, values } = localSecrets({ apiKey: "unrelated" })
		const profiles = new ProviderSettingsManager(context)
		await profiles.initialize()
		await profiles.saveConfig("A", {
			apiProvider: providerIdentifiers.mimo,
			mimoApiKey: "first",
			mimoBaseUrl: "https://api.xiaomimimo.com/v1",
		})
		await profiles.saveConfig("B", {
			apiProvider: providerIdentifiers.mimo,
			...(secondKey && { mimoApiKey: secondKey }),
			mimoBaseUrl: "https://token-plan-sgp.xiaomimimo.com/v1",
		})
		const activate = async (name: string) => {
			const { name: _name, id: _id, ...settings } = await profiles.activateProfile({ name })
			await proxy.setProviderSettings(settings)
		}
		await proxy.initialize()
		await activate("A")
		await activate("B")

		expect(proxy.getProviderSettings().mimoBaseUrl).toBe("https://token-plan-sgp.xiaomimimo.com/v1")
		expect(proxy.getProviderSettings().mimoApiKey).toBe(secondKey)
		expect(values.get("apiKey")).toBe("unrelated")
		const reopened = new ContextProxy(context)
		await reopened.initialize()
		expect(reopened.getSecret("mimoApiKey")).toBe(secondKey)

		await activate("A")
		expect(proxy.getProviderSettings().mimoApiKey).toBe("first")
	})

	it.each([undefined, "second"])(
		"retains the previous MiMo endpoint if the key change fails (%s)",
		async (newKey) => {
			const { proxy, secrets } = localSecrets({ mimoApiKey: "first" })
			await proxy.initialize()
			await proxy.setValue("mimoBaseUrl", "https://api.xiaomimimo.com/v1")
			const operation = newKey === undefined ? secrets.delete : secrets.store
			operation.mockRejectedValueOnce(new Error("Locked"))
			await expect(
				proxy.setProviderSettings({
					apiProvider: providerIdentifiers.mimo,
					mimoBaseUrl: "https://token-plan-sgp.xiaomimimo.com/v1",
					...(newKey && { mimoApiKey: newKey }),
				}),
			).rejects.toThrow()
			expect(proxy.getProviderSettings().mimoBaseUrl).toBe("https://api.xiaomimimo.com/v1")
			expect(proxy.getSecret("mimoApiKey")).toBe("first")
		},
	)

	it("preserves the only recoverable copy if switching after a failed migration", async () => {
		const { context, proxy, secrets } = localSecrets()
		vi.mocked(context.globalState.get).mockImplementation((key) => (key === "mimoApiKey" ? "legacy" : undefined))
		secrets.store.mockRejectedValueOnce(new Error("Locked"))
		const log = vi.spyOn(console, "error").mockImplementation(() => {})
		try {
			await proxy.initialize()
			await expect(proxy.setProviderSettings({ apiProvider: providerIdentifiers.mimo })).rejects.toThrow(
				"Cannot switch MiMo profiles",
			)
			expect(context.globalState.update).not.toHaveBeenCalledWith("mimoApiKey", undefined)
			expect(secrets.delete).not.toHaveBeenCalled()
			const reopened = new ContextProxy(context)
			await reopened.initialize()
			expect(reopened.getSecret("mimoApiKey")).toBe("legacy")
		} finally {
			log.mockRestore()
		}
	})

	it("keeps a newer MiMo key saved during legacy cleanup", async () => {
		const { context, proxy, values } = localSecrets({ mimoApiKey: "first" })
		await proxy.initialize()
		vi.mocked(context.globalState.get).mockReturnValueOnce("legacy")
		let finishCleanup: () => void = () => {}
		vi.mocked(context.globalState.update).mockImplementationOnce(
			() => new Promise<void>((resolve) => (finishCleanup = resolve)),
		)
		const removing = proxy.setValue("mimoApiKey", undefined)
		await proxy.setValue("mimoApiKey", "newer")
		finishCleanup()
		await removing
		expect(proxy.getSecret("mimoApiKey")).toBe("newer")
		expect(values.get("mimoApiKey")).toBe("newer")
	})

	it.each(["delete", "reset"])("requires legacy cleanup before MiMo %s and retries safely", async (action) => {
		const { context, proxy, values } = localSecrets({ mimoApiKey: "current" })
		let legacy: string | undefined = "legacy"
		let blocked = true
		// Some Mementos update their in-memory view even on a failed write.
		let memory: string | undefined = legacy
		vi.mocked(context.globalState.get).mockImplementation((key) => (key === "mimoApiKey" ? memory : undefined))
		vi.mocked(context.globalState.update).mockImplementation(async (key, value) => {
			if (key !== "mimoApiKey") return
			if (value === undefined) memory = undefined
			if (blocked) throw new Error("Cleanup failed")
			if (value === undefined) legacy = undefined
		})
		const log = vi.spyOn(console, "error").mockImplementation(() => {})
		try {
			await proxy.initialize()
			const clear = () => (action === "delete" ? proxy.setValue("mimoApiKey", undefined) : proxy.resetAllState())
			await expect(clear()).rejects.toThrow("Cleanup failed")
			expect(values.get("mimoApiKey")).toBe("current")
			expect(proxy.getSecret("mimoApiKey")).toBe("current")
			blocked = false
			await clear()
			const reopened = new ContextProxy(context)
			await reopened.initialize()
			expect(legacy).toBeUndefined()
			expect(reopened.getSecret("mimoApiKey")).toBeUndefined()
		} finally {
			log.mockRestore()
		}
	})

	it("skips reads for an empty set of managed keys", async () => {
		const { proxy, secrets } = localSecrets({ "unrelated-profile-store": "fixture-profile" })

		await proxy.initialize()

		expect(secrets.keys).toHaveBeenCalledOnce()
		expect(secrets.get).not.toHaveBeenCalled()
		expect(proxy.isInitialized).toBe(true)
		expect(proxy.getSecret("apiKey")).toBeUndefined()
	})

	it("loads saved provider and global secrets from their existing keys", async () => {
		const { proxy, secrets } = localSecrets({
			ollamaApiKey: "fixture-local",
			openRouterImageApiKey: "fixture-image",
			"unrelated-profile-store": "fixture-profile",
		})

		await proxy.initialize()

		expect(secrets.get.mock.calls).toEqual([["ollamaApiKey"], ["openRouterImageApiKey"]])
		expect(proxy.getProviderSettings().ollamaApiKey).toBe("fixture-local")
		expect(proxy.getSecret("openRouterImageApiKey")).toBe("fixture-image")
		expect(secrets.store).not.toHaveBeenCalled()
	})

	it("uses direct reads if the storage implementation cannot list keys", async () => {
		const { proxy, secrets } = localSecrets({ openAiApiKey: "fixture-provider" })
		secrets.keys.mockRejectedValueOnce(new Error("Key listing unavailable"))

		await proxy.initialize()

		expect(secrets.get).toHaveBeenCalledTimes(SECRET_STATE_KEYS.length + GLOBAL_SECRET_KEYS.length)
		expect(proxy.getSecret("openAiApiKey")).toBe("fixture-provider")
	})

	it("refreshes newly stored keys and clears a previously cached key after deletion", async () => {
		const { proxy, values, secrets } = localSecrets({ openAiApiKey: "removed", apiKey: "" })
		await proxy.initialize()
		values.delete("openAiApiKey")
		values.delete("apiKey")
		values.set("ollamaApiKey", "fixture-new")
		secrets.get.mockClear()

		await proxy.refreshSecrets()

		expect(secrets.get.mock.calls).toEqual([["apiKey"], ["openAiApiKey"], ["ollamaApiKey"]])
		expect(proxy.getSecret("openAiApiKey")).toBeUndefined()
		expect(proxy.getSecret("apiKey")).toBeUndefined()
		expect(proxy.getSecret("ollamaApiKey")).toBe("fixture-new")
	})

	it("keeps a newer write made while listing keys", async () => {
		const { proxy, secrets } = localSecrets({ ollamaApiKey: "fixture-old" })
		await proxy.initialize()
		secrets.get.mockClear()

		let finishListing: (keys: string[]) => void = () => {}
		secrets.keys.mockImplementationOnce(() => new Promise((resolve) => (finishListing = resolve)))
		const refreshing = proxy.refreshSecrets()
		await proxy.storeSecret("ollamaApiKey", "fixture-new")
		finishListing(["ollamaApiKey"])
		await refreshing

		expect(proxy.getSecret("ollamaApiKey")).toBe("fixture-new")
		expect(secrets.get).not.toHaveBeenCalled()
	})
})
