import { CliProcessError } from "../../../api/providers/cli-subscription/process"
import type { ApiMessage } from "../../task-persistence/apiMessages"
import { isTaskProviderFailure, portableFailoverHistory } from "../taskProviderFailover"

describe("task provider failover", () => {
	it.each([
		[{ statusCode: 503 }, true],
		[{ status: 404 }, true],
		[{ status: 403 }, false],
		[{ status: 400, error: { code: "model_not_found" } }, true],
		[{ status: 400, error: { code: "context_length_exceeded" } }, false],
		[{ status: 400, error: { code: "content_policy_violation" } }, false],
		[new Error("Request failed", { cause: { code: "ECONNRESET" } }), true],
		[new Error("Muse Code model failed", { cause: { code: "server_error" } }), true],
		[new Error("An unstructured message that mentions server_error"), false],
		[new CliProcessError("Antigravity produced no output", "inactive"), true],
		[new CliProcessError("Antigravity request was cancelled", "aborted"), false],
		[{ name: "AbortError" }, false],
		[new Error("The assistant returned no messages"), false],
	])("classifies structured failure %j", (error, eligible) => {
		expect(isTaskProviderFailure(error)).toBe(eligible)
	})

	it("keeps completed tool pairs and removes only prior provider-specific reasoning", () => {
		const toolUse = { type: "tool_use" as const, id: "call_1", name: "read_file", input: { path: "test.txt" } }
		const old: ApiMessage = {
			role: "assistant",
			messageId: "old",
			id: "old-response",
			reasoning_details: [{ type: "reasoning.encrypted", data: "opaque" }],
			content: [{ type: "thinking", thinking: "prior", signature: "opaque" }, toolUse],
		}
		const result: ApiMessage = {
			role: "user",
			content: [{ type: "tool_result", tool_use_id: "call_1", content: "ok" }],
		}
		const current: ApiMessage = {
			role: "assistant",
			messageId: "new",
			content: [
				{ type: "thinking", thinking: "current", signature: "backup" },
				{ type: "text", text: "next" },
			],
		}
		const messages = [old, result, current]
		expect(portableFailoverHistory(messages, new Set(["old"]))).toEqual([
			{ role: "assistant", messageId: "old", content: [toolUse] },
			result,
			current,
		])
		expect(old).toHaveProperty("reasoning_details")
	})
})
