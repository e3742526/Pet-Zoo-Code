// npx vitest run core/agent-engines/__tests__/process.spec.ts

import { homedir } from "node:os"

import { executionHost, fingerprint, isExecutionHost } from "../process"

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
