import { buildAntigravityAllowanceArgs, parseAntigravityAllowance, parseMuseAllowance } from "../provider-allowance"

function antigravityReport(buckets: unknown[]) {
	return {
		status: "SUCCESS",
		num_turns: 0,
		command: { name: "usage", data: { groups: [{ name: "Gemini Models", buckets }] } },
	}
}

it("uses Antigravity's reported fractions without treating an exhausted window as missing", () => {
	expect(
		parseAntigravityAllowance(
			antigravityReport([
				{ window: "weekly", remaining_fraction: 0 },
				{ window: "5h", remaining_fraction: 0.5, reset_time: "2026-12-01T12:00:00Z" },
				{ window: "5h", remaining_fraction: 0.8, disabled: true },
				{ window: "weekly", remaining_amount: 3 },
			]),
		),
	).toEqual([
		{
			label: "Gemini Models",
			windows: [
				{ period: "weekly", remainingPercent: 0 },
				{ period: "fiveHours", remainingPercent: 50, resetsAt: Date.UTC(2026, 11, 1, 12) },
			],
		},
	])
})

it.each([
	antigravityReport([]),
	antigravityReport([{ window: "5h", remaining_fraction: 1.4 }]),
	{ ...antigravityReport([{ window: "weekly", remaining_fraction: 0.5 }]), num_turns: 1 },
])("rejects an Antigravity response without a valid built-in usage report", (report) => {
	expect(parseAntigravityAllowance(report)).toBeUndefined()
})

it("reads Muse's percentage used and preserves a fully available or exhausted allowance", () => {
	expect(
		parseMuseAllowance({
			schemaVersion: 1,
			allowance: {
				window: { usedPercent: 0 },
				weekly: { usedPercent: 100, resetsAtMs: 1795996800000 },
			},
		}),
	).toEqual([
		{
			windows: [
				{ period: "current", remainingPercent: 100 },
				{ period: "weekly", remainingPercent: 0, resetsAt: 1795996800000 },
			],
		},
	])
	expect(parseMuseAllowance({ schemaVersion: 1, allowance: null })).toBeUndefined()
})

it("selects safe Antigravity allowance CLI arguments by version", () => {
	expect(buildAntigravityAllowanceArgs([1, 5, 19])).toBeUndefined()

	const legacyArgs = buildAntigravityAllowanceArgs([1, 5, 20])
	expect(legacyArgs).toBeDefined()
	expect(legacyArgs).toContain("-p")
	expect(legacyArgs).toContain("/usage")
	const legacySettings = JSON.parse(legacyArgs![legacyArgs!.indexOf("--settings") + 1]) as Record<string, unknown>
	expect(legacySettings.disableSlashCommands).toBe(false)

	const modernArgs = buildAntigravityAllowanceArgs([1, 5, 22])
	expect(modernArgs).toEqual([
		"--settings",
		JSON.stringify({ modelProvider: "", notifications: false }),
		"usage",
		"--json",
	])
})
