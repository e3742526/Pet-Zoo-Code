// npx vitest run core/agent-engines/__tests__/checkoutWriter.spec.ts

import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

import { CheckoutReservedError, claimAgentCheckout } from "../checkoutWriter"

const { computer } = vi.hoisted(() => ({ computer: { name: "first-name.local" } }))
vi.mock("node:os", async (importOriginal) => ({
	...(await importOriginal<typeof import("node:os")>()),
	hostname: () => computer.name,
}))

const setProcessorType = (value: string) => Object.defineProperty(process, "arch", { value })

const reservedFolder = async (root: string) => {
	const error: unknown = await claimAgentCheckout(root).catch((reason: unknown) => reason)
	if (!(error instanceof CheckoutReservedError)) throw new Error("The checkout was not reserved.")
	return error.message.slice(error.message.lastIndexOf(": ") + 2)
}

describe("claimAgentCheckout", () => {
	const processorType = process.arch
	let directory: string
	let root: string

	beforeEach(async () => {
		directory = await mkdtemp(path.join(tmpdir(), "dory-checkout-writer-"))
		root = path.join(directory, "checkout")
		// Reservations stay in the folder that afterEach deletes.
		vi.stubEnv("TMPDIR", directory)
	})

	afterEach(async () => {
		vi.unstubAllEnvs()
		computer.name = "first-name.local"
		setProcessorType(processorType)
		await rm(directory, { recursive: true, force: true })
	})

	it("lets the next agent start after a release", async () => {
		const release = await claimAgentCheckout(root)
		await expect(claimAgentCheckout(root)).rejects.toBeInstanceOf(CheckoutReservedError)
		await release()

		await expect(claimAgentCheckout(root)).resolves.toBeTypeOf("function")
	})

	it("names the folder that the user must delete after a crash", async () => {
		// A crash keeps the reservation, because nothing calls the release function.
		await claimAgentCheckout(root)

		const folder = await reservedFolder(root)
		expect(JSON.parse(await readFile(path.join(folder, "owner.json"), "utf8"))).toMatchObject({ checkout: root })

		await rm(folder, { recursive: true })
		await expect(claimAgentCheckout(root)).resolves.toBeTypeOf("function")
	})

	it.each([
		["network name", () => (computer.name = "second-name.local")],
		["processor type", () => setProcessorType("other")],
	])("keeps the reservation if the next extension host has a different %s", async (_name, change) => {
		await claimAgentCheckout(root)

		change()
		vi.resetModules()
		const nextHost = await import("../checkoutWriter")

		await expect(nextHost.claimAgentCheckout(root)).rejects.toThrow("Another agent may still be active")
		await expect(nextHost.claimAgentCheckout(`${root}-other`)).resolves.toBeTypeOf("function")
	})
})
