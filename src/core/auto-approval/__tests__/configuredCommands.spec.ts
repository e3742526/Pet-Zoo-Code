import * as vscode from "vscode"

import { getConfiguredDeniedCommands, getUserAllowedCommands, mergeCommands } from "../configuredCommands"

type Scopes = {
	defaultValue?: unknown
	globalValue?: unknown
	workspaceValue?: unknown
	workspaceFolderValue?: unknown
}

const inspect = vi.fn<(key: string) => Scopes | undefined>()

describe("configured command lists", () => {
	beforeEach(() => {
		vi.spyOn(vscode.workspace, "getConfiguration").mockReturnValue({
			inspect,
			// Only `inspect` is used by the code under test.
		} as unknown as vscode.WorkspaceConfiguration)
	})

	it.each<[string, Scopes | undefined, string[]]>([
		["uses the default value", { defaultValue: ["git log"] }, ["git log"]],
		["prefers the user value", { defaultValue: ["git log"], globalValue: ["npm test"] }, ["npm test"]],
		["keeps an empty user list", { defaultValue: ["git log"], globalValue: [] }, []],
		[
			"ignores the values of a repository",
			{ defaultValue: ["git log"], workspaceValue: ["*"], workspaceFolderValue: ["rm"] },
			["git log"],
		],
		["accepts a missing setting", undefined, []],
	])("allowed commands: %s", (_name, scopes, expected) => {
		inspect.mockReturnValue(scopes)
		expect(getUserAllowedCommands()).toEqual(expected)
	})

	it.each<[string, Scopes | undefined, string[]]>([
		[
			"adds all scopes together",
			{ globalValue: ["rm"], workspaceValue: ["git push", "rm"], workspaceFolderValue: ["curl"] },
			["rm", "git push", "curl"],
		],
		[
			"keeps the user list when a repository sets an empty list",
			{ globalValue: ["rm"], workspaceValue: [] },
			["rm"],
		],
		["ignores invalid entries", { globalValue: ["", " ", 3, "rm"], workspaceValue: "curl" }, ["rm"]],
		["accepts a missing setting", undefined, []],
	])("denied commands: %s", (_name, scopes, expected) => {
		inspect.mockReturnValue(scopes)
		expect(getConfiguredDeniedCommands()).toEqual(expected)
	})

	it("joins lists without blank or duplicate entries", () => {
		expect(mergeCommands(["a", " ", "b"], ["b", "c"])).toEqual(["a", "b", "c"])
		expect(mergeCommands(undefined, ["c"])).toEqual(["c"])
	})
})
