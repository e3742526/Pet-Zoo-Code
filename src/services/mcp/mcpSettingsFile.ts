import * as fs from "fs/promises"

import { getErrorCode } from "../../utils/errorCode"
import { safeWriteJson, SKIP_JSON_REPLACEMENT } from "../../utils/safeWriteJson"

export interface McpSettingsFile {
	mcpServers: Record<string, Record<string, unknown>>
	[key: string]: unknown
}

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value)

/**
 * Reads, changes and replaces an MCP settings file. One lock covers the full operation, so that a
 * change from the marketplace, the MCP view or another window is not lost.
 *
 * @param change - Changes the settings in place. It returns `false` to keep the file as it is.
 * @param options.create - Accept a missing file, and start with empty settings.
 * @returns The settings after the change.
 * @throws SyntaxError when the file is not valid JSON. The user can repair it, so it is not replaced.
 */
export async function updateMcpSettingsFile(
	filePath: string,
	change: (settings: McpSettingsFile) => boolean | void,
	{ create = false }: { create?: boolean } = {},
): Promise<McpSettingsFile> {
	let exists = true
	try {
		JSON.parse(await fs.readFile(filePath, "utf-8"))
	} catch (error) {
		if (!create || getErrorCode(error) !== "ENOENT") throw error
		exists = false
	}

	let settings: McpSettingsFile = { mcpServers: {} }
	await safeWriteJson(filePath, undefined, {
		prettyPrint: true,
		merge: (current) => {
			// `null` is also the value of a file that became invalid after the check above.
			if (!isObject(current) && (exists || current !== null)) throw new Error("Invalid config structure")

			const { mcpServers } = current ?? {}
			settings = {
				...current,
				mcpServers: isObject(mcpServers) ? (mcpServers as McpSettingsFile["mcpServers"]) : {},
			}
			return change(settings) === false ? SKIP_JSON_REPLACEMENT : settings
		},
	})
	return settings
}
