import { Command } from "commander"
import { run } from "@/commands/index.js"

vi.mock("@/commands/index.js", () => ({ run: vi.fn() }))

// Capture the configured root without parsing Vitest's own arguments.
async function rootCommand() {
	vi.resetModules()
	const parse = vi.spyOn(Command.prototype, "parse").mockReturnThis()
	try {
		await import("../index.js")
		const root = parse.mock.contexts[0]
		if (!(root instanceof Command)) throw new Error("The CLI did not initialize its root command")
		return root.exitOverride().configureOutput({ writeErr: () => {} })
	} finally {
		parse.mockRestore()
	}
}

describe("CLI approval options", () => {
	beforeEach(() => vi.clearAllMocks())

	it.each(["--require-approval", "--enable-custom-tools", "--print"])(
		"refuses a misplaced %s without starting a task",
		async (option) => {
			const program = await rootCommand()
			await expect(program.parseAsync(["hello", option], { from: "user" })).rejects.toMatchObject({
				code: "commander.excessArguments",
			})
			expect(run).not.toHaveBeenCalled()
		},
	)

	it("accepts options before the prompt", async () => {
		const program = await rootCommand()
		await program.parseAsync(["--enable-custom-tools", "--require-approval", "hello world"], { from: "user" })
		expect(run).toHaveBeenCalledWith(
			"hello world",
			expect.objectContaining({ requireApproval: true, enableCustomTools: true }),
			program,
		)
	})
})
