import tools from "../locales/en/tools.json"

describe("tools:missingToolParameter messages", () => {
	it("keeps all interpolation placeholders", () => {
		for (const placeholder of ["{{toolName}}", "{{paramName}}"]) {
			expect(tools.missingToolParameter).toContain(placeholder)
			expect(tools.missingToolParameterWithPath).toContain(placeholder)
		}
		expect(tools.missingToolParameterWithPath).toContain("{{relPath}}")
	})

	it("brands the messages as Dory Code, not Zoo or Roo", () => {
		for (const message of [tools.missingToolParameter, tools.missingToolParameterWithPath]) {
			expect(message).toContain("Dory Code")
			expect(message).not.toMatch(/Zoo|Roo/)
		}
	})
})
