// pnpm --filter @roo-code/cli test src/agent/__tests__/prompt-manager.test.ts

import { PassThrough } from "stream"

import { PromptManager } from "../prompt-manager.js"

function createPromptManager() {
	// PassThrough streams stand in for the terminal. readline needs only the stream methods they provide.
	const stdin = new PassThrough() as unknown as NodeJS.ReadStream
	const stdout = new PassThrough() as unknown as NodeJS.WriteStream
	const onBeforePrompt = vi.fn()
	const onAfterPrompt = vi.fn()
	const promptManager = new PromptManager({ stdin, stdout, onBeforePrompt, onAfterPrompt })
	return { promptManager, stdin, onAfterPrompt }
}

describe("PromptManager.promptWithTimeout", () => {
	const never = 60_000

	it.each([
		["one chunk", ["my answer\n"]],
		["one chunk with a carriage return", ["my answer\r\n"]],
		["single characters", [..."my answer", "\r"]],
		["a chunk with a deleted character", ["my answers\x7f\n"]],
	])("resolves with an answer that arrives as %s", async (_label, chunks) => {
		const { promptManager, stdin, onAfterPrompt } = createPromptManager()

		const result = promptManager.promptWithTimeout("Question: ", never, "default")
		for (const chunk of chunks) stdin.push(chunk)

		await expect(result).resolves.toEqual({ value: "my answer", timedOut: false, cancelled: false })
		expect(onAfterPrompt).toHaveBeenCalledTimes(1)
	})

	it("keeps the text after the first line for the next prompt", async () => {
		const { promptManager, stdin } = createPromptManager()

		const first = promptManager.promptWithTimeout("First: ", never, "default")
		stdin.push("one\r\ntwo\n")
		expect((await first).value).toBe("one")

		expect((await promptManager.promptWithTimeout("Second: ", never, "default")).value).toBe("two")
	})

	it.each([
		["the typed text", "partial", { value: "partial", timedOut: false, cancelled: false }],
		["the default without text", "", { value: "default", timedOut: false, cancelled: true }],
	])("uses %s when input ends", async (_label, text, expected) => {
		const { promptManager, stdin } = createPromptManager()

		const result = promptManager.promptWithTimeout("Question: ", never, "default")
		if (text) stdin.push(text)
		stdin.push(null)

		await expect(result).resolves.toEqual(expected)
	})

	it("uses the default after the timeout", async () => {
		const { promptManager } = createPromptManager()

		await expect(promptManager.promptWithTimeout("Question: ", 5, "default")).resolves.toEqual({
			value: "default",
			timedOut: true,
			cancelled: false,
		})
	})
})

describe("PromptManager.promptForInput", () => {
	it("resolves with the answer and restores output once", async () => {
		const { promptManager, stdin, onAfterPrompt } = createPromptManager()

		const answer = promptManager.promptForInput("Question: ")
		stdin.write("yes\n")

		await expect(answer).resolves.toBe("yes")
		expect(onAfterPrompt).toHaveBeenCalledTimes(1)
		expect(promptManager.isActive()).toBe(false)
	})

	it("rejects when input ends before an answer", async () => {
		const { promptManager, stdin, onAfterPrompt } = createPromptManager()

		const answer = promptManager.promptForInput("Question: ")
		stdin.end()

		await expect(answer).rejects.toThrow("Input closed before an answer was given")
		expect(onAfterPrompt).toHaveBeenCalledTimes(1)
		expect(promptManager.isActive()).toBe(false)
	})
})
