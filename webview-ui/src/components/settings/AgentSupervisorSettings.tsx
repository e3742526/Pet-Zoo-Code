import {
	DEFAULT_AGENT_SUPERVISOR,
	providerIdentifiers,
	type AgentSupervisorSettings as Settings,
	type ProviderSettingsEntry,
} from "@roo-code/types"
import { useAppTranslation } from "@/i18n/TranslationContext"
import { SearchableSetting } from "./SearchableSetting"

export function AgentSupervisorSettings({
	value = DEFAULT_AGENT_SUPERVISOR,
	profiles,
	onChange,
}: {
	value?: Settings
	profiles: ProviderSettingsEntry[]
	onChange: (settings: Settings) => void
}) {
	const { t } = useAppTranslation()
	const local = profiles.filter(
		(p) => p.apiProvider === providerIdentifiers.ollama || p.apiProvider === providerIdentifiers.lmstudio,
	)
	const compatible = profiles.filter((p) => p.apiProvider === providerIdentifiers.openai)
	const choices = [...local, ...compatible]
	const checkbox = (key: "enabled" | "stalls" | "repetition" | "alignment" | "completion") => (
		<label className="flex items-center gap-2" key={key}>
			<input
				type="checkbox"
				data-testid={`supervisor-${key}`}
				checked={value[key]}
				onChange={(e) => onChange({ ...value, [key]: e.currentTarget.checked })}
			/>
			{t(`settings:supervisor.${key}`)}
		</label>
	)
	const select = (key: "interval" | "intervention", options: string[]) => (
		<label className="flex flex-col gap-1">
			{t(`settings:supervisor.${key}`)}
			<select
				className="w-full rounded border border-vscode-input-border bg-vscode-input-background px-2 py-1 text-vscode-input-foreground"
				value={value[key]}
				onChange={(e) => onChange({ ...value, [key]: e.currentTarget.value })}>
				{options.map((option) => (
					<option key={option} value={option}>
						{t(`settings:supervisor.options.${option}`)}
					</option>
				))}
			</select>
		</label>
	)
	return (
		<SearchableSetting settingId="notifications-supervisor">
			<div className="flex flex-col gap-2">
				{checkbox("enabled")}
				<div className="text-vscode-descriptionForeground text-sm">{t("settings:supervisor.description")}</div>
				{value.enabled && (
					<>
						<label className="flex flex-col gap-1">
							{t("settings:supervisor.profile")}
							<select
								data-testid="supervisor-profile"
								className="w-full rounded border border-vscode-input-border bg-vscode-input-background px-2 py-1 text-vscode-input-foreground"
								value={value.profileId}
								onChange={(e) => onChange({ ...value, profileId: e.currentTarget.value })}>
								<option value="">{t("settings:supervisor.rules")}</option>
								{value.profileId && !choices.some((p) => p.id === value.profileId) && (
									<option value={value.profileId}>{t("settings:supervisor.missing")}</option>
								)}
								{choices.map((p) => (
									<option key={p.id} value={p.id}>
										{p.name} ({p.apiProvider})
									</option>
								))}
							</select>
						</label>
						<div className="text-vscode-descriptionForeground text-sm">
							{t("settings:supervisor.privacy")}
						</div>
						{select("interval", ["adaptive", "2", "5", "10"])}
						{checkbox("stalls")}
						{checkbox("repetition")}
						{value.profileId && checkbox("alignment")}
						{value.profileId && checkbox("completion")}
						{select("intervention", ["notify", "suggest", "queue"])}
						<div className="text-vscode-descriptionForeground text-sm">
							{t("settings:supervisor.permission")}
						</div>
					</>
				)}
			</div>
		</SearchableSetting>
	)
}
