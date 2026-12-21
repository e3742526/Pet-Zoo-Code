import { spawn, type ChildProcess } from "child_process"
import { StringDecoder } from "string_decoder"

/** Largest stdout line kept in memory. A longer line means the stream is not the expected JSONL. */
const MAX_LINE_BYTES = 64 * 1024 * 1024
/** Pause stdout between chunks when the consumer cannot keep up. */
const MAX_QUEUED_EVENTS = 128
/** Amount of stderr kept for diagnostics. */
const MAX_STDERR_CHARS = 16 * 1024
/** Time between SIGTERM and SIGKILL when a CLI does not stop. */
const KILL_GRACE_MS = 3_000

export interface CliProcessOptions {
	executable: string
	args: string[]
	cwd: string
	/** Send one input and close stdin, or keep it open for a request-response protocol. */
	stdin?: string | ((write: (text: string) => void) => void)
	signal?: AbortSignal
	/** Stop the process when it writes nothing for this long. 0 turns the watchdog off. */
	inactivityTimeoutMs: number
	/** Human-readable CLI name for error messages. */
	label: string
	env?: NodeJS.ProcessEnv
	/** Do not finish until a stopped process exits, for a caller that then removes its files. */
	waitForExit?: boolean
}

export interface CliProcessExit {
	exitCode: number | null
	signal: NodeJS.Signals | null
	/** Last part of stderr, for diagnostics. */
	stderr: string
	/** stdout lines that were not JSON (kept for diagnostics). */
	nonJsonLines: string[]
}

export type CliProcessItem = { type: "event"; value: unknown } | ({ type: "exit" } & CliProcessExit)

export class CliProcessError extends Error {
	constructor(
		message: string,
		readonly reason: "spawn" | "aborted" | "inactive" | "output",
	) {
		super(message)
		this.name = "CliProcessError"
	}
}

/**
 * Environment for a CLI child process. Variables that make Electron or Node behave as the VS Code
 * extension host are removed so that the CLI starts as it does in a terminal.
 */
export function buildCliEnvironment(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {}
	for (const [key, value] of Object.entries(base)) {
		if (key === "ELECTRON_RUN_AS_NODE" || key === "NODE_OPTIONS" || key.startsWith("VSCODE_")) {
			continue
		}
		env[key] = value
	}
	env.NO_COLOR = "1"
	return env
}

type Waiter = () => void

/**
 * Runs a CLI that writes JSON Lines to stdout and yields each parsed line, then one `exit` item.
 *
 * The process (and, on POSIX, its process group) is stopped when the signal aborts, when the
 * watchdog fires, or when the consumer stops iterating early.
 */
export async function* runJsonlProcess(options: CliProcessOptions): AsyncGenerator<CliProcessItem> {
	if (options.signal?.aborted) {
		throw new CliProcessError(`${options.label} request was cancelled.`, "aborted")
	}

	const useProcessGroup = process.platform !== "win32"
	let child: ChildProcess
	try {
		child = spawn(options.executable, options.args, {
			cwd: options.cwd,
			env: options.env ?? buildCliEnvironment(),
			stdio: ["pipe", "pipe", "pipe"],
			detached: useProcessGroup,
			windowsHide: true,
		})
	} catch (error) {
		throw new CliProcessError(
			`Could not start ${options.label} (${options.executable}): ${error instanceof Error ? error.message : String(error)}`,
			"spawn",
		)
	}

	const queue: CliProcessItem[] = []
	let failure: CliProcessError | undefined
	let exited = false
	let stdoutPaused = false
	let waiter: Waiter | undefined
	const wake = () => {
		const current = waiter
		waiter = undefined
		current?.()
	}

	let stderr = ""
	const nonJsonLines: string[] = []
	let partialLine = ""
	let lineBytes = 0
	const decoder = new StringDecoder("utf8")

	const signalTree = (signal: NodeJS.Signals) => {
		try {
			if (useProcessGroup && child.pid !== undefined) {
				process.kill(-child.pid, signal)
			} else {
				child.kill(signal)
			}
		} catch {
			// The process already exited.
		}
	}
	let terminationTimer: NodeJS.Timeout | undefined
	const terminate = () => {
		if (exited || terminationTimer) return
		signalTree("SIGTERM")
		terminationTimer = setTimeout(() => {
			if (!exited) signalTree("SIGKILL")
		}, KILL_GRACE_MS)
		terminationTimer.unref()
		// Drain and discard pipe data so a paused stdout does not delay close.
		if (stdoutPaused) child.stdout?.resume()
	}
	const fail = (error: CliProcessError) => {
		if (!failure) failure = error
		terminate()
		wake()
	}

	let inactivityTimer: NodeJS.Timeout | undefined
	const clearWatchdog = () => {
		if (inactivityTimer) clearTimeout(inactivityTimer)
		inactivityTimer = undefined
	}
	const resetWatchdog = () => {
		clearWatchdog()
		if (options.inactivityTimeoutMs <= 0 || exited || stdoutPaused || terminationTimer) return
		inactivityTimer = setTimeout(() => {
			fail(
				new CliProcessError(
					`${options.label} produced no output for ${Math.round(options.inactivityTimeoutMs / 1000)} seconds and was stopped.`,
					"inactive",
				),
			)
		}, options.inactivityTimeoutMs)
		inactivityTimer.unref?.()
	}

	const handleLine = (line: string) => {
		const trimmed = line.trim()
		if (!trimmed) return
		try {
			queue.push({ type: "event", value: JSON.parse(trimmed) as unknown })
		} catch {
			if (nonJsonLines.length < 20) nonJsonLines.push(trimmed.slice(0, 500))
		}
	}

	const onAbort = () => fail(new CliProcessError(`${options.label} request was cancelled.`, "aborted"))
	options.signal?.addEventListener("abort", onAbort, { once: true })

	child.stdout?.on("data", (chunk: Buffer) => {
		if (failure || terminationTimer) return
		resetWatchdog()
		let start = 0
		while (start < chunk.length) {
			const newline = chunk.indexOf(0x0a, start)
			const end = newline === -1 ? chunk.length : newline
			lineBytes += end - start
			if (lineBytes > MAX_LINE_BYTES) {
				partialLine = ""
				fail(new CliProcessError(`${options.label} wrote an output line that was too long.`, "output"))
				return
			}
			const segment = chunk.subarray(start, end)
			if (newline === -1) {
				partialLine += decoder.write(segment)
				break
			}
			handleLine(partialLine + decoder.end(segment))
			partialLine = ""
			lineBytes = 0
			start = newline + 1
		}
		if (queue.length >= MAX_QUEUED_EVENTS) {
			stdoutPaused = true
			child.stdout?.pause()
			clearWatchdog()
		}
		wake()
	})
	child.stderr?.on("data", (chunk: Buffer) => {
		resetWatchdog()
		stderr = (stderr + chunk.toString("utf8")).slice(-MAX_STDERR_CHARS)
	})
	child.on("error", (error) => {
		fail(new CliProcessError(`Could not run ${options.label} (${options.executable}): ${error.message}`, "spawn"))
	})
	let markClosed: () => void = () => {}
	const closed = new Promise<void>((resolve) => {
		markClosed = resolve
	})
	child.on("close", (exitCode, signal) => {
		exited = true
		markClosed()
		clearWatchdog()
		if (terminationTimer) clearTimeout(terminationTimer)
		partialLine += decoder.end()
		if (!failure && partialLine && !terminationTimer) {
			handleLine(partialLine)
		}
		partialLine = ""
		queue.push({ type: "exit", exitCode, signal, stderr, nonJsonLines })
		wake()
	})

	// A CLI that exits before reading stdin causes EPIPE; the exit status reports the real problem.
	child.stdin?.on("error", () => {})
	try {
		if (typeof options.stdin === "function") {
			options.stdin((text) => {
				child.stdin?.write(text)
			})
		} else {
			child.stdin?.end(options.stdin)
		}
		resetWatchdog()

		while (true) {
			if (failure) throw failure
			const item = queue.shift()
			if (item) {
				yield item
				if (item.type === "exit") return
				continue
			}
			await new Promise<void>((resolve) => {
				waiter = resolve
				if (stdoutPaused) {
					stdoutPaused = false
					child.stdout?.resume()
					resetWatchdog()
				}
			})
		}
	} finally {
		options.signal?.removeEventListener("abort", onAbort)
		clearWatchdog()
		terminate()
		if (options.waitForExit && !exited) {
			// A process that left the group can hold the pipes open, so the wait has a limit.
			let limit: NodeJS.Timeout | undefined
			await Promise.race([
				closed,
				new Promise<void>((resolve) => {
					limit = setTimeout(resolve, KILL_GRACE_MS + 1_000)
				}),
			])
			clearTimeout(limit)
		}
	}
}
