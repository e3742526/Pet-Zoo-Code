import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { parseEnv } from "node:util"

// The local file controls the switch when present. Shell variables still take
// precedence for the test process. Never print file contents or option values.
let local
try {
	local = parseEnv(readFileSync(".env.local", "utf8"))
} catch (error) {
	if (error.code !== "ENOENT") {
		console.error("Cannot read .env.local. Check the file before you push.")
		process.exit(1)
	}
}

const option = (local ?? process.env).RUN_TESTS_ON_PUSH
if (option === "true") {
	const [command, ...args] = process.argv.slice(2)
	const result = spawnSync(command, [...args, "run", "test"], {
		env: { ...local, ...process.env },
		stdio: "inherit",
		shell: process.platform === "win32",
	})
	if (result.error) console.error("Cannot start the pre-push tests.")
	process.exitCode = result.status ?? 1
} else if (option && option !== "false") {
	console.error("Set RUN_TESTS_ON_PUSH to true or false before you push.")
	process.exitCode = 1
}
