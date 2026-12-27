import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const reader = fileURLToPath(new URL("./pre-push-tests.mjs", import.meta.url))

for (const [name, local, shell, status, runs] of [
	["enabled in file", 'RUN_TESTS_ON_PUSH="true"', "false", 0, true],
	["disabled in file", "RUN_TESTS_ON_PUSH=false", "true", 0, false],
	["absent in file", "OTHER=1", "true", 0, false],
	["environment fallback", undefined, "true", 0, true],
	["disabled in environment", undefined, "false", 0, false],
	["unreadable file", null, "false", 1, false],
	["invalid option", "RUN_TESTS_ON_PUSH=invalid", "false", 1, false],
	["test failure", "RUN_TESTS_ON_PUSH=true", "false", 7, true],
]) {
	test(name, (t) => {
		const cwd = mkdtempSync(join(tmpdir(), "push-check-"))
		t.after(() => rmSync(cwd, { recursive: true, force: true }))
		const file = join(cwd, ".env.local")
		if (local === null) mkdirSync(file)
		else if (local !== undefined) writeFileSync(file, local)
		writeFileSync(
			join(cwd, "stub.cjs"),
			'console.log(process.argv.slice(2).join(" "))\nprocess.exitCode=Number(process.env.STUB_STATUS)',
		)
		const result = spawnSync(process.execPath, [reader, process.execPath, "stub.cjs"], {
			cwd,
			encoding: "utf8",
			env: { RUN_TESTS_ON_PUSH: shell, STUB_STATUS: status === 7 ? "7" : "0" },
		})
		assert.equal(result.status, status)
		assert.equal(result.stdout.trim(), runs ? "run test" : "")
		if (status === 1) assert.ok(result.stderr.trim())
	})
}
