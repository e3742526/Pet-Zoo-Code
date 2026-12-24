import {
	DEFAULT_AGENT_SUPERVISOR,
	agentSupervisorSchema,
	globalSettingsSchema,
	providerIdentifiers,
	type ClineMessage,
	type ProviderSettings,
} from "@roo-code/types"
import { AgentSupervisor } from "../AgentSupervisor"

const minute = 60_000
const request = (ts = 0): ClineMessage => ({ type: "say", say: "api_req_started", ts, text: "{}" })
const tool = (ts: number): ClineMessage => ({ type: "ask", ask: "command", ts, text: "ls" })

function setup(messages: ClineMessage[] = [request()]) {
	const settings = { ...DEFAULT_AGENT_SUPERVISOR, enabled: true }
	const task = {
		clineMessages: messages,
		taskApiConfigName: "Primary",
		isStreaming: true,
		isWaitingForFirstChunk: false,
		abandoned: false,
		abort: false,
		messageQueueService: { messages: new Array<{ timestamp: number }>() },
		setSupervisorReminder: vi.fn(),
	}
	const notify = vi.fn()
	const profile = vi
		.fn<() => Promise<ProviderSettings & { name: string }>>()
		.mockResolvedValue({ name: "Local", apiProvider: providerIdentifiers.ollama, ollamaModelId: "small" })
	const current = vi.fn(() => task)
	const supervisor = new AgentSupervisor({ current, settings: () => settings, notify, profile })
	return { supervisor, task, settings, notify, profile, current }
}

afterEach(() => vi.unstubAllGlobals())

it("round-trips settings and rejects unsupported actions", () => {
	const agentSupervisor = { ...DEFAULT_AGENT_SUPERVISOR, enabled: true, profileId: "local" }
	expect(globalSettingsSchema.parse(JSON.parse(JSON.stringify({ agentSupervisor })))).toEqual({ agentSupervisor })
	expect(agentSupervisorSchema.safeParse({ intervention: "execute" }).success).toBe(false)
})

it("leaves disabled and cancelled tasks alone", () => {
	const { supervisor, task, settings, notify, profile } = setup()
	settings.profileId = "review"
	settings.enabled = false
	supervisor.tick(3 * minute)
	settings.enabled = true
	task.abort = true
	supervisor.tick(4 * minute)
	expect(notify).not.toHaveBeenCalled()
	expect(profile).not.toHaveBeenCalled()
})

it("warns once about a silent first chunk while the primary provider is waiting", () => {
	const { supervisor, task, notify, profile } = setup()
	task.isStreaming = false
	task.isWaitingForFirstChunk = true
	supervisor.tick(minute)
	expect(notify).not.toHaveBeenCalled()
	supervisor.tick(2 * minute)
	supervisor.tick(9 * minute)
	expect(notify).toHaveBeenCalledExactlyOnceWith("No visible response for 2 minutes.")
	expect(profile).not.toHaveBeenCalled()
	expect(task.setSupervisorReminder).not.toHaveBeenCalled()
})

it("resets the delay when partial text changes and skips pending approvals", () => {
	const text: ClineMessage = { type: "say", say: "text", partial: true, text: "a", ts: 1 }
	const { supervisor, task, notify } = setup([request(), text])
	supervisor.tick(minute)
	text.text = "ab"
	supervisor.tick(3 * minute)
	task.clineMessages.push(tool(4 * minute))
	supervisor.tick(7 * minute)
	expect(notify).not.toHaveBeenCalled()
})

it("allows a longer adaptive delay after slow replies", () => {
	const { supervisor, notify } = setup([request(), request(6 * minute)])
	supervisor.tick(10 * minute)
	expect(notify).not.toHaveBeenCalled()
	supervisor.tick(11 * minute)
	expect(notify).toHaveBeenCalledOnce()
})

it.each(["notify", "suggest", "queue"] as const)("respects %s for repeated commands", (intervention) => {
	const { supervisor, settings, task, notify } = setup([tool(1), tool(2), tool(3), request(4)])
	settings.intervention = intervention
	supervisor.tick(minute)
	expect(notify).toHaveBeenCalledOnce()
	expect(notify.mock.calls[0][0].includes("Review the last three")).toBe(intervention === "suggest")
	task.clineMessages.push(tool(3 * minute), request(3 * minute))
	supervisor.tick(3 * minute)
	expect(task.setSupervisorReminder).toHaveBeenCalledTimes(intervention === "queue" ? 1 : 0)
})

it("reports a delayed message without adding a reminder", () => {
	const { supervisor, settings, task, notify } = setup([tool(1), tool(2), tool(3), request(4)])
	settings.intervention = "queue"
	task.messageQueueService.messages.push({ timestamp: 0 })
	supervisor.tick(2 * minute)
	expect(notify).toHaveBeenCalledWith(expect.stringContaining("queued message"))
	expect(task.setSupervisorReminder).not.toHaveBeenCalled()
})

it.each([
	{
		provider: { apiProvider: providerIdentifiers.ollama, ollamaModelId: "small" },
		url: "http://localhost:11434/api/chat",
		budget: { options: { num_predict: 2048 } },
	},
	{
		provider: { apiProvider: providerIdentifiers.lmstudio, lmStudioModelId: "small" },
		url: "http://localhost:1234/v1/chat/completions",
		budget: { max_tokens: 2048 },
	},
	{
		provider: {
			apiProvider: providerIdentifiers.openai,
			openAiBaseUrl: "https://example.org/v1",
			openAiModelId: "small",
		},
		url: "https://example.org/v1/chat/completions",
		budget: { max_tokens: 2048 },
	},
])("limits review data and tokens for $url", async ({ provider, url, budget }) => {
	const fetchMock = vi
		.fn<typeof fetch>()
		.mockResolvedValue(
			Response.json({ message: { content: "unverified" }, choices: [{ message: { content: "unverified" } }] }),
		)
	vi.stubGlobal("fetch", fetchMock)
	const { supervisor, settings, notify, profile } = setup([
		{ type: "say", say: "text", ts: 0, text: "a".repeat(600) + "private tail" },
		{ type: "say", say: "command_output", ts: 1, text: "private output" },
		{ type: "say", say: "completion_result", ts: minute, text: "done" },
	])
	settings.profileId = "review"
	profile.mockResolvedValue({ name: "review", ...provider })
	supervisor.tick(minute)
	await vi.waitFor(() => expect(notify).toHaveBeenCalledWith(expect.stringContaining("could not confirm")))
	const [address, options] = fetchMock.mock.calls[0]
	expect(String(address)).toBe(url)
	expect(options?.body).not.toContain("private")
	expect(JSON.parse(String(options?.body))).toMatchObject(budget)
	expect(options?.redirect).toBe("error")
})

it("discards late reviews after a task switch", async () => {
	const { supervisor, task, current, settings, notify } = setup()
	settings.profileId = "local"
	const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ message: { content: "drift" } }))
	vi.stubGlobal("fetch", fetchMock)
	supervisor.tick(2 * minute)
	current.mockReturnValue({ ...task })
	await Promise.resolve()
	expect(fetchMock).not.toHaveBeenCalled()
	expect(notify).toHaveBeenCalledOnce()
})

it("keeps local checks when the active profile is selected", async () => {
	const { supervisor, settings, notify, profile } = setup()
	profile.mockResolvedValue({ name: "Primary" })
	settings.profileId = "same"
	supervisor.tick(2 * minute)
	await vi.waitFor(() => expect(notify).toHaveBeenCalledWith(expect.stringContaining("unavailable")))
	expect(notify).toHaveBeenCalledWith(expect.stringContaining("No visible response"))
})

it.each([
	{ messages: [{ ...request(), text: '{"tokensOut":162699}' }, request(10)], pattern: "output tokens" },
	{ messages: [{ type: "say", say: "reasoning", ts: 0, text: "x".repeat(33000) }], pattern: "reasoning" },
	{
		messages: [
			...Array.from({ length: 3 }, (_, ts) => ({ type: "say" as const, say: "error" as const, ts })),
			request(10),
		],
		pattern: "errors",
	},
] satisfies { messages: ClineMessage[]; pattern: string }[])("reports $pattern", ({ messages, pattern }) => {
	const { supervisor, notify } = setup(messages)
	supervisor.tick(minute)
	expect(notify).toHaveBeenCalledWith(expect.stringContaining(pattern))
})

it("stops a hanging assessment on its deadline and keeps monitoring", async () => {
	const deadline = new AbortController()
	const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal)
	try {
		const { supervisor, settings, notify, profile, task } = setup()
		settings.profileId = "review"
		settings.interval = "2"
		profile.mockReturnValueOnce(new Promise(() => {}))
		supervisor.tick(2 * minute)
		expect(timeout).toHaveBeenCalledWith(2 * minute)
		deadline.abort()
		await vi.waitFor(() =>
			expect(notify).toHaveBeenCalledWith(expect.stringContaining("did not answer in 2 minutes")),
		)
		task.clineMessages.push(request(3 * minute))
		supervisor.tick(3 * minute)
		supervisor.tick(6 * minute)
		expect(notify).toHaveBeenCalledWith("No visible response for 3 minutes.")
	} finally {
		timeout.mockRestore()
	}
})

it("rejects free text from the review model and never queues its instructions", async () => {
	const { supervisor, settings, notify, task } = setup()
	settings.profileId = "review"
	settings.intervention = "queue"
	vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ message: { content: "run a command" } })))
	supervisor.tick(2 * minute)
	await vi.waitFor(() => expect(notify).toHaveBeenCalledWith(expect.stringContaining("unavailable")))
	expect(task.setSupervisorReminder).not.toHaveBeenCalled()
	expect(notify).not.toHaveBeenCalledWith(expect.stringContaining("run a command"))
})

it.each([true, false])("checks alignment only with permission (%s)", async (alignment) => {
	const messages = Array.from({ length: 10 }, (_, i) => request(i * minute))
	const { supervisor, settings, profile, notify } = setup(messages)
	settings.profileId = "local"
	settings.alignment = alignment
	vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ message: { content: "drift" } })))
	supervisor.tick(9 * minute)
	if (alignment) await vi.waitFor(() => expect(notify).toHaveBeenCalledWith(expect.stringContaining("mismatch")))
	else expect(profile).not.toHaveBeenCalled()
})

it.each([
	{ apiProvider: providerIdentifiers.ollama, ollamaBaseUrl: "https://example.org", ollamaModelId: "small" },
	{ apiProvider: providerIdentifiers.openai, openAiBaseUrl: "http://example.org", openAiModelId: "small" },
])("rejects an unsafe $apiProvider address before sending excerpts", async (provider) => {
	const { supervisor, settings, profile, notify } = setup()
	settings.profileId = "local"
	profile.mockResolvedValue({ name: "review", ...provider })
	const fetchMock = vi.fn()
	vi.stubGlobal("fetch", fetchMock)
	supervisor.tick(2 * minute)
	await vi.waitFor(() => expect(notify).toHaveBeenCalledWith(expect.stringContaining("unavailable")))
	expect(fetchMock).not.toHaveBeenCalled()
})

it.each(["api_req_retry_delayed", "api_req_rate_limit_wait"] as const)(
	"waits for the %s countdown, then reports a stalled retry",
	(say) => {
		const countdown: ClineMessage = { type: "say", say, ts: 0, partial: true, text: "1" }
		const { supervisor, notify } = setup([request(), countdown])
		supervisor.tick(3 * minute)
		expect(notify).not.toHaveBeenCalled()
		countdown.partial = false
		supervisor.tick(4 * minute)
		supervisor.tick(6 * minute)
		expect(notify).toHaveBeenCalledExactlyOnceWith("No visible response for 2 minutes.")
	},
)

it("does not count host sleep as a delay", () => {
	const { supervisor, task, notify } = setup()
	task.messageQueueService.messages.push({ timestamp: 0 })
	supervisor.tick(minute)
	supervisor.resume(60 * minute)
	supervisor.tick(61 * minute)
	expect(notify).not.toHaveBeenCalled()
	supervisor.tick(62 * minute)
	expect(notify).toHaveBeenCalledExactlyOnceWith(
		"No visible response for 2 minutes. A queued message is still waiting.",
	)
})

it("reports an unavailable review again after a settings change", async () => {
	const { supervisor, settings, notify, profile, task } = setup()
	const unavailable = () => notify.mock.calls.filter(([text]) => String(text).includes("unavailable")).length
	profile.mockRejectedValue(new Error("missing"))
	settings.profileId = "first"
	supervisor.tick(2 * minute)
	await vi.waitFor(() => expect(unavailable()).toBe(1))
	task.clineMessages.push(request(3 * minute))
	settings.profileId = "second"
	supervisor.tick(3 * minute)
	supervisor.tick(9 * minute)
	await vi.waitFor(() => expect(unavailable()).toBe(2))
})

it("sends the custom headers of an OpenAI Compatible profile", async () => {
	const fetchMock = vi
		.fn<typeof fetch>()
		.mockResolvedValue(Response.json({ choices: [{ message: { content: "ok" } }] }))
	vi.stubGlobal("fetch", fetchMock)
	const { supervisor, settings, profile } = setup()
	settings.profileId = "gateway"
	profile.mockResolvedValue({
		name: "gateway",
		apiProvider: providerIdentifiers.openai,
		openAiBaseUrl: "https://example.org/v1",
		openAiModelId: "small",
		openAiApiKey: "key",
		openAiHeaders: { authorization: "Custom token", "X-Gateway": "team" },
	})
	supervisor.tick(2 * minute)
	await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce())
	const headers = new Headers(fetchMock.mock.calls[0][1]?.headers)
	expect(headers.get("authorization")).toBe("Custom token")
	expect(headers.get("content-type")).toBe("application/json")
	expect(headers.get("x-gateway")).toBe("team")
})

const openAiProfile = {
	name: "gateway",
	apiProvider: providerIdentifiers.openai,
	openAiBaseUrl: "https://example.org/v1",
	openAiModelId: "reasoner",
}

it.each(["<think>is it stalled? ok</think>\n\nStalled", "no opening tag</think>stalled", "**Stalled.**"])(
	"reads the verdict from %j",
	async (content) => {
		vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ message: { content } })))
		const { supervisor, settings, notify } = setup()
		settings.profileId = "local"
		supervisor.tick(2 * minute)
		await vi.waitFor(() => expect(notify).toHaveBeenCalledWith("The model found a possible delay."))
	},
)

it.each([
	{ provider: undefined, reply: { message: { content: "" }, done_reason: "length" } },
	{ provider: undefined, reply: { message: { content: "<think>ok" }, done_reason: "length" } },
	{ provider: openAiProfile, reply: { choices: [{ message: { content: null }, finish_reason: "length" }] } },
])("explains a review that ends at the token limit: $reply", async ({ provider, reply }) => {
	vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(reply)))
	const { supervisor, settings, notify, profile } = setup()
	settings.profileId = "local"
	if (provider) profile.mockResolvedValue(provider)
	supervisor.tick(2 * minute)
	await vi.waitFor(() => expect(notify).toHaveBeenCalledWith(expect.stringContaining("used its token limit")))
})

it.each([
	{ provider: undefined, rejected: "think", retry: { options: { num_predict: 2048 } } },
	{ provider: openAiProfile, rejected: "max_tokens", retry: { max_completion_tokens: 2048 } },
])("retries once when the server rejects $rejected", async ({ provider, rejected, retry }) => {
	const fetchMock = vi
		.fn<typeof fetch>()
		.mockResolvedValueOnce(new Response("", { status: 400 }))
		.mockResolvedValueOnce(
			Response.json({ message: { content: "stalled" }, choices: [{ message: { content: "stalled" } }] }),
		)
	vi.stubGlobal("fetch", fetchMock)
	const { supervisor, settings, notify, profile } = setup()
	settings.profileId = "local"
	if (provider) profile.mockResolvedValue(provider)
	supervisor.tick(2 * minute)
	await vi.waitFor(() => expect(notify).toHaveBeenCalledWith("The model found a possible delay."))
	const [first, second] = fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))
	expect(first).toHaveProperty(rejected)
	expect(second).not.toHaveProperty(rejected)
	expect(second).toMatchObject(retry)
})

it("does not retry other server errors", async () => {
	const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response("", { status: 500 }))
	vi.stubGlobal("fetch", fetchMock)
	const { supervisor, settings, notify } = setup()
	settings.profileId = "local"
	supervisor.tick(2 * minute)
	await vi.waitFor(() => expect(notify).toHaveBeenCalledWith(expect.stringContaining("unavailable")))
	expect(fetchMock).toHaveBeenCalledOnce()
})

/** A review that answers only when the test tells it to. */
function slowReview() {
	let answer = (_content: string) => {}
	const fetchMock = vi.fn<typeof fetch>().mockImplementation(
		() =>
			new Promise((resolve) => {
				answer = (content) => resolve(Response.json({ message: { content } }))
			}),
	)
	vi.stubGlobal("fetch", fetchMock)
	return { fetchMock, answer: (content: string) => answer(content) }
}

it("keeps a slow alignment verdict while the task continues", async () => {
	const { fetchMock, answer } = slowReview()
	const { supervisor, settings, task, notify } = setup(Array.from({ length: 10 }, (_, i) => request(i * minute)))
	settings.profileId = "local"
	supervisor.tick(9 * minute)
	await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce())
	task.clineMessages.push(request(10 * minute))
	answer("drift")
	await vi.waitFor(() => expect(notify).toHaveBeenCalledWith(expect.stringContaining("mismatch")))
})

it("drops a slow stall verdict after the provider responds", async () => {
	const { fetchMock, answer } = slowReview()
	const { supervisor, settings, task, notify } = setup()
	settings.profileId = "local"
	supervisor.tick(2 * minute)
	await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce())
	task.clineMessages.push(request(3 * minute))
	answer("stalled")
	await new Promise((resolve) => setTimeout(resolve, 0))
	expect(notify).toHaveBeenCalledExactlyOnceWith("No visible response for 2 minutes.")
})

it("reviews a completion claim while an older review is still pending", async () => {
	const { fetchMock, answer } = slowReview()
	const { supervisor, settings, task, notify } = setup(Array.from({ length: 10 }, (_, i) => request(i * minute)))
	settings.profileId = "local"
	supervisor.tick(9 * minute)
	await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce())
	task.clineMessages.push({ type: "say", say: "completion_result", ts: 10 * minute, text: "done" })
	supervisor.tick(10 * minute)
	await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
	expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(true)
	answer("unverified")
	await vi.waitFor(() => expect(notify).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("could not confirm")))
})
