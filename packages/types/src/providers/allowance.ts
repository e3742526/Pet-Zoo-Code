import { providerIdentifiers } from "../provider-identifiers.js"
import type { ProviderNameWithRetired } from "../provider-settings.js"

const allowanceProviders = [
	providerIdentifiers.antigravity,
	providerIdentifiers.museCode,
	providerIdentifiers.mistralVibe,
	providerIdentifiers.openaiCodex,
] as const

export type AllowanceProvider = (typeof allowanceProviders)[number]

export function supportsProviderAllowance(
	provider: ProviderNameWithRetired | undefined,
): provider is AllowanceProvider {
	return allowanceProviders.some((candidate) => candidate === provider)
}

export type AllowanceWindow = {
	period: "current" | "fiveHours" | "daily" | "weekly" | "monthly" | "primary" | "secondary"
	remainingPercent: number
	resetsAt?: number
}

export type ProviderAllowance = { label?: string; windows: AllowanceWindow[] }[]
