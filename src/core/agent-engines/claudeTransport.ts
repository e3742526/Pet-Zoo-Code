import type { ChildProcessWithoutNullStreams } from "node:child_process"
import { randomUUID } from "node:crypto"
import { StringDecoder } from "node:string_decoder"
import { z } from "zod"

import { closeNativeProcess, NativeDisconnectedError } from "./process"

const MAX_FRAME = 16 * 1024 * 1024
const messageSchema = z.looseObject({ type: z.string() })
const controlResponseSchema = z.object({
	type: z.literal("control_response"),
	response: z.object({
		subtype: z.enum(["success", "error"]),
		request_id: z.string(),
		response: z.unknown().optional(),
		error: z.string().optional(),
	}),
})
const controlRequestSchema = z.object({
	type: z.literal("control_request"),
	request_id: z.string(),
	request: z.looseObject({ subtype: z.string() }),
})
const controlCancelSchema = z.object({ type: z.literal("control_cancel_request"), request_id: z.string() })

export type ClaudeMessage = z.infer<typeof messageSchema>
export type ClaudeControlRequest = z.infer<typeof controlRequestSchema>["request"]
type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void }

/**
 * Bounded JSON Lines connection to `claude --input-format stream-json --output-format stream-json`.
 *
 * Control requests and responses correlate by `request_id`. The CLI sends `can_use_tool` requests
 * through `--permission-prompt-tool stdio`; `onControl` answers them. Every other message is queued
 * for `messages()` in arrival order.
 */
export class ClaudeTransport {
	private pending = new Map<string, Pending>()
	private cancels = new Map<string, AbortController>()
	private queue: ClaudeMessage[] = []
	private wake?: () => void
	private buffer = ""
	private decoder = new StringDecoder("utf8")
	private failure?: Error
	private closing?: Promise<void>
	onControl?: (request: ClaudeControlRequest, signal: AbortSignal) => Promise<object>

	constructor(private readonly child: ChildProcessWithoutNullStreams) {
		child.stdout.on("data", (chunk: Buffer) => this.accept(this.decoder.write(chunk)))
		child.stdout.on("end", () => {
			this.accept(this.decoder.end())
			if (this.buffer.trim()) this.fail(new Error("Claude Code returned an incomplete protocol message."))
		})
		child.stderr.resume()
		child.stdin.on("error", () => this.fail(new NativeDisconnectedError("The Claude Code input stream closed.")))
		child.on("error", () => this.fail(new Error("Claude Code could not start.")))
		child.on("close", () =>
			this.fail(new NativeDisconnectedError("Claude Code disconnected before reporting the turn result.")),
		)
	}

	private accept(chunk: string) {
		if (this.failure) return
		this.buffer += chunk
		while (true) {
			const newline = this.buffer.indexOf("\n")
			if (newline === -1) break
			const line = this.buffer.slice(0, newline).trim()
			this.buffer = this.buffer.slice(newline + 1)
			if (!line) continue
			try {
				if (line.length > MAX_FRAME) throw new Error()
				this.dispatch(messageSchema.parse(JSON.parse(line)))
			} catch {
				this.fail(new Error("Claude Code returned an invalid protocol message."))
				return
			}
		}
		if (this.buffer.length > MAX_FRAME)
			this.fail(new Error("A Claude Code protocol message exceeded the size limit."))
	}

	private dispatch(message: ClaudeMessage) {
		switch (message.type) {
			case "keep_alive":
				return
			case "control_response": {
				const { response } = controlResponseSchema.parse(message)
				const request = this.pending.get(response.request_id)
				this.pending.delete(response.request_id)
				if (response.subtype === "success") request?.resolve(response.response)
				else request?.reject(new Error("Claude Code rejected the request. Check its setup and session."))
				return
			}
			case "control_request": {
				const { request_id, request } = controlRequestSchema.parse(message)
				void this.answer(request_id, request)
				return
			}
			case "control_cancel_request": {
				const { request_id } = controlCancelSchema.parse(message)
				this.cancels.get(request_id)?.abort()
				this.cancels.delete(request_id)
				return
			}
			default:
				this.queue.push(message)
				this.notify()
		}
	}

	private async answer(requestId: string, request: ClaudeControlRequest) {
		if (this.cancels.has(requestId)) return
		const controller = new AbortController()
		this.cancels.set(requestId, controller)
		try {
			if (!this.onControl) throw new Error("Unsupported request")
			const response = await this.onControl(request, controller.signal)
			this.write({ type: "control_response", response: { subtype: "success", request_id: requestId, response } })
		} catch {
			this.write({
				type: "control_response",
				response: { subtype: "error", request_id: requestId, error: "Dory does not support this request." },
			})
		} finally {
			this.cancels.delete(requestId)
		}
	}

	private notify() {
		const wake = this.wake
		this.wake = undefined
		wake?.()
	}

	private fail(error: Error) {
		if (this.failure) return
		this.failure = error
		for (const request of this.pending.values()) request.reject(error)
		this.pending.clear()
		for (const controller of this.cancels.values()) controller.abort()
		this.cancels.clear()
		this.notify()
	}

	private write(message: object) {
		if (this.failure) return
		if (this.child.stdin.writableLength > MAX_FRAME) {
			this.fail(new Error("The Claude Code input stream is blocked."))
			return
		}
		this.child.stdin.write(JSON.stringify(message) + "\n")
	}

	/** Yields queued messages until the connection fails or closes, then throws that failure. */
	async *messages(): AsyncGenerator<ClaudeMessage> {
		while (true) {
			const next = this.queue.shift()
			if (next) {
				yield next
				continue
			}
			if (this.failure) throw this.failure
			await new Promise<void>((resolve) => (this.wake = resolve))
		}
	}

	request(request: { subtype: string } & Record<string, unknown>, timeout = 10_000): Promise<unknown> {
		if (this.failure) return Promise.reject(this.failure)
		const id = randomUUID()
		return new Promise<unknown>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id)
				reject(new Error(`Claude Code did not respond to ${request.subtype}.`))
			}, timeout)
			this.pending.set(id, {
				resolve: (value) => {
					clearTimeout(timer)
					resolve(value)
				},
				reject: (error) => {
					clearTimeout(timer)
					reject(error)
				},
			})
			this.write({ type: "control_request", request_id: id, request })
		})
	}

	send(message: object) {
		this.write(message)
	}

	close(): Promise<void> {
		if (!this.closing) {
			this.fail(new Error("The Claude Code connection closed."))
			this.child.stdin.end()
			this.closing = closeNativeProcess(this.child)
		}
		return this.closing
	}
}
