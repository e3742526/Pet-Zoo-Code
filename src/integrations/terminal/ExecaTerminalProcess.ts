import { execa, ExecaError } from "execa"
import psTree from "ps-tree"
import process from "process"

import type { RooTerminal } from "./types"
import { BaseTerminalProcess } from "./BaseTerminalProcess"
import { getShell } from "../../utils/shell"
import { getUtf8LocaleEnv } from "./localeEnv"

const LIST_DESCENDANTS_TIMEOUT_MS = 2_000

/** Lists the PIDs below a process. Returns none when the system cannot list them, so that a kill still continues. */
async function listDescendants(rootPid: number): Promise<number[]> {
	let timeoutId: NodeJS.Timeout | undefined
	const timeout = new Promise<number[]>((resolve) => {
		timeoutId = setTimeout(() => resolve([]), LIST_DESCENDANTS_TIMEOUT_MS)
	})
	const listing = new Promise<number[]>((resolve) => {
		psTree(rootPid, (error, children) => {
			if (error) console.error(`[ExecaTerminalProcess] Failed to list the children of ${rootPid}:`, error)
			resolve(error ? [] : children.map(({ PID }) => parseInt(PID)).filter((pid) => !isNaN(pid)))
		})
	})
	try {
		return await Promise.race([listing, timeout])
	} finally {
		clearTimeout(timeoutId)
	}
}

export class ExecaTerminalProcess extends BaseTerminalProcess {
	private terminalRef: WeakRef<RooTerminal>
	private aborted = false
	private pid?: number
	private subprocess?: ReturnType<typeof execa>
	private pidUpdatePromise?: Promise<void>

	constructor(terminal: RooTerminal) {
		super()

		this.terminalRef = new WeakRef(terminal)

		this.once("completed", () => {
			this.terminal.busy = false
		})
	}

	public get terminal(): RooTerminal {
		const terminal = this.terminalRef.deref()

		if (!terminal) {
			throw new Error("Unable to dereference terminal")
		}

		return terminal
	}

	public override async run(command: string) {
		this.command = command

		try {
			this.isHot = true

			this.subprocess = execa({
				// The executable passed to execa is a validated shell: getShell()
				// prefers the execaShellPath setting and gates the result against
				// the shell allowlist, substituting the platform-safe fallback for
				// unlisted paths (issue #1743).
				shell: getShell(),
				cwd: this.terminal.getCurrentWorkingDirectory(),
				all: true,
				// Ignore stdin to ensure non-interactive mode and prevent hanging
				stdin: "ignore",
				env: {
					...process.env,
					// Keep the host locale when it already is UTF-8 (e.g. en_AU.UTF-8), otherwise
					// fall back to en_US.UTF-8 so tools such as Ruby and CocoaPods still emit UTF-8.
					...getUtf8LocaleEnv(),
				},
			})`${command}`

			this.pid = this.subprocess.pid

			// When using shell: true, the PID is for the shell, not the actual command
			// Find the actual command PID after a small delay
			if (this.pid) {
				const shellPid = this.pid
				this.pidUpdatePromise = new Promise<void>((resolve) => setTimeout(resolve, 100)).then(async () => {
					// Update PID to the first child (the actual command)
					const [actualPid] = await listDescendants(shellPid)
					if (actualPid !== undefined) {
						this.pid = actualPid
					}
				})
			}

			const rawStream = this.subprocess.iterable({ from: "all", preserveNewlines: true })

			// Wrap the stream to ensure all chunks are strings (execa can return Uint8Array)
			const stream = (async function* () {
				for await (const chunk of rawStream) {
					yield typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk)
				}
			})()

			this.terminal.setActiveStream(stream, this.pid)

			for await (const line of stream) {
				if (this.aborted) {
					break
				}

				this.fullOutput += line

				const now = Date.now()

				if (this.isListening && (now - this.lastEmitTime_ms > 500 || this.lastEmitTime_ms === 0)) {
					this.emitRemainingBufferIfListening()
					this.lastEmitTime_ms = now
				}

				this.startHotTimer(line)
			}

			if (this.aborted) {
				let timeoutId: NodeJS.Timeout | undefined

				const kill = new Promise<void>((resolve) => {
					console.log(`[ExecaTerminalProcess#run] SIGKILL -> ${this.pid}`)

					timeoutId = setTimeout(() => {
						try {
							this.subprocess?.kill("SIGKILL")
						} catch {
							// The process may already be gone.
						}

						resolve()
					}, 5_000)
				})

				try {
					await Promise.race([this.subprocess, kill])
				} catch (error) {
					console.log(
						`[ExecaTerminalProcess#run] subprocess termination error: ${error instanceof Error ? error.message : String(error)}`,
					)
				}

				if (timeoutId) {
					clearTimeout(timeoutId)
				}
			}

			this.emit("shell_execution_complete", { exitCode: 0 })
		} catch (error) {
			if (error instanceof ExecaError) {
				console.error(`[ExecaTerminalProcess#run] shell execution error: ${error.message}`)
				if (error.exitCode === undefined && error.signal === undefined) {
					// The shell did not start, for example because the working directory does not exist.
					this.fullOutput += `${error.shortMessage}\n`
				}
				this.emit("shell_execution_complete", { exitCode: error.exitCode ?? 1, signalName: error.signal })
			} else {
				console.error(
					`[ExecaTerminalProcess#run] shell execution error: ${error instanceof Error ? error.message : String(error)}`,
				)

				this.emit("shell_execution_complete", { exitCode: 1 })
			}
			this.subprocess = undefined
		}

		this.terminal.setActiveStream(undefined)
		// The final line may have no newline. Send it to the interceptor exactly once.
		if (this.isListening && this.hasUnretrievedOutput()) {
			const tail = this.fullOutput.slice(this.lastRetrievedIndex)
			this.lastRetrievedIndex = this.fullOutput.length
			this.emit("line", tail)
		}
		this.stopHotTimer()
		this.emit("completed", this.fullOutput)
		this.emit("continue")
		this.subprocess = undefined
	}

	public override continue() {
		this.isListening = false
		this.removeAllListeners("line")
		this.emit("continue")
	}

	public override abort() {
		this.aborted = true

		const { subprocess } = this
		// The command has finished, and the system can already use its PID for another process.
		if (!subprocess) return

		const killTree = async () => {
			const roots = [subprocess.pid, this.pid].filter((pid) => pid !== undefined)
			// List the descendants before the kill: when their parent stops, they leave this tree.
			const descendants = await Promise.all(roots.map(listDescendants))
			subprocess.kill("SIGKILL")

			for (const pid of new Set([...roots, ...descendants.flat()])) {
				try {
					process.kill(pid, "SIGKILL")
				} catch (error) {
					// ESRCH: the process has already stopped.
					if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
						console.warn(`[ExecaTerminalProcess#abort] Failed to kill process ${pid}:`, error)
					}
				}
			}
		}

		// If the PID update is in progress, wait for it before the kill.
		void (this.pidUpdatePromise ?? Promise.resolve()).then(killTree)
	}

	public override hasUnretrievedOutput() {
		return this.lastRetrievedIndex < this.fullOutput.length
	}

	public override getUnretrievedOutput() {
		const output = this.fullOutput.slice(this.lastRetrievedIndex)
		let index = output.lastIndexOf("\n")

		if (index === -1) {
			return ""
		}

		index++
		this.lastRetrievedIndex += index

		// console.log(
		// 	`[ExecaTerminalProcess#getUnretrievedOutput] fullOutput.length=${this.fullOutput.length} lastRetrievedIndex=${this.lastRetrievedIndex}`,
		// 	output.slice(0, index),
		// )

		return output.slice(0, index)
	}

	private emitRemainingBufferIfListening() {
		if (!this.isListening) {
			return
		}

		const output = this.getUnretrievedOutput()

		if (output !== "") {
			this.emit("line", output)
		}
	}
}
