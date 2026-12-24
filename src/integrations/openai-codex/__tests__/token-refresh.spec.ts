// npx vitest run integrations/openai-codex/__tests__/token-refresh.spec.ts

import type { MockInstance } from "vitest"
import type { ExtensionContext } from "vscode"

import { OpenAiCodexOAuthManager, type OpenAiCodexCredentials } from "../oauth"

const KEY = "openai-codex-oauth-credentials"
const HOUR = 3_600_000

const credentials = (name: string, expires = Date.now() + HOUR): OpenAiCodexCredentials => ({
	type: "openai-codex",
	access_token: name,
	refresh_token: `${name}-refresh`,
	expires,
})

const tokenResponse = (name: string) =>
	new Response(JSON.stringify({ access_token: name, refresh_token: `${name}-refresh`, expires_in: 3600 }))

const invalidGrant = () => new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 })

describe("OpenAiCodexOAuthManager token refresh", () => {
	let values: Map<string, string>
	let manager: OpenAiCodexOAuthManager
	let fetchSpy: MockInstance<typeof fetch>

	const stored = () => {
		const text = values.get(KEY)
		return text === undefined ? undefined : (JSON.parse(text) as OpenAiCodexCredentials).access_token
	}
	const storeFromOtherWindow = (name: string, expires?: number) =>
		values.set(KEY, JSON.stringify(credentials(name, expires)))

	beforeEach(async () => {
		vi.spyOn(console, "error").mockImplementation(() => {})
		fetchSpy = vi.spyOn(globalThis, "fetch")
		values = new Map()
		storeFromOtherWindow("old", 0)
		manager = new OpenAiCodexOAuthManager()
		// The double has only the secret storage that the manager uses.
		const context = {
			secrets: {
				get: async (key: string) => values.get(key),
				store: async (key: string, value: string) => void values.set(key, value),
				delete: async (key: string) => void values.delete(key),
			},
		} as unknown as ExtensionContext
		manager.initialize(context, () => {})
		await manager.loadCredentials()
	})

	afterEach(() => {
		vi.restoreAllMocks()
	})

	const holdRefresh = async () => {
		let respond!: (response: Response) => void
		fetchSpy.mockReturnValueOnce(new Promise<Response>((resolve) => (respond = resolve)))
		const token = manager.getAccessToken()
		await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledOnce())
		return { respond, token }
	}

	it("shares one refresh between concurrent callers and stores the result", async () => {
		fetchSpy.mockResolvedValueOnce(tokenResponse("new"))

		expect(await Promise.all([manager.getAccessToken(), manager.forceRefreshAccessToken()])).toEqual(["new", "new"])

		expect(fetchSpy).toHaveBeenCalledOnce()
		expect(stored()).toBe("new")
	})

	it("does not restore credentials after a sign-out during the refresh", async () => {
		const { respond, token } = await holdRefresh()
		const signOut = manager.clearCredentials()
		respond(tokenResponse("late"))

		expect(await token).toBeNull()
		await signOut
		expect(stored()).toBeUndefined()
		expect(await manager.getAccessToken()).toBeNull()
	})

	it.each([
		["succeeds", () => tokenResponse("late")],
		["is rejected", invalidGrant],
	])("keeps a new sign-in when the earlier refresh %s", async (_name, response) => {
		const { respond, token } = await holdRefresh()
		const signIn = manager.saveCredentials(credentials("signed-in"))
		respond(response())

		expect(await token).toBeNull()
		await signIn
		expect(stored()).toBe("signed-in")
		expect(await manager.getAccessToken()).toBe("signed-in")
	})

	it.each([
		["an expired token", () => manager.getAccessToken()],
		["a rejected token", () => manager.forceRefreshAccessToken()],
	])("uses the credentials from another window for %s", async (_name, getToken) => {
		storeFromOtherWindow("other")

		expect(await getToken()).toBe("other")
		expect(fetchSpy).not.toHaveBeenCalled()
	})

	it("keeps the credentials that another window stores during a rejected refresh", async () => {
		const { respond, token } = await holdRefresh()
		storeFromOtherWindow("other")
		respond(invalidGrant())

		expect(await token).toBe("other")
		expect(stored()).toBe("other")
	})

	it("does not store new credentials after a sign-out in another window", async () => {
		values.delete(KEY)

		expect(await manager.getAccessToken()).toBeNull()
		expect(fetchSpy).not.toHaveBeenCalled()
		expect(stored()).toBeUndefined()
	})

	it("clears the credentials when the server rejects the only refresh token", async () => {
		fetchSpy.mockResolvedValueOnce(invalidGrant())

		expect(await manager.getAccessToken()).toBeNull()
		expect(stored()).toBeUndefined()
	})

	it("uses a token that has not expired after a temporary refresh failure", async () => {
		await manager.saveCredentials(credentials("old", Date.now() + 60_000))
		fetchSpy.mockImplementation(async () => new Response("unavailable", { status: 503 }))

		expect(await manager.getAccessToken()).toBe("old")
		expect(await manager.forceRefreshAccessToken()).toBeNull()
		expect(fetchSpy).toHaveBeenCalledTimes(2)
	})

	it("does not use a token that has not expired after the server revokes the sign-in", async () => {
		await manager.saveCredentials(credentials("old", Date.now() + 60_000))
		fetchSpy.mockResolvedValueOnce(invalidGrant())

		expect(await manager.getAccessToken()).toBeNull()
		expect(stored()).toBeUndefined()
	})

	it("keeps the credentials after a temporary failure", async () => {
		fetchSpy.mockResolvedValueOnce(new Response("unavailable", { status: 503 }))

		expect(await manager.getAccessToken()).toBeNull()
		expect(stored()).toBe("old")
	})
})
