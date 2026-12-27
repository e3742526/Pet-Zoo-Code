// npx vitest run core/agent-engines/__tests__/process.spec.ts

import { homedir } from "node:os"

import { executionHost, fingerprint, isExecutionHost, runtimeVersion } from "../process"

const { computer } = vi.hoisted(() => ({ computer: { name: "first-name.local" } }))
vi.mock("node:os", async (importOriginal) => ({
	...(await importOriginal<typeof import("node:os")>()),
	hostname: () => computer.name,
}))

const earlierId = (name: string) => fingerprint(name, process.platform, process.arch, homedir())

describe("isExecutionHost", () => {
	beforeEach(() => {
		computer.name = "first-name.local"
	})

	it("accepts a saved ID after the network name changes", async () => {
		computer.name = "second-name.local"
		vi.resetModules()
		const nextHost = await import("../process")

		expect(nextHost.isExecutionHost(executionHost)).toBe(true)
	})

	it("accepts an ID from an earlier version only while the network name is the same", () => {
		const saved = earlierId("first-name.local")
		expect(isExecutionHost(saved)).toBe(true)

		computer.name = "second-name.local"
		expect(isExecutionHost(saved)).toBe(false)
	})

	it("rejects the ID of another user", () => {
		expect(isExecutionHost(fingerprint(`${homedir()}-other`))).toBe(false)
	})
})

describe("native CLI releases", () => {
	it.each([
		["codex", "codex-cli 0.180.0", "0.180.0"],
		["codex", "codex-cli 0.180.1", "0.180.1"],
		["claude", "2.1.358 (Claude Code)", "2.1.358"],
		["claude", "2.1.360 (Claude Code)", "2.1.360"],
	] as const)("binds %s to the detected version in %s", (name, output, version) => {
		expect(runtimeVersion(name, output)).toBe(version)
	})

	it.each([
		["codex", "codex-cli 0.180.0-alpha.1"],
		["codex", "codex-cli 0.179.0"],
		["codex", "codex-cli 0.181.0"],
		["codex", "another-tool 0.180.0"],
		["claude", "2.1.283 (Claude Code)"],
		["claude", "2.2.0 (Claude Code)"],
		["claude", "2.1.358 (Claude Code) extra"],
	] as const)("rejects an unsupported %s build %s", (name, output) => {
		expect(() => runtimeVersion(name, output)).toThrow(/extension host PATH/)
	})
})
