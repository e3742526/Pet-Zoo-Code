import type { ProviderSettings } from "@roo-code/types"

export type TaskExecutionContext = {
	mode: string
	apiConfigName: string | undefined
	apiConfiguration: ProviderSettings
}

export type SavedModeProfile = {
	name?: string
	apiConfiguration: ProviderSettings
}

export function selectHandoffExecutionContext(
	parent: TaskExecutionContext,
	requestedMode: string,
	parentMode: string,
	lockApiConfigAcrossModes: boolean,
	savedModeProfile?: SavedModeProfile,
): TaskExecutionContext {
	if (requestedMode !== parentMode && !lockApiConfigAcrossModes && savedModeProfile?.apiConfiguration.apiProvider) {
		return {
			mode: requestedMode,
			apiConfigName: savedModeProfile.name,
			apiConfiguration: structuredClone(savedModeProfile.apiConfiguration),
		}
	}

	return {
		mode: requestedMode,
		apiConfigName: parent.apiConfigName,
		apiConfiguration: structuredClone(parent.apiConfiguration),
	}
}

export function getEffectiveTaskApiConfiguration(
	apiConfiguration: ProviderSettings,
	handoffExecutionContext?: TaskExecutionContext,
): ProviderSettings {
	return handoffExecutionContext?.apiConfiguration ?? apiConfiguration
}

/** A profile lookup can commit only for the same live attempt that started it. */
export function canCommitTaskProviderFallback({
	failedConfiguration,
	currentConfiguration,
	startGeneration,
	currentGeneration,
	inactive,
	alreadySwitched,
}: {
	failedConfiguration: ProviderSettings
	currentConfiguration: ProviderSettings
	startGeneration: number
	currentGeneration: number
	inactive: boolean
	alreadySwitched: boolean
}): boolean {
	return (
		!inactive &&
		!alreadySwitched &&
		failedConfiguration === currentConfiguration &&
		startGeneration === currentGeneration
	)
}
