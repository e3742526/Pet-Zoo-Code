import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import path from "node:path"
import { tmpdir } from "node:os"
import { afterEach, beforeEach, expect, it, vi } from "vitest"

import { agentRuleSettings } from "../agentRuleScope"
import { addCustomInstructions } from "../sections/custom-instructions"
import type { FileMetadataEntry } from "../../context-tracking/FileContextTrackerTypes"

const host = vi.hoisted(() => ({ isTrusted: true, preferences: new Map<string, boolean>() }))
vi.mock("vscode", () => ({
	workspace: {
		get isTrusted() {
			return host.isTrusted
		},
		getConfiguration: () => ({ get: (key: string) => host.preferences.get(key) }),
	},
}))
vi.mock("../../../services/roo-config", () => ({
	getRooDirectoriesForCwd: () => [],
	getAllRooDirectoriesForCwd: async () => [],
	getAgentsDirectoriesForCwd: async (cwd: string) => [cwd, path.join(cwd, "other")],
}))

let cwd: string
function entry(file: string, source: FileMetadataEntry["record_source"] = "read_tool"): FileMetadataEntry {
	return { path: file, record_state: "active", record_source: source, roo_read_date: 1, roo_edit_date: null }
}
let files: FileMetadataEntry[]
const getTaskMetadata = vi.fn(async () => ({ files_in_context: files }))
const task = {
	taskId: "task",
	fileContextTracker: { getTaskMetadata },
	rooIgnoreController: { validateAccess: (file: string) => !file.includes("denied") },
}
async function prompt(recursive = false) {
	const settings = {
		todoListEnabled: true,
		newTaskRequireTodos: false,
		enableSubfolderRules: recursive,
		...(await agentRuleSettings(task)),
	}
	return addCustomInstructions("", "", cwd, "code", { settings })
}

beforeEach(async () => {
	cwd = await mkdtemp(path.join(tmpdir(), "dory-rules-"))
	host.preferences.clear()
	host.isTrusted = true
	getTaskMetadata.mockClear()
	files = [
		entry("lib/inner/code.ts", "roo_edited"),
		entry("lib/test.ts", "file_mentioned"),
		entry("other/skip.ts", "user_edited"),
	]
	await mkdir(path.join(cwd, "lib/inner"), { recursive: true })
	await mkdir(path.join(cwd, "other"))
	await writeFile(path.join(cwd, "AGENTS.md"), "root policy")
	await writeFile(path.join(cwd, "other/AGENTS.md"), "unrelated policy")
	await writeFile(path.join(cwd, "lib/AGENT.md"), "library policy")
	await writeFile(path.join(cwd, "lib/inner/AGENTS.local.md"), "inner policy")
})
afterEach(async () => {
	await rm(cwd, { recursive: true, force: true })
})

it.each([undefined, false, true])(
	"keeps the existing recursive preference unless task scope is enabled (%s)",
	async (value) => {
		if (value !== undefined) host.preferences.set("scopeAgentRulesToTask", value)
		const content = await prompt(true)
		expect(content).toContain("root policy")
		expect(content.includes("unrelated policy")).toBe(value !== true)
		expect(content.includes("library policy")).toBe(value === true)
		expect(getTaskMetadata).toHaveBeenCalledTimes(value === true ? 1 : 0)
	},
)

it("loads applicable rules once in order, updates after edits and reports missing local scripts without removing policy", async () => {
	expect(await prompt()).not.toContain("library policy")
	host.preferences.set("scopeAgentRulesToTask", true)
	const content = await prompt()
	expect(content).toMatch(/root policy[\s\S]*library policy[\s\S]*inner policy/)
	expect(content.match(/library policy/g)).toHaveLength(1)
	expect(content).not.toContain("unrelated policy")
	const command = "`pnpm run check`"
	await writeFile(path.join(cwd, "lib/AGENTS.md"), command)
	const manifest = path.join(cwd, "lib/package.json")
	await writeFile(manifest, "{}")
	const stale = await prompt()
	expect(stale).toContain(command)
	expect(stale).toContain("absent from the local package.json (check)")
	expect(stale).not.toContain("library policy")
	await writeFile(manifest, JSON.stringify({ scripts: { check: "exit 0" } }))
	expect(await prompt()).not.toContain("Dory observation")
	files = [entry("other/file.ts")]
	expect(await prompt()).not.toContain("inner policy")
	expect(await prompt()).toContain("unrelated policy")
})

it("reports explicit missing local files and rechecks without reading or applying their contents", async () => {
	host.preferences.set("scopeAgentRulesToTask", true)
	const instruction = "Create `./index.ts` and check `./denied.ts` and `../other.ts`."
	await writeFile(path.join(cwd, "lib/AGENTS.md"), instruction)
	const content = await prompt()
	expect(content).toContain(instruction)
	expect(content).toContain("absent from the rule directory (./index.ts)")
	await writeFile(path.join(cwd, "lib/index.ts"), "Private file text")
	expect(await prompt()).not.toMatch(/Dory observation|Private file text/)
})

it("does not follow links or load ignored, stale or outside paths", async () => {
	host.preferences.set("scopeAgentRulesToTask", true)
	await symlink(path.join(cwd, "other"), path.join(cwd, "linked"))
	await symlink(path.join(cwd, "other/AGENTS.md"), path.join(cwd, "lib/AGENTS.md"))
	await mkdir(path.join(cwd, "denied"))
	await writeFile(path.join(cwd, "denied/AGENTS.md"), "denied policy")
	files = [
		entry("../outside.ts"),
		entry("denied/a.ts"),
		entry("linked/a.ts"),
		entry("lib/a.ts"),
		{ ...entry("other/b.ts"), record_state: "stale" },
	]
	const content = await prompt()
	expect(content).toContain("root policy")
	expect(content).not.toMatch(/unrelated policy|denied policy/)
})

it("uses root rules in an untrusted workspace and respects the master switch", async () => {
	host.preferences.set("scopeAgentRulesToTask", true)
	host.isTrusted = false
	const content = await prompt(true)
	expect(content).toContain("root policy")
	expect(content).not.toMatch(/unrelated policy|inner policy/)
	host.preferences.set("useAgentRules", false)
	expect(await prompt(true)).not.toContain("root policy")
	expect(getTaskMetadata).not.toHaveBeenCalled()
})
