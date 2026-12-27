import type { McpServerUse, McpServer, McpTool } from "@roo-code/types"

// Match the hub's project-first lookup even when the host list is in discovery order.
export function resolveMcpServer(servers: McpServer[], name: string): McpServer | undefined {
	return (
		servers.find((server) => server.name === name && server.source === "project") ??
		servers.find((server) => server.name === name)
	)
}

export function isMcpToolAlwaysAllowed(mcpServerUse: McpServerUse, mcpServers: McpServer[] | undefined): boolean {
	if (mcpServerUse.type === "use_mcp_tool" && mcpServerUse.toolName) {
		const server = resolveMcpServer(mcpServers ?? [], mcpServerUse.serverName)
		if (!server || server.disabled) return false
		const tool = server?.tools?.find((t: McpTool) => t.name === mcpServerUse.toolName)
		return tool?.alwaysAllow || false
	}

	return false
}
