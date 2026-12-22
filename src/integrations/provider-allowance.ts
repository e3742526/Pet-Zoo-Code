import { execFile } from "node:child_process"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { z } from "zod"

import {
	ANTIGRAVITY_DEFAULT_EXECUTABLE,
	MUSE_CODE_DEFAULT_EXECUTABLE,
	providerIdentifiers,
	type AllowanceWindow,
	type ProviderAllowance,
	type ProviderSettings,
} from "@roo-code/types"

import { ANTIGRAVITY_SESSION_FLAGS, buildAntigravityEnvironment } from "../api/providers/antigravity"
import { resolveCliExecutable } from "../api/providers/cli-subscription/executable"
import { buildMuseEnvironment } from "../api/providers/muse-code"

const run = promisify(execFile)

const antigravityWindow = z.object({
	window: z.enum(["5h", "weekly"]),
	remaining_fraction: z.number().min(0).max(1),
	reset_time: z.string().optional(),
	disabled: z.boolean().optional(),
})
const antigravityReport = z.object({
	status: z.literal("SUCCESS"),
	num_turns: z.literal(0),
	command: z.object({
		name: z.literal("usage"),
		data: z.object({
			groups: z.array(z.object({ name: z.string().min(1), buckets: z.array(z.unknown()) })),
		}),
	}),
})
const museWindow = z.object({ usedPercent: z.number().nonnegative(), resetsAtMs: z.number().optional() })
const museReport = z.object({ schemaVersion: z.literal(1), allowance: z.record(z.string(), z.unknown()) })

export function parseAntigravityAllowance(payload: unknown): ProviderAllowance | undefined {
	const report = antigravityReport.safeParse(payload)
	if (!report.success) return undefined
	const groups = report.data.command.data.groups.flatMap(({ name, buckets }) => {
		const windows = buckets.flatMap((bucket): AllowanceWindow[] => {
			const parsed = antigravityWindow.safeParse(bucket)
			if (!parsed.success || parsed.data.disabled) return []
			const { window, remaining_fraction, reset_time } = parsed.data
			const reset = reset_time ? Date.parse(reset_time) : NaN
			return [
				{
					period: window === "weekly" ? "weekly" : "fiveHours",
					remainingPercent: remaining_fraction * 100,
					resetsAt: Number.isFinite(reset) ? reset : undefined,
				},
			]
		})
		return windows.length ? [{ label: name, windows }] : []
	})
	return groups.length ? groups : undefined
}

export function parseMuseAllowance(payload: unknown): ProviderAllowance | undefined {
	const report = museReport.safeParse(payload)
	if (!report.success) return undefined
	const { window, weekly } = report.data.allowance
	const windows = [
		fromUsedPercent("current", museWindow.safeParse(window).data),
		fromUsedPercent("weekly", museWindow.safeParse(weekly).data),
	].filter((window): window is AllowanceWindow => window !== undefined)
	return windows.length ? [{ windows }] : undefined
}

function fromUsedPercent(
	period: AllowanceWindow["period"],
	usage?: { usedPercent: number; resetsAt?: number; resetsAtMs?: number },
): AllowanceWindow | undefined {
	if (!usage || !Number.isFinite(usage.usedPercent) || usage.usedPercent < 0) return undefined
	const resetsAt = usage.resetsAt ?? usage.resetsAtMs
	return {
		period,
		remainingPercent: Math.max(0, 100 - usage.usedPercent),
		resetsAt: resetsAt !== undefined && Number.isFinite(new Date(resetsAt).getTime()) ? resetsAt : undefined,
	}
}

function parseSemver(version: string): [number, number, number] | undefined {
	const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version.trim())
	if (!match) return undefined
	return [Number(match[1]), Number(match[2]), Number(match[3])]
}

function isAtLeastVersion(version: [number, number, number], target: [number, number, number]): boolean {
	for (let index = 0; index < 3; index++) {
		if (version[index] !== target[index]) return version[index] > target[index]
	}
	return true
}

/** Builds the `agy` allowance arguments for a qualified version. */
export function buildAntigravityAllowanceArgs(version: [number, number, number]): string[] | undefined {
	if (!isAtLeastVersion(version, [1, 5, 20])) return undefined
	if (isAtLeastVersion(version, [1, 5, 22])) {
		// `agy usage --json` never relies on slash-command expansion and avoids model turns.
		return ["--settings", JSON.stringify({ modelProvider: "", notifications: false }), "usage", "--json"]
	}
	// On 1.5.20..1.5.21, override disableSlashCommands so `-p /usage` cannot be sent as a model prompt.
	const baseSettings = JSON.parse(ANTIGRAVITY_SESSION_FLAGS[1]) as Record<string, unknown>
	return [
		"--settings",
		JSON.stringify({ ...baseSettings, disableSlashCommands: false }),
		"-p",
		"/usage",
		"--output-format",
		"json",
		"--print-timeout",
		"5s",
	]
}

async function readCliAllowance(
	configured: string | undefined,
	defaultName: string,
	args: string[],
	env: NodeJS.ProcessEnv,
	parse: (payload: unknown) => ProviderAllowance | undefined,
): Promise<ProviderAllowance | undefined> {
	const executable = await resolveCliExecutable(configured, defaultName, defaultName)
	const cwd = await mkdtemp(path.join(tmpdir(), "dory-allowance-"))
	const options = { cwd, env, timeout: 8000, maxBuffer: 256 * 1024, windowsHide: true }
	try {
		let effectiveArgs = args
		if (defaultName === ANTIGRAVITY_DEFAULT_EXECUTABLE) {
			// Use the documented built-in command only on CLI versions qualified for it.
			const { stdout: version } = await run(executable, ["--version"], options)
			const parsedVersion = parseSemver(version)
			if (!parsedVersion) return undefined
			const allowanceArgs = buildAntigravityAllowanceArgs(parsedVersion)
			if (!allowanceArgs) return undefined
			effectiveArgs = allowanceArgs
		}
		const { stdout } = await run(executable, effectiveArgs, options)
		return parse(JSON.parse(stdout))
	} finally {
		await rm(cwd, { recursive: true, force: true })
	}
}

export async function fetchProviderAllowance(config: ProviderSettings): Promise<ProviderAllowance | undefined> {
	switch (config.apiProvider) {
		case providerIdentifiers.antigravity:
			return readCliAllowance(
				config.antigravityExecutablePath,
				ANTIGRAVITY_DEFAULT_EXECUTABLE,
				[...ANTIGRAVITY_SESSION_FLAGS, "-p", "/usage", "--output-format", "json", "--print-timeout", "5s"],
				buildAntigravityEnvironment(),
				parseAntigravityAllowance,
			)
		case providerIdentifiers.museCode:
			return readCliAllowance(
				config.museCodeExecutablePath,
				MUSE_CODE_DEFAULT_EXECUTABLE,
				["usage", "--json"],
				buildMuseEnvironment(),
				parseMuseAllowance,
			)
		case providerIdentifiers.mistralVibe: {
			const { fetchMistralVibeUsage } = await import("./mistral-vibe/usage")
			const window = fromUsedPercent("monthly", await fetchMistralVibeUsage(config.mistralVibeExecutablePath))
			return window ? [{ windows: [window] }] : undefined
		}
		case providerIdentifiers.openaiCodex: {
			const { openAiCodexOAuthManager } = await import("./openai-codex/oauth")
			const accessToken = await openAiCodexOAuthManager.getAccessToken()
			if (!accessToken) return undefined
			const { fetchOpenAiCodexRateLimitInfo } = await import("./openai-codex/rate-limits")
			const accountId = await openAiCodexOAuthManager.getAccountId()
			const { primary, secondary } = await fetchOpenAiCodexRateLimitInfo(accessToken, {
				accountId,
				signal: AbortSignal.timeout(8000),
			})
			const periods = { 300: "fiveHours", 1440: "daily", 10080: "weekly" } as const
			const windows = (
				[
					["primary", primary],
					["secondary", secondary],
				] as const
			).flatMap(([fallback, limit]) => {
				const duration = limit?.windowMinutes
				const period =
					duration === 300 || duration === 1440 || duration === 10080 ? periods[duration] : fallback
				const window = fromUsedPercent(period, limit)
				return window ? [window] : []
			})
			return windows.length ? [{ windows }] : undefined
		}
		default:
			return undefined
	}
}
