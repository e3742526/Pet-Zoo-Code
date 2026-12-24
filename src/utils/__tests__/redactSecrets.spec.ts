// npx vitest run utils/__tests__/redactSecrets.spec.ts

import { redactSecrets } from "../redactSecrets"

describe("redactSecrets", () => {
	it.each([
		["https://user:pass@example.com/a", "https://[REDACTED]@example.com/a"],
		["git+ssh://user:pass@example.com", "git+ssh://[REDACTED]@example.com"],
		["see .https://user:pass@example.com", "see .https://[REDACTED]@example.com"],
		["url=https://user:pass@example.com", "url=https://[REDACTED]@example.com"],
		["API_TOKEN=abc", "API_TOKEN=[REDACTED]"],
		["my-client-secret: 'a b'", "my-client-secret: [REDACTED]"],
		['--password="a b" next', "--password=[REDACTED] next"],
		['{"apiKey":"abc","name":"kept"}', '{"apiKey":[REDACTED],"name":"kept"}'],
		["pwd = abc", "pwd = [REDACTED]"],
		["Authorization: Bearer abc", "Authorization: Bearer [REDACTED]"],
	])("redacts %j", (text, expected) => {
		expect(redactSecrets(text)).toBe(expected)
	})

	it.each(["https://example.com/a", "tokenizer = fast", "monkey: banana", "a-b-c.d"])("keeps %j", (text) => {
		expect(redactSecrets(text)).toBe(text)
	})

	it.each(["a-", "a.", "a+"])("reads a long run of %j in linear time", (unit) => {
		const text = unit.repeat(200_000)
		const start = performance.now()

		expect(redactSecrets(text)).toBe(text)

		// Quadratic matching needs more than 100 seconds for this input.
		expect(performance.now() - start).toBeLessThan(5_000)
	})
})
