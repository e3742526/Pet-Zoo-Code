import assert from "node:assert/strict"

// Bounded model of tool-turn continuation: the presenter dispatch lock, the one-shot
// `userMessageContentReady` latch, and the derived readiness check that
// `Task.hasCompleteToolResultsForCurrentTurn()` adds to the request wait (#1883).
// It models one assistant turn with up to two tool blocks and one trailing text block.
// A failed turn saves its results, marks the missing ones, and waits for the user to resume
// (`Task.pauseAfterFailedToolTurn()`).
// Tool handlers, approvals, and timing liveness are outside this model.

type Phase = "absent" | "streaming" | "final" | "running" | "resulted" | "marked-failed"
type PassStep = "block" | "running" | "settling" | "check" | "done"
type Request = "waiting" | "released" | "started" | "aborted" | "failed" | "paused"

interface Pass {
	id: number
	epoch: number
	step: PassStep
}

interface ModelState {
	phase: Phase[] // Task.assistantMessageContent partial flag plus tool_result presence
	stream: "open" | "complete" // Task.didCompleteReadingStream
	index: number // Task.currentStreamingContentIndex
	lock: boolean // Task.dispatchState !== DispatchState.IDLE
	owner: number
	pending: boolean // Task.pendingWork !== null
	latch: boolean // Task.userMessageContentReady
	abort: boolean
	threw: boolean
	epoch: number // Task.ts request-loop reset of the turn state
	nextId: number
	passes: Pass[]
	request: Request // the request wait and the next API request
	failedTurn: boolean // the turn ended without all its results
	resumed: boolean // the user answered the resume prompt
	resultSaveFailed: boolean
	queuedBeforeWarning: boolean
}

interface Policy {
	name: string
	derived: "every" | "first" | "off"
	lockGate: boolean
	release: "unconditional" | "owner"
	releaseOnThrow: boolean
	abortCheck: boolean
	retry: boolean
	toolThrow: boolean // also allow a failure on a tool block before its result is pushed
	stopOnFailure?: boolean
	failedTurn?: "pause" | "mark-and-continue" | "continue" // what follows a failed turn
}

interface Step {
	action: string
	state: ModelState
	tag?: string
}

interface Violation {
	invariant: string
	message: string
	trace: Step[]
}

const kinds = ["tool", "tool", "text"] as const
const MAX_DEPTH = 60
const MAX_STATES = 500_000
const expectedActions = [
	"begin",
	"finalize",
	"complete",
	"start-block",
	"push",
	"finish",
	"check",
	"throw",
	"abort",
	"retry-reset",
	"stale-unwind",
	"poll",
	"post-wait",
	"settle-failure",
	"save-failed",
	"settle-with-queue",
	"resume",
] as const

const legacy: Policy = {
	name: "legacy",
	derived: "every",
	lockGate: true,
	release: "unconditional",
	releaseOnThrow: true,
	abortCheck: true,
	retry: false,
	toolThrow: false,
}
const production: Policy = {
	...legacy,
	name: "production",
	release: "owner",
	retry: true,
	toolThrow: true,
	stopOnFailure: true,
	failedTurn: "pause",
}
const unconditionalWithRetry: Policy = { ...legacy, name: "unconditional-release-with-retry", retry: true }
const toolThrowGap: Policy = { ...legacy, name: "tool-throw-before-result", toolThrow: true }
const injected: Array<{ policy: Policy; expected: string; detectStuck?: false }> = [
	{ policy: { ...legacy, name: "latch-only", derived: "off" }, expected: "stuck" },
	{ policy: { ...legacy, name: "no-lock-gate", lockGate: false }, expected: "continue-under-pass" },
	{
		policy: { ...legacy, name: "first-tool-only", derived: "first", toolThrow: true },
		expected: "premature-continue",
		detectStuck: false, // the shortest violation is the hang, which hides the premature continue
	},
	{ policy: { ...legacy, name: "no-finally-on-throw", releaseOnThrow: false }, expected: "stranded-lock" },
	{ policy: { ...legacy, name: "no-abort-check", abortCheck: false }, expected: "continue-after-abort" },
	{
		policy: { ...production, name: "failed-turn-continues", failedTurn: "continue" },
		expected: "premature-continue",
	},
	{
		policy: { ...production, name: "failed-turn-skips-user", failedTurn: "mark-and-continue" },
		expected: "unattended-continue",
	},
]

function initialState(): ModelState {
	return {
		phase: ["absent", "absent", "absent"],
		stream: "open",
		index: 0,
		lock: false,
		owner: 0,
		pending: false,
		latch: false,
		abort: false,
		threw: false,
		epoch: 0,
		nextId: 1,
		passes: [],
		request: "waiting",
		failedTurn: false,
		resumed: false,
		resultSaveFailed: false,
		queuedBeforeWarning: false,
	}
}

function clone(state: ModelState): ModelState {
	return structuredClone(state)
}

function blockCount(state: ModelState): number {
	return state.phase.filter((phase) => phase !== "absent").length
}

function currentPasses(state: ModelState): Pass[] {
	return state.passes.filter((pass) => pass.epoch === state.epoch && pass.step !== "done")
}

// Mirrors presentAssistantMessage(): queue when locked, otherwise take the lock.
function enter(state: ModelState): ModelState {
	const next = clone(state)
	if (next.abort) return next
	if (next.lock) {
		next.pending = true
		return next
	}
	next.lock = true
	next.owner = next.nextId
	next.passes.push({ id: next.nextId, epoch: next.epoch, step: "block" })
	next.nextId += 1
	return next
}

// Mirrors the wrapper's `finally`. The owner policy is the proposed fix for a stale pass.
function release(state: ModelState, pass: Pass, policy: Policy): void {
	pass.step = "done"
	if (policy.release === "owner" && state.owner !== pass.id) return
	state.lock = false
	state.owner = 0
}

function afterBlock(state: ModelState, pass: Pass): void {
	if (state.index >= blockCount(state)) {
		if (state.stream === "complete") state.latch = true
		pass.step = "check"
	} else {
		pass.step = "block"
	}
}

// Mirrors Task.hasCompleteToolResultsForCurrentTurn().
function derivedReady(state: ModelState, policy: Policy): boolean {
	if (policy.derived === "off") return false
	if (state.stream !== "complete" || (policy.lockGate && state.lock)) return false
	if (state.phase.includes("streaming")) return false
	const tools = [0, 1].filter((index) => state.phase[index] !== "absent")
	if (tools.length === 0) return false
	return policy.derived === "every"
		? tools.every((index) => state.phase[index] === "resulted")
		: state.phase[tools[0]!] === "resulted"
}

function transitions(state: ModelState, policy: Policy): Step[] {
	const result: Step[] = []
	if (state.request === "started" || state.request === "aborted") return result

	if (state.request === "failed") {
		const next = clone(state)
		next.failedTurn = true
		next.request = policy.failedTurn === "pause" ? "paused" : "started"
		if (policy.failedTurn !== "continue") {
			next.phase = next.phase.map((phase, index) =>
				kinds[index] === "tool" && phase !== "absent" && phase !== "resulted" ? "marked-failed" : phase,
			)
		}
		const unsaved = clone(next)
		unsaved.resultSaveFailed = true
		unsaved.request = "aborted"
		const queued = clone(next)
		queued.queuedBeforeWarning = true
		return [
			{ action: "settle-failure()", state: next },
			{ action: "save-failed()", state: unsaved },
			{ action: "settle-with-queue()", state: queued },
		]
	}

	if (state.request === "paused") {
		const resumed = clone(state)
		resumed.resumed = true
		resumed.request = "started"
		const aborted = clone(state)
		aborted.abort = true
		aborted.request = "aborted"
		return [
			{ action: "resume()", state: resumed },
			{ action: "abort()", state: aborted },
		]
	}

	if (state.request === "released") {
		const next = clone(state)
		if (policy.abortCheck && next.abort) next.request = "aborted"
		else if (policy.stopOnFailure && next.threw && !derivedReady(next, policy)) next.request = "failed"
		else next.request = "started"
		return [{ action: "post-wait()", state: next }]
	}

	for (const pass of currentPasses(state)) {
		const index = state.index
		if (pass.step === "block") {
			const next = clone(state)
			const current = next.passes.find((candidate) => candidate.id === pass.id)!
			if (next.abort) {
				current.step = "check"
			} else {
				next.pending = false
				if (index >= blockCount(next)) {
					if (next.stream === "complete") next.latch = true
					current.step = "check"
				} else if (next.phase[index] === "streaming") {
					current.step = "check"
				} else if (kinds[index] === "tool") {
					next.phase[index] = "running"
					current.step = "running"
				} else {
					next.phase[index] = "resulted"
					next.index += 1
					afterBlock(next, current)
				}
			}
			result.push({ action: `start-block(${pass.id})`, state: next })

			// A non-abort presenter failure. By default it hits the trailing text block, as in the PR's
			// real-presenter test. The toolThrow variant hits a tool block before it pushes a result.
			const failsHere = kinds[index] === "text" || policy.toolThrow
			if (!state.abort && index < blockCount(state) && failsHere && state.phase[index] === "final") {
				const failed = clone(state)
				const failedPass = failed.passes.find((candidate) => candidate.id === pass.id)!
				failed.threw = true
				if (policy.releaseOnThrow) release(failed, failedPass, policy)
				else failedPass.step = "done"
				result.push({ action: `throw(${pass.id})`, state: failed })
			}
		} else if (pass.step === "running") {
			// The handler pushes its result, then keeps running (for example a checkpoint save).
			const next = clone(state)
			const current = next.passes.find((candidate) => candidate.id === pass.id)!
			next.phase[index] = "resulted"
			current.step = "settling"
			result.push({ action: `push(${pass.id})`, state: next })
		} else if (pass.step === "settling") {
			const next = clone(state)
			const current = next.passes.find((candidate) => candidate.id === pass.id)!
			next.index += 1
			afterBlock(next, current)
			result.push({ action: `finish(${pass.id})`, state: next })
		} else if (pass.step === "check") {
			const next = clone(state)
			const current = next.passes.find((candidate) => candidate.id === pass.id)!
			const drains = next.pending && !next.abort
			if (drains) current.step = "block"
			else release(next, current, policy)
			result.push({ action: `check(${pass.id})`, state: next, tag: drains ? "drain-loop" : undefined })
		}
	}

	for (const pass of state.passes) {
		if (pass.epoch < state.epoch && pass.step !== "done") {
			const next = clone(state)
			release(
				next,
				next.passes.find((candidate) => candidate.id === pass.id)!,
				policy,
			)
			result.push({ action: `stale-unwind(${pass.id})`, state: next })
		}
	}

	// Block and check steps run synchronously after an await resolves, so timers and the retry catch
	// cannot interleave with them. Only running and settling passes are suspended on an await.
	const microtaskPending = currentPasses(state).some((pass) => pass.step === "block" || pass.step === "check")
	if (state.stream === "open") {
		const first = state.phase.indexOf("absent")
		if (first !== -1) {
			const next = clone(state)
			next.phase[first] = "streaming"
			result.push({ action: `begin(${first})`, state: next })
		}
		for (const [index, phase] of state.phase.entries()) {
			if (phase === "streaming" && kinds[index] === "tool") {
				const next = clone(state)
				next.phase[index] = "final"
				result.push({ action: `finalize(${index})`, state: enter(next) })
			}
		}
		if (blockCount(state) > 0) {
			const next = clone(state)
			const hadPartial = next.phase.includes("streaming")
			next.phase = next.phase.map((phase) => (phase === "streaming" ? "final" : phase))
			next.stream = "complete"
			result.push({ action: "complete()", state: hadPartial ? enter(next) : next })
		}
		if (policy.retry && state.epoch === 0 && !microtaskPending) {
			const next = clone(state)
			next.phase = ["absent", "absent", "absent"]
			next.index = 0
			next.lock = false
			next.owner = 0
			next.pending = false
			next.latch = false
			next.threw = false
			next.epoch = 1
			result.push({ action: "retry-reset()", state: next })
		}
	}

	if (!state.abort) {
		const next = clone(state)
		next.abort = true
		result.push({ action: "abort()", state: next })
	}

	const failedTurn = policy.stopOnFailure && state.threw && state.stream === "complete" && !state.lock
	if (!microtaskPending && (state.latch || derivedReady(state, policy) || state.abort || failedTurn)) {
		const next = clone(state)
		next.request = "released"
		result.push({ action: "poll()", state: next })
	}
	return result
}

function invariantViolations(state: ModelState): Array<{ invariant: string; message: string }> {
	const violations: Array<{ invariant: string; message: string }> = []
	const livePasses = currentPasses(state)
	if (state.request === "started") {
		const unresolved = [0, 1].some(
			(index) => !["absent", "resulted", "marked-failed"].includes(state.phase[index]!),
		)
		if (unresolved) {
			violations.push({
				invariant: "premature-continue",
				message: "next request started while a tool block has no result",
			})
		}
		if (state.failedTurn && (!state.resumed || state.resultSaveFailed)) {
			violations.push({
				invariant: "unattended-continue",
				message: "next request started after a failed turn before the user resumed",
			})
		}
		if (livePasses.length > 0) {
			violations.push({
				invariant: "continue-under-pass",
				message: "next request started while a presenter pass was live",
			})
		}
		if (state.abort) {
			violations.push({ invariant: "continue-after-abort", message: "next request started after abort" })
		}
	}
	if (livePasses.length === 0 && state.lock) {
		violations.push({ invariant: "stranded-lock", message: "presenter lock held with no live pass" })
	}
	if (!state.lock && state.pending && !state.abort && !state.threw) {
		violations.push({ invariant: "stranded-update", message: "pending update left behind a released lock" })
	}
	if (livePasses.length > 0 && !state.lock) {
		violations.push({ invariant: "ownership", message: "a live pass runs while the lock is released" })
	}
	return violations
}

function canonical(state: ModelState): string {
	return JSON.stringify(state)
}

function formatTrace(trace: Step[]): string {
	return trace.map((step, index) => `${index + 1}. ${step.action}`).join("\n")
}

interface Exploration {
	violation?: Violation
	states: number
	actions: Set<string>
	landmarks: Set<string>
	drainLoopSeen: boolean
}

const landmarkPredicates: Record<string, (state: ModelState) => boolean> = {
	"lost-latch-recovered-by-derived-path": (state) => state.request === "started" && !state.latch,
	"latch-path-continues": (state) => state.request === "started" && state.latch,
	"two-tool-turn-continues": (state) =>
		state.request === "started" && state.phase[0] === "resulted" && state.phase[1] === "resulted",
	"presenter-throw-then-continue": (state) => state.request === "started" && state.threw,
	"missing-tool-result-stops": (state) => state.request === "paused" && state.threw,
	"failed-turn-keeps-finished-result": (state) =>
		state.request === "started" && state.phase[0] === "resulted" && state.phase[1] === "marked-failed",
	"failed-turn-save-error-stops": (state) => state.resultSaveFailed && state.request === "aborted",
	"failed-turn-queue-waits": (state) => state.queuedBeforeWarning && state.request === "paused" && !state.resumed,
	"failed-turn-resumes": (state) => state.request === "started" && state.failedTurn && state.resumed,
	"failed-turn-cancelled": (state) => state.request === "aborted" && state.failedTurn,
	"abort-stops-ready-turn": (state) =>
		state.request === "aborted" && state.stream === "complete" && state.phase[0] === "resulted",
	"stale-pass-unwinds-after-retry": (state) =>
		state.passes.some((pass) => pass.epoch < state.epoch && pass.step === "done"),
}

function explore(policy: Policy, detectStuck = true): Exploration {
	const start = initialState()
	const queue: Array<{ state: ModelState; trace: Step[] }> = [{ state: start, trace: [] }]
	const visited = new Set([canonical(start)])
	const actions = new Set<string>()
	const landmarks = new Set<string>()
	const frontier: ModelState[] = []
	let drainLoopSeen = false

	for (let index = 0; index < queue.length; index++) {
		const node = queue[index]!
		for (const [name, predicate] of Object.entries(landmarkPredicates)) {
			if (predicate(node.state)) landmarks.add(name)
		}
		const found = invariantViolations(node.state)[0]
		if (found) {
			return {
				violation: { ...found, trace: node.trace },
				states: visited.size,
				actions,
				landmarks,
				drainLoopSeen,
			}
		}
		const next = transitions(node.state, policy)
		// Abort is always available, so a state whose only enabled action is abort has no way to continue.
		if (detectStuck && node.state.request === "waiting" && next.every((step) => step.action === "abort()")) {
			return {
				violation: {
					invariant: "stuck",
					message: "only abort is enabled and the next request has not started",
					trace: node.trace,
				},
				states: visited.size,
				actions,
				landmarks,
				drainLoopSeen,
			}
		}
		if (node.trace.length === MAX_DEPTH) {
			frontier.push(node.state)
			continue
		}
		for (const step of next) {
			actions.add(step.action.slice(0, step.action.indexOf("(")))
			if (step.tag === "drain-loop") drainLoopSeen = true
			const key = canonical(step.state)
			if (visited.has(key)) continue
			visited.add(key)
			queue.push({ state: step.state, trace: [...node.trace, step] })
			if (visited.size > MAX_STATES) {
				throw new Error(`Tool-turn model exceeded its ${MAX_STATES}-state budget for ${policy.name}`)
			}
		}
	}
	const unseen = frontier.flatMap((state) => transitions(state, policy)).find((s) => !visited.has(canonical(s.state)))
	if (unseen) throw new Error(`Tool-turn model truncated before unseen action ${unseen.action}`)
	return { states: visited.size, actions, landmarks, drainLoopSeen }
}

function requireClean(policy: Policy): Exploration {
	const result = explore(policy)
	if (result.violation) {
		throw new Error(
			`Tool-turn invariant failed under ${policy.name}: ${result.violation.invariant}: ${result.violation.message}\n${formatTrace(result.violation.trace)}`,
		)
	}
	return result
}

const full = requireClean(production)

const missingActions = expectedActions.filter((action) => !full.actions.has(action))
assert.deepEqual(missingActions, [], `Tool-turn model has unreachable actions: ${missingActions.join(", ")}`)
const missingLandmarks = Object.keys(landmarkPredicates).filter((name) => !full.landmarks.has(name))
assert.deepEqual(missingLandmarks, [], `Tool-turn model has unreachable landmarks: ${missingLandmarks.join(", ")}`)
assert.ok(full.drainLoopSeen, "Tool-turn model never reaches the pending-update drain loop")

const witnesses: string[] = []
for (const { policy, expected, detectStuck } of injected) {
	const result = explore(policy, detectStuck)
	assert.equal(
		result.violation?.invariant,
		expected,
		`Injected policy ${policy.name} must violate ${expected}, got ${result.violation?.invariant ?? "no violation"}`,
	)
	witnesses.push(`${policy.name}=${expected}(${result.violation!.trace.length} steps)`)
}

const gap = explore(unconditionalWithRetry)
assert.equal(gap.violation?.invariant, "ownership")

const throwGap = explore(toolThrowGap)
assert.equal(throwGap.violation?.invariant, "stuck")

console.log(
	`Tool-turn continuation model check passed: ${full.states} reachable states, ${full.actions.size}/${expectedActions.length} actions, ${full.landmarks.size}/${Object.keys(landmarkPredicates).length} landmarks, depth <= ${MAX_DEPTH}`,
)
console.log(`Known-unsafe witnesses: ${witnesses.join(", ")}`)
console.log(
	`Rejected legacy policy (tool failure before result): stuck after ${throwGap.violation!.trace.length} steps`,
)
console.log(
	`Rejected legacy policy (stale unconditional release): ${gap.violation!.invariant} after ${gap.violation!.trace.length} steps\n${formatTrace(gap.violation!.trace)}`,
)
