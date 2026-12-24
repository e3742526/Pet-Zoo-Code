import { approvalText } from "../runtime"

describe("approvalText", () => {
	it("shows all of a long command", () => {
		const command = `cat > file <<'EOF'\n${"line\n".repeat(2_000)}EOF\nrm -rf build`

		expect(approvalText(command)).toBe(command)
	})

	it("tells the user first when a part of the command is not visible", () => {
		const text = approvalText(`${"x".repeat(32_000)}; rm -rf ~`)

		expect(text).toMatch(/^\[This prompt does not show the last 10 characters\./)
		expect(text).not.toContain("rm -rf")
	})

	it("hides credentials", () => {
		expect(approvalText("API_TOKEN=abcdef123456 deploy")).toBe("API_TOKEN=[REDACTED] deploy")
	})
})
