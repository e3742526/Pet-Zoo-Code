import type { McpServer } from "@roo-code/types"

/**
 * The servers as the webview receives them. The hub keeps each configuration with its resolved
 * environment values, which can be secrets. The webview uses only the timeout.
 */
export function serversForWebview(servers: McpServer[]): McpServer[] {
	return servers.map((server) => ({ ...server, config: JSON.stringify({ timeout: readTimeout(server.config) }) }))
}

function readTimeout(config: string): unknown {
	try {
		return JSON.parse(config)?.timeout
	} catch {
		return undefined
	}
}
