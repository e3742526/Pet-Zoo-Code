import { isMcpToolAlwaysAllowed } from "../mcp"

describe("MCP server approval", () => {
	it.each([true, false])("uses the project grant in either discovery order (grant %s)", (allow) => {
		const call = { type: "use_mcp_tool", serverName: "same", toolName: "read" }
		const common = { name: "same", config: "{}", status: "connected" as const }
		const project = { ...common, source: "project" as const, tools: [{ name: "read", alwaysAllow: allow }] }
		const global = { ...common, source: "global" as const, tools: [{ name: "read", alwaysAllow: !allow }] }
		expect(isMcpToolAlwaysAllowed(call, [global, project])).toBe(allow)
		expect(isMcpToolAlwaysAllowed(call, [project, global])).toBe(allow)
		expect(isMcpToolAlwaysAllowed(call, [global, { ...project, disabled: true }])).toBe(false)
		expect(isMcpToolAlwaysAllowed(call, [global])).toBe(!allow)
	})
})
