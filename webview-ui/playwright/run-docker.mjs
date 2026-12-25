import { spawn, spawnSync } from "node:child_process"
import { lstatSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const dirname = path.dirname(fileURLToPath(import.meta.url))
const composeFile = path.resolve(dirname, "../docker-compose.visual.yml")

const repoRoot = path.resolve(dirname, "../..")

// Other arguments go to Playwright, for example a test file name.
const playwrightArgs = process.argv.slice(2).filter((arg) => arg !== "--")
const updateIndex = playwrightArgs.indexOf("--update")
if (updateIndex !== -1) {
	playwrightArgs.splice(updateIndex, 1, "--update-snapshots=changed")
}
const composeArgs = ["-f", composeFile, "run", "--rm", "-T", "visual", ...playwrightArgs]

if (spawnSync("docker", ["info"], { stdio: "ignore" }).status !== 0) {
	console.error("Docker is not available. Start Docker (for example, `colima start`), then run this command again.")
	process.exit(1)
}

// Git runs on the host because a worktree's Git directory is not in the container's mount.
const gitFiles = spawnSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
	cwd: repoRoot,
	encoding: "utf8",
	maxBuffer: 64 * 1024 * 1024,
})
if (gitFiles.status !== 0) {
	console.error(`Unable to list the repository files: ${gitFiles.error?.message ?? gitFiles.stderr}`)
	process.exit(1)
}
const files = [...new Set(gitFiles.stdout.split("\0"))].filter((file) => {
	const stats = file && lstatSync(path.join(repoRoot, file), { throwIfNoEntry: false })
	return stats && (stats.isFile() || stats.isSymbolicLink())
})

const spawnEnv = {
	...process.env,
	HOST_UID: String(process.getuid?.() ?? 1000),
	HOST_GID: String(process.getgid?.() ?? 1000),
}

const hasComposePlugin = spawnSync("docker", ["compose", "version"], { stdio: "ignore" }).status === 0
const command = hasComposePlugin ? "docker" : "docker-compose"
const args = hasComposePlugin ? ["compose", ...composeArgs] : composeArgs

const child = spawn(command, args, { stdio: ["pipe", "inherit", "inherit"], env: spawnEnv })

// If the container stops early, the close handler reports its exit code.
child.stdin.on("error", () => {})
child.stdin.end(files.join("\0") + "\0")

const forwardSignal = (signal) => {
	if (child.pid && !child.killed) {
		child.kill(signal)
	}
}

process.on("SIGINT", () => forwardSignal("SIGINT"))
process.on("SIGTERM", () => forwardSignal("SIGTERM"))

child.on("error", (err) => {
	console.error(`Unable to run ${command}: ${err.message}`)
	process.exit(1)
})

child.on("close", (code, signal) => {
	if (signal) {
		process.kill(process.pid, signal)
	} else {
		process.exit(code ?? 1)
	}
})
