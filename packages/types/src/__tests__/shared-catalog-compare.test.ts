/**
 * Read-only comparison with the control-hooks model catalog. It changes nothing.
 * Each provider here is compared with the contract for the same route: an API
 * provider with the documented API limits, a CLI or subscription provider with
 * the limits recorded for that route.
 *
 * A limit above the contract fails. A lower limit is a product budget and is
 * reported only. A route without a record is unknown: the API figure is still an
 * upper bound for it, but it is listed as unrecorded, not as a match.
 *
 * The catalog is read from a local checkout and is not copied here:
 *
 *   CONTROL_HOOKS_CATALOG=/path/to/control-hooks/catalog/models.source.json \
 *     pnpm --dir packages/types exec vitest run src/__tests__/shared-catalog-compare.test.ts
 *
 * Without the variable only the comparison logic is tested.
 */
import { readFileSync } from "node:fs"

import type { ModelInfo } from "../model.js"
import { withCatalog } from "../providers/catalog-defaults.js"
import { providerIdentifiers } from "../provider-identifiers.js"
import {
	anthropicModels,
	antigravityModels,
	openAiCodexModels,
	openAiNativeModels,
	xaiModels,
} from "../providers/index.js"

interface RouteLimit {
	usable_percent?: number
	context_window: number
	max_context_window?: number
	max_output?: number
}

interface CatalogRecord {
	aliases?: string[]
	id: string
	family: string
	status: string
	context_window: number | null
	max_output: number | null
	roster?: { wire_id?: string }
	route_limits?: Record<string, RouteLimit>
}

interface Provider {
	family: string
	/** The control-hooks adapter for this route. Not set for a provider API. */
	route?: string
	models: Record<string, Pick<ModelInfo, "maxTokens" | "contextWindow">>
}

const PROVIDERS: Record<string, Provider> = {
	[providerIdentifiers.anthropic]: { family: "anthropic", models: anthropicModels },
	[providerIdentifiers.openaiNative]: { family: "openai", models: openAiNativeModels },
	[providerIdentifiers.openaiCodex]: { family: "openai", route: "codex", models: openAiCodexModels },
	[providerIdentifiers.xai]: { family: "xai", models: xaiModels },
	[providerIdentifiers.antigravity]: { family: "google", route: "agy", models: antigravityModels },
}

function compareCatalog(providers: Record<string, Provider>, records: CatalogRecord[]) {
	const report = {
		above: [] as string[],
		below: [] as string[],
		unrecorded: [] as string[],
		absent: [] as string[],
	}
	for (const [name, { family, route, models }] of Object.entries(providers)) {
		for (const record of records) {
			if (record.status !== "maintained" || record.family !== family) continue
			const id = record.roster?.wire_id ?? record.id
			const model = models[id]
			if (!model) {
				report.absent.push(`${name}/${id}`)
				continue
			}
			const limit = route ? record.route_limits?.[route] : undefined
			if (route && !limit) report.unrecorded.push(`${name}/${id}`)
			const context = limit?.max_context_window ?? limit?.context_window ?? record.context_window
			const output = limit?.max_output ?? record.max_output
			for (const [field, ours, shared] of [
				["context", model.contextWindow, context],
				["output", model.maxTokens, output],
			] as const) {
				if (!ours || !shared || ours === shared) continue
				report[ours > shared ? "above" : "below"].push(`${name}/${id} ${field} ${ours}, contract ${shared}`)
			}
		}
	}
	return report
}

describe("shared catalog comparison", () => {
	it("fills missing wire IDs without replacing a native budget or default ordering", () => {
		const native = { contextWindow: 300, supportsPromptCache: true }
		const merged = withCatalog("anthropic", { "claude-opus-5-6": native })
		expect(Object.keys(merged)[0]).toBe("claude-opus-5-6")
		expect(merged["claude-opus-5-6"]).toBe(native)
		expect(merged["claude-sonnet-5-6"].contextWindow).toBeGreaterThan(0)
	})

	it.each(["claude-sonnet-5-6", "claude-opus-5-6"] as const)(
		"keeps the generated cache rates and sampling settings aligned with the native entry for %s",
		(id) => {
			const fallback = withCatalog("anthropic", {})[id]
			const { inputPrice, outputPrice, cacheReadsPrice, cacheWritesPrice, supportsTemperature } =
				anthropicModels[id]
			expect(fallback).toMatchObject({
				inputPrice,
				outputPrice,
				cacheReadsPrice,
				cacheWritesPrice,
				supportsTemperature,
			})
		},
	)

	it("compares each provider with the contract for its own route", () => {
		const record = (id: string, extra: Partial<CatalogRecord> = {}): CatalogRecord => ({
			id,
			family: "f",
			status: "maintained",
			context_window: 100,
			max_output: 10,
			...extra,
		})
		const model = (contextWindow: number, maxTokens = 10) => ({ contextWindow, maxTokens })
		const records = [
			record("m-1.0", {
				roster: { wire_id: "m-1-0" },
				route_limits: { cli: { context_window: 30, max_context_window: 60 } },
			}),
			record("no-output-limit", { max_output: null }),
			record("other-family", { family: "g" }),
			record("retired", { status: "catalog_only" }),
		]
		expect(
			compareCatalog(
				{
					api: { family: "f", models: { "m-1-0": model(100, 20), "no-output-limit": model(80, 99) } },
					cli: { family: "f", route: "cli", models: { "m-1-0": model(100), "no-output-limit": model(100) } },
					empty: { family: "f", models: { "m-1-0": model(100) } },
				},
				records,
			),
		).toEqual({
			above: ["api/m-1-0 output 20, contract 10", "cli/m-1-0 context 100, contract 60"],
			below: ["api/no-output-limit context 80, contract 100"],
			unrecorded: ["cli/no-output-limit"],
			absent: ["empty/no-output-limit"],
		})
	})

	const path = process.env.CONTROL_HOOKS_CATALOG
	const cases = process.env.CONTROL_HOOKS_CASES
	it.skipIf(!cases)("matches shared route windows and budgets", () => {
		const { models }: { models: CatalogRecord[] } = JSON.parse(readFileSync(path!, "utf8"))
		const scenarios = JSON.parse(readFileSync(cases!, "utf8"))
		expect(scenarios.length).toBeGreaterThan(0)
		for (const c of scenarios) {
			if (c.retired) {
				expect(models.some((m) => m.status === "maintained" && m.id === c.id)).toBe(false)
				continue
			}
			const model = models.find((m) => m.status === "maintained" && m.id === c.id)!
			expect(model.roster?.wire_id ?? model.id).toBe(c.wire ?? c.id)
			if (c.alias) expect(model.aliases).toContain(c.alias)
			const route = model.route_limits?.[c.route]
			const initial = route?.context_window ?? null
			const maximum = route?.max_context_window ?? initial
			const usable = maximum === null ? null : Math.floor((maximum * (route?.usable_percent ?? 100)) / 100)
			const effective = usable === null ? null : Math.min(usable, c.budget)
			expect([model.context_window, initial, maximum, usable, effective]).toEqual([
				c.provider,
				c.default,
				c.maximum,
				c.usable,
				c.effective,
			])
		}
		process.stdout.write(`CONTROL_HOOKS_CASES_PASSED=${scenarios.length}\n`)
	})

	it.skipIf(!path)("records no limit above the control-hooks contract", () => {
		const source = JSON.parse(readFileSync(path!, "utf-8")) as { models: CatalogRecord[] }
		expect(source.models.some((r) => r.status === "maintained")).toBe(true)
		const report = compareCatalog(PROVIDERS, source.models)
		process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
		expect(report.above).toEqual([])
	})
})
