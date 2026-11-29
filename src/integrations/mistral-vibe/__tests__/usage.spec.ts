import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"

import { fetchMistralVibeUsage } from "../usage"

describe.skipIf(process.platform === "win32")("fetchMistralVibeUsage", () => {
	it.each([
		{
			budget: { usagePercentage: 25.5, resetAt: "2026-12-01T00:00:00Z", paygEnabled: true },
			expected: { usedPercent: 25.5, resetsAt: Date.UTC(2026, 11, 1), payAsYouGo: true },
		},
		{ budget: null, expected: undefined },
	])("reads the budget from Vibe's app-server account result ($budget)", async ({ budget, expected }) => {
		const home = await fs.mkdtemp(path.join(os.tmpdir(), "zoo-vibe-test-"))
		vi.stubEnv("VIBE_HOME", home)
		vi.stubEnv("MISTRAL_API_KEY", "parent-key")
		try {
			const cli = path.join(home, "vibe")
			await fs.writeFile(cli, "", { mode: 0o700 })
			await fs.writeFile(path.join(home, "config.toml"), 'console_base_url = "https://tenant.example"\n')
			await fs.writeFile(
				path.join(home, "vibe-app-server"),
				`#!${process.execPath}
const assert = require("node:assert/strict")
const { readFileSync } = require("node:fs")
const { createInterface } = require("node:readline")
const expected = ["initialize", "initialized", "session/start", "account/read"]
assert.equal(process.env.MISTRAL_API_KEY, undefined)
assert.notEqual(process.env.VIBE_HOME, ${JSON.stringify(home)})
assert(readFileSync(process.env.VIBE_HOME + "/config.toml", "utf8").includes('console_base_url = "https://tenant.example"'))
createInterface({ input: process.stdin }).on("line", (line) => {
	const { jsonrpc, id, method, params } = JSON.parse(line)
	assert.equal(jsonrpc, "2.0")
	assert.equal(method, expected.shift())
	if (method === "initialized") return
	if (method === "session/start") {
		assert.equal(params.kind, "ephemeral")
		assert.equal(params.firstTurn, undefined)
	}
	if (method === "account/read") assert.deepEqual(params, { sessionId: "test-session" })
	const result = method === "session/start" ? { state: { session: { id: "test-session" } } }
		: method === "account/read" ? { account: { budget: ${JSON.stringify(budget)} } } : {}
	process.stdout.write(JSON.stringify({ jsonrpc, id, result }) + "\\n")
})
`,
				{ mode: 0o700 },
			)
			expect(await fetchMistralVibeUsage(cli)).toEqual(expected)
		} finally {
			vi.unstubAllEnvs()
			await fs.rm(home, { recursive: true, force: true })
		}
	})
})
