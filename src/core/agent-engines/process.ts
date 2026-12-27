import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { createHash } from "node:crypto"
import { access, realpath } from "node:fs/promises"
import { constants } from "node:fs"
import { homedir, hostname } from "node:os"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { promisify } from "node:util"

const run = promisify(execFile)

export function fingerprint(...values: string[]): string {
	return createHash("sha256").update(JSON.stringify(values)).digest("hex")
}

/**
 * The home directory of this user, for checkout reservations and saved sessions. Do not add the
 * network name or the processor type: they can be different for two extension hosts on one computer.
 */
export const executionHost = fingerprint(homedir())

/** Also accepts the ID that earlier versions saved, while the network name is the same. */
export function isExecutionHost(saved: string): boolean {
	return saved === executionHost || saved === fingerprint(hostname(), process.platform, process.arch, homedir())
}

export function nativeEnvironment(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {}
	for (const key of ["HOME", "PATH", "TMPDIR", "USER", "LOGNAME", "SHELL", "TERM", "LANG", "LC_ALL"]) {
		const value = process.env[key]
		if (value !== undefined) env[key] = value
	}
	// A GUI extension host can lack both the provider and its Node interpreter.
	if (process.platform !== "win32") {
		const paths = (env.PATH ?? "/usr/bin:/bin").split(path.delimiter).filter(path.isAbsolute)
		paths.push(path.join(homedir(), ".local", "bin"), path.join(homedir(), ".local", "node", "bin"))
		env.PATH = [...new Set(paths)].join(path.delimiter)
	}
	return env
}

type NativeCLI = "claude" | "codex"

// Keep the original qualified builds. Admit stable patches in the newly checked
// protocol lines, but never reuse one version's session identity for another.
export function runtimeVersion(name: NativeCLI, output: string): string {
	const match =
		name === "codex"
			? /^codex-cli (0\.159\.0|0\.180\.(?:0|[1-9]\d*))$/.exec(output.trim())
			: /^(2\.1\.(?:0|[1-9]\d*)) \(Claude Code\)$/.exec(output.trim())
	const version = match?.[1]
	if (!version || (name === "claude" && version !== "2.1.284" && Number(version.split(".")[2]) < 358)) {
		const supported =
			name === "codex" ? "Codex 0.180.x or 0.159.0" : "Claude Code 2.1.358 or later in 2.1, or 2.1.284"
		const detected = output.match(/\b\d+\.\d+\.\d+(?:-[\w.-]+)?\b/)?.[0] ?? "an unknown version"
		throw new Error(`Use ${supported}. Dory detected ${detected}. Check the CLI on the extension host PATH.`)
	}
	return version
}

export async function installedRuntime(name: NativeCLI): Promise<{ executable: string; version: string }> {
	const env = nativeEnvironment()
	for (const directory of (env.PATH ?? "").split(path.delimiter).filter(path.isAbsolute)) {
		const candidate = path.join(directory, name)
		try {
			await access(candidate, constants.X_OK)
		} catch {
			continue
		}
		const executable = await realpath(candidate)
		const { stdout } = await run(executable, ["--version"], { env, timeout: 5000 })
		return { executable, version: runtimeVersion(name, stdout) }
	}
	throw new Error(`Install ${name} and make it available on the extension host PATH.`)
}

export async function runtimeStatus(
	executable: string,
	args: string[],
	cwd: string,
	env: NodeJS.ProcessEnv,
): Promise<unknown> {
	try {
		const { stdout } = await run(executable, args, { cwd, env, timeout: 5000, maxBuffer: 65_536 })
		return JSON.parse(stdout)
	} catch {
		return undefined
	}
}

export function spawnNative(
	executable: string,
	args: string[],
	cwd: string,
	env: NodeJS.ProcessEnv,
): ChildProcessWithoutNullStreams {
	return spawn(executable, args, { cwd, env, detached: true, stdio: ["pipe", "pipe", "pipe"] })
}

export class NativeShutdownError extends Error {}
export class NativeDisconnectedError extends Error {}

/** Signals the process group. Returns false when the group does not exist. */
function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
	try {
		process.kill(-pid, signal)
		return true
	} catch (error) {
		const { code } = error as NodeJS.ErrnoException
		if (code === "ESRCH") return false
		// macOS also gives EPERM while the group has only exited processes that are not removed yet.
		// The group still exists, so the caller must check it again.
		if (code === "EPERM") return true
		throw new NativeShutdownError("Dory could not verify that the native process group stopped.")
	}
}

export async function closeNativeProcess(child: ChildProcessWithoutNullStreams): Promise<void> {
	if (!child.pid) return
	const pid = child.pid
	if (!signalGroup(pid, "SIGTERM")) return
	for (let attempt = 0; attempt < 40; attempt++) {
		await delay(50)
		if (!signalGroup(pid, attempt === 3 ? "SIGKILL" : 0)) return
	}
	throw new NativeShutdownError("The native process group is still active. Check the checkout before continuing.")
}

/** The processes on this computer, without those that exited and wait for their parent to read the result. */
async function runningProcesses() {
	const columns = ["pid=", "ppid=", "pgid=", "stat="].flatMap((column) => ["-o", column])
	const { stdout } = await run("ps", ["-A", ...columns], {
		env: nativeEnvironment(),
		timeout: 2000,
		maxBuffer: 4 * 1024 * 1024,
	})
	return stdout
		.trim()
		.split("\n")
		.map((line) => line.trim().split(/\s+/))
		.filter(([, , , state]) => state && !state.startsWith("Z"))
		.map(([pid, parent, group]) => ({ pid: Number(pid), parent: Number(parent), group: Number(group) }))
}

/**
 * Finds the commands that a native CLI started, and confirms that they stopped. A CLI can start a
 * command in a process group of its own. `closeNativeProcess` does not signal that group.
 *
 * A command that detached itself before `observe` has a different parent and a different group, so
 * this check does not find it.
 */
export class NativeCommandProcesses {
	private readonly pids = new Set<number>()
	private readonly groups = new Set<number>()

	constructor(private readonly root: number | undefined) {}

	/**
	 * Records the processes below the CLI. Returns false when the CLI is not running, because the
	 * system then no longer shows which processes it started.
	 */
	async observe(): Promise<boolean> {
		const running = await runningProcesses().catch(() => [])
		if (!running.some(({ pid }) => pid === this.root)) return false
		const found = new Set([this.root])
		// A parent can have a higher ID than its child, so repeat until there is no new process.
		for (let size = 0; size !== found.size;) {
			size = found.size
			for (const { pid, parent, group } of running) {
				if (found.has(pid) || !found.has(parent)) continue
				found.add(pid)
				this.pids.add(pid)
				this.groups.add(group)
			}
		}
		return true
	}

	/** Waits for each recorded process, and for later members of its group, to stop. */
	async stopped(): Promise<boolean> {
		for (let attempt = 0; attempt < 40; attempt++) {
			if (attempt > 0) await delay(50)
			const running = await runningProcesses().catch(() => undefined)
			if (!running) return false
			if (!running.some(({ pid, group }) => this.pids.has(pid) || this.groups.has(group))) return true
		}
		return false
	}
}

function workspaceGit(cwd: string, args: string[]) {
	return run("git", ["--no-optional-locks", "-C", cwd, ...args], {
		env: nativeEnvironment(),
		timeout: 5000,
		maxBuffer: 1024 * 1024,
	}).then(({ stdout }) => stdout.replace(/\r?\n$/, ""))
}

export async function checkoutRoot(cwd: string) {
	const root = await workspaceGit(cwd, ["rev-parse", "--show-toplevel"]).catch(() => cwd)
	return realpath(root)
}

export async function workspaceIdentity(directory: string) {
	const cwd = await realpath(directory)
	const git = (args: string[]) => workspaceGit(cwd, args)
	const [root, gitDir, branch] = await Promise.all([
		checkoutRoot(cwd),
		git(["rev-parse", "--absolute-git-dir"]).catch(() => ""),
		git(["symbolic-ref", "--quiet", "HEAD"]).catch(() => git(["rev-parse", "HEAD"]).catch(() => "")),
	])
	return { cwd, root, checkout: fingerprint(root, gitDir, branch), git }
}
