import { Task } from "../Task"

function buildTask() {
	const task = Object.create(Task.prototype) as Task
	task.terminalProcesses = new Map()
	return task
}

function stubProcess(executionId?: string, isInBackground = false) {
	return { continue: vi.fn(), abort: vi.fn(), executionId, isInBackground }
}

describe("Task.handleTerminalOperation", () => {
	it.each([
		["continue", "abort"],
		["abort", "continue"],
	] as const)("%s reaches every running terminal process exactly once", async (operation, other) => {
		const task = buildTask()
		const first = stubProcess()
		const second = stubProcess()
		task.terminalProcesses.set("call_a", first as never)
		task.terminalProcesses.set("call_b", second as never)

		await task.handleTerminalOperation(operation)

		expect(first[operation]).toHaveBeenCalledTimes(1)
		expect(second[operation]).toHaveBeenCalledTimes(1)
		expect(first[other]).not.toHaveBeenCalled()
		expect(second[other]).not.toHaveBeenCalled()
	})

	it.each([
		["the selected command", "background", [0, 1]],
		["only the commands that the task waits for", undefined, [1, 0]],
	] as const)("abort stops %s", async (_name, executionId, [foregroundCalls, backgroundCalls]) => {
		const task = buildTask()
		const foreground = stubProcess("foreground")
		const background = stubProcess("background", true)
		task.terminalProcesses.set("call_a", foreground as never)
		task.terminalProcesses.set("call_b", background as never)

		await task.handleTerminalOperation("abort", executionId)

		expect(foreground.abort).toHaveBeenCalledTimes(foregroundCalls)
		expect(background.abort).toHaveBeenCalledTimes(backgroundCalls)
	})

	it.each(["continue", "abort"] as const)(
		"%s does nothing when no terminal process is running",
		async (operation) => {
			await expect(buildTask().handleTerminalOperation(operation)).resolves.toBeUndefined()
		},
	)
})
