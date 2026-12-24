import type { AgentSupervisorSettings, ClineMessage, ProviderSettings } from "@roo-code/types"
import { mergeAbortSignals, settleOnAbort } from "../../api/providers/utils/abort-signal"
import { findLast, findLastIndex } from "../../shared/array"
import { review, ReviewError, type ReviewReason } from "./review"

interface TaskView {
	readonly clineMessages: ClineMessage[]
	readonly taskApiConfigName?: string
	readonly isStreaming: boolean
	readonly isWaitingForFirstChunk: boolean
	readonly abandoned: boolean
	readonly abort: boolean
	readonly messageQueueService: {
		readonly messages: readonly { timestamp: number }[]
	}
	/** Goes with the next request. Do not use the message queue: a queued message approves a pending tool. */
	setSupervisorReminder(text: string): void
}

interface Host {
	current(): TaskView | undefined
	settings(): AgentSupervisorSettings | undefined
	profile(id: string): Promise<ProviderSettings & { name: string }>
	notify(message: string): void
}

const minute = 60_000
/** A local model can need more than a minute to load. The review never blocks the task. */
const REVIEW_TIMEOUT_MS = 2 * minute
/** New task activity makes the verdict on one of these obsolete. */
const momentary: readonly ReviewReason[] = ["stall", "queue", "completion"]
const reminder =
	"Automatic Agent Supervisor notice, not a user message: repeated actions detected. Check the last results and change your approach if needed."
const advice: Record<ReviewReason, string> = {
	stall: "Check the provider before you retry.",
	queue: "Check whether the task needs your approval.",
	loop: "Review the last three actions.",
	errors: "Check the provider and its limits.",
	reasoning: "Check the context size and reasoning budget.",
	alignment: "Compare the recent work with your request.",
	completion: "Check the result and the test evidence.",
}

function threshold(settings: AgentSupervisorSettings, messages: ClineMessage[]) {
	if (settings.interval !== "adaptive") return Number(settings.interval) * minute
	// Allow more time when the previous turn took longer.
	const starts = messages.filter((m) => m.say === "api_req_started")
	const previous = starts.at(-2)
	const current = starts.at(-1)
	if (!previous || !current) return 2 * minute
	return Math.min(5 * minute, Math.max(2 * minute, (current.ts - previous.ts) * 2))
}

function progress(messages: ClineMessage[]) {
	const last = messages.at(-1)
	return [last?.ts, last?.text?.length, last?.text?.slice(-64), last?.partial].join("|")
}

interface Finding {
	reason: ReviewReason
	key: number
	message?: string
	queuedAt?: number
}

class Observation {
	private fingerprint?: string
	private changedAt = 0
	readonly seen = new Map<ReviewReason, number>()
	lastReview = -Infinity
	lastWarning = -Infinity
	reminded = false
	unavailable = false

	/** `resumedAt` is when the host last woke. Time before it does not count as a delay. */
	inspect(task: TaskView, settings: AgentSupervisorSettings, now: number, resumedAt: number): Finding | undefined {
		const recent = task.clineMessages.slice(-40)
		const last = recent.at(-1)
		if (!last) return
		const signature = progress(recent)
		if (signature !== this.fingerprint) {
			this.changedAt = this.fingerprint === undefined ? Math.min(last.ts, now) : now
			this.fingerprint = signature
		}
		const delay = threshold(settings, recent)
		const queued = task.messageQueueService.messages[0]
		const active = task.isStreaming || task.isWaitingForFirstChunk
		const fresh = (reason: ReviewReason, key: number) => this.seen.get(reason) !== key
		const queueDelayed =
			settings.stalls &&
			queued &&
			now - Math.max(queued.timestamp, resumedAt) >= delay &&
			fresh("queue", queued.timestamp)
		const queueWarning = "A queued message is still waiting."
		const idle = now - Math.max(this.changedAt, resumedAt)
		// A countdown row stays partial. After it ends, the retried request can stall like any other.
		const countingDown =
			last.partial === true && (last.say === "api_req_retry_delayed" || last.say === "api_req_rate_limit_wait")
		const awaitingReply = active && !last.ask && !countingDown && last.say !== "completion_result"
		if (settings.stalls && awaitingReply && idle >= delay && fresh("stall", this.changedAt)) {
			return {
				reason: "stall",
				key: this.changedAt,
				queuedAt: queueDelayed ? queued.timestamp : undefined,
				message:
					`No visible response for ${Math.floor(idle / minute)} minutes.` +
					(queueDelayed ? " " + queueWarning : ""),
			}
		}
		if (queueDelayed) return { reason: "queue", key: queued.timestamp, message: queueWarning }
		if (last.say === "completion_result" || last.ask === "completion_result") {
			if (
				settings.completion &&
				settings.profileId &&
				!last.partial &&
				now - last.ts < 2 * minute &&
				fresh("completion", last.ts)
			)
				return { reason: "completion", key: last.ts }
			return
		}
		if (!awaitingReply) return
		if (settings.repetition) {
			const latestFeedback = findLastIndex(recent, (m) => m.say === "user_feedback")
			const actions = recent
				.slice(latestFeedback + 1)
				.filter((m) => m.ask === "tool" || m.ask === "command" || m.say === "tool")
				.slice(-3)
			const first = actions[0]
			if (
				actions.length === 3 &&
				now - actions[2].ts < 5 * minute &&
				first.text &&
				actions.every((m) => !m.partial && m.text === first.text && m.ask === first.ask) &&
				fresh("loop", actions[2].ts)
			)
				return {
					reason: "loop",
					key: actions[2].ts,
					message: "The agent requested the same action three times.",
				}
			const failures = recent.filter((m) => m.say === "api_req_retry_delayed" || m.say === "error")
			const failure = failures.at(-1)
			if (failure && failures.length >= 3 && now - failure.ts < 5 * minute && fresh("errors", failure.ts))
				return { reason: "errors", key: failure.ts, message: "The task reported several errors or retries." }
			const usage = findLast(
				recent,
				(m) => m.say === "api_req_started" && m.text?.includes('"tokensOut"') === true,
			)
			if (usage?.text && fresh("reasoning", usage.ts)) {
				try {
					const parsed: unknown = JSON.parse(usage.text)
					if (
						parsed &&
						typeof parsed === "object" &&
						"tokensOut" in parsed &&
						typeof parsed.tokensOut === "number" &&
						parsed.tokensOut >= 32000
					) {
						return {
							reason: "reasoning",
							key: usage.ts,
							message: "A recent response used at least 32,000 output tokens.",
						}
					}
				} catch {
					// An incomplete usage record has no reliable token count.
				}
			}
			if (last.say === "reasoning" && (last.text?.length ?? 0) > 32000 && fresh("reasoning", last.ts))
				return {
					reason: "reasoning",
					key: last.ts,
					message: "The current reasoning exceeds 32,000 characters.",
				}
		}
		if (
			settings.profileId &&
			settings.alignment &&
			recent.length >= 10 &&
			now - task.clineMessages[0].ts >= 5 * minute &&
			fresh("alignment", last.ts)
		)
			return { reason: "alignment", key: last.ts }
		return
	}
}

export class AgentSupervisor {
	private readonly observations = new WeakMap<TaskView, Observation>()
	private pending?: AbortController
	private task?: TaskView
	private configuration?: string
	private resumedAt = -Infinity
	constructor(private readonly host: Host) {}

	dispose() {
		this.pending?.abort()
		this.pending = undefined
		this.task = undefined
	}

	/** Call after the host was suspended, so that sleep is not reported as a stall. */
	resume(now: number) {
		this.resumedAt = now
	}

	tick(now: number) {
		const settings = this.host.settings()
		const task = settings?.enabled === true ? this.host.current() : undefined
		const config = JSON.stringify(settings)
		if (task !== this.task || config !== this.configuration || task?.abort || task?.abandoned) this.dispose()
		if (!task || !settings || task.abort || task.abandoned) return
		const state = this.observations.get(task) ?? new Observation()
		// Report a failure again after the user changes the settings.
		if (config !== this.configuration) state.unavailable = false
		this.task = task
		this.configuration = config
		this.observations.set(task, state)
		const finding = state.inspect(task, settings, now, this.resumedAt)
		if (!finding) return
		const { reason, key, message } = finding
		if (message && now - state.lastWarning < 2 * minute) return
		const canReview =
			settings.profileId &&
			// A completion replaces a slow review of earlier work. Its own window is too short to wait.
			(reason === "completion" || (!this.pending && now - state.lastReview >= 5 * minute))
		if (!message && !canReview) return
		state.seen.set(reason, key)
		if (finding.queuedAt !== undefined) state.seen.set("queue", finding.queuedAt)
		const notify = (text: string) =>
			this.host.notify(text + (settings.intervention === "suggest" ? " " + advice[reason] : ""))
		if (message) {
			state.lastWarning = now
			if (
				settings.intervention === "queue" &&
				reason === "loop" &&
				!state.reminded &&
				!task.messageQueueService.messages.length
			) {
				state.reminded = true
				task.setSupervisorReminder(reminder)
				notify(message + " A reminder will go with the next request.")
			} else notify(message)
		}
		if (!canReview) return
		state.lastReview = now
		this.pending?.abort()
		const controller = new AbortController()
		this.pending = controller
		const signal = mergeAbortSignals(controller.signal, AbortSignal.timeout(REVIEW_TIMEOUT_MS))
		const signature = progress(task.clineMessages)
		const activeProfile = task.taskApiConfigName
		const current = () =>
			!controller.signal.aborted &&
			this.host.current() === task &&
			task.taskApiConfigName === activeProfile &&
			!task.abort &&
			!task.abandoned &&
			JSON.stringify(this.host.settings()) === config
		const relevant = () => !momentary.includes(reason) || signature === progress(task.clineMessages)
		const assess = async () => {
			const profile = await this.host.profile(settings.profileId)
			if (!current() || !relevant() || signal.aborted) return
			if (!task.taskApiConfigName || profile.name === task.taskApiConfigName)
				throw new Error("Select a separate supervisor profile")
			return review(profile, reason, task.clineMessages, signal)
		}
		void settleOnAbort(assess(), signal, "Agent Supervisor")
			.then((verdict) => {
				if (current() && relevant() && verdict) notify(verdict)
			})
			.catch((error: unknown) => {
				if (current() && !state.unavailable) {
					state.unavailable = true
					const cause = signal.aborted
						? "The review model did not answer in 2 minutes. Use a faster model."
						: error instanceof ReviewError
							? error.message
							: "Check the separate supervisor profile."
					this.host.notify(`Model review unavailable. ${cause} Local checks continue.`)
				}
			})
			.finally(() => {
				if (this.pending === controller) this.pending = undefined
			})
	}
}
