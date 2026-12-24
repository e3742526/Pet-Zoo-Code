import type { AddressInfo } from "net"
import nock from "nock"

import { allowNetConnect } from "../../../vitest.setup"
import { OPENAI_CODEX_OAUTH_CONFIG, OpenAiCodexOAuthManager } from "../oauth"

describe("OpenAI Codex OAuth callback server", () => {
	const originalPort = OPENAI_CODEX_OAUTH_CONFIG.callbackPort

	beforeEach(() => {
		// Use any free port so the test does not depend on port 1455.
		Reflect.set(OPENAI_CODEX_OAUTH_CONFIG, "callbackPort", 0)
		allowNetConnect(/(::1|127\.0\.0\.1)/)
	})

	afterEach(() => {
		Reflect.set(OPENAI_CODEX_OAUTH_CONFIG, "callbackPort", originalPort)
		nock.disableNetConnect()
	})

	const startServer = async () => {
		const manager = new OpenAiCodexOAuthManager()
		const authorizationUrl = new URL(manager.startAuthorizationFlow())
		const outcome = manager.waitForCallback().catch((error: unknown) => error)

		const server = await vi.waitFor(() => {
			const current = manager["pendingAuth"]?.server
			if (!current) throw new Error("Server is not listening yet")
			return current
		})
		const { address, port } = server.address() as AddressInfo
		const host = address === "::1" ? "[::1]" : address
		return {
			address,
			outcome,
			state: authorizationUrl.searchParams.get("state") ?? "",
			request: (parameters: Record<string, string>) =>
				fetch(`http://${host}:${port}/auth/callback?${new URLSearchParams(parameters)}`),
		}
	}

	it("listens on loopback only and returns echoed errors as plain text", async () => {
		const { address, outcome, request, state } = await startServer()
		expect(["127.0.0.1", "::1"]).toContain(address)

		const response = await request({ error: "<script>1</script>", state })

		expect(response.status).toBe(400)
		expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8")
		expect(response.headers.get("x-content-type-options")).toBe("nosniff")
		expect(await outcome).toEqual(new Error("OAuth error: <script>1</script>"))
	})

	it.each([
		["an error without a state", { error: "access_denied" }],
		["a code with a different state", { code: "code", state: "other" }],
	])("refuses %s and continues to wait for the correct callback", async (_name, parameters) => {
		const { outcome, request, state } = await startServer()

		const refused = await request(parameters)
		expect(refused.status).toBe(400)
		expect(await refused.text()).toContain("State mismatch")

		await request({ error: "from-the-server", state })
		expect(await outcome).toEqual(new Error("OAuth error: from-the-server"))
	})
})
