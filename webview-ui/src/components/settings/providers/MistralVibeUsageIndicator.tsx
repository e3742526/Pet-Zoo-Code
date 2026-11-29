import { useEffect, useRef, useState } from "react"
import type { ExtensionMessage, MistralVibeUsage } from "@roo-code/types"

import { Button } from "@src/components/ui"
import { useAppTranslation } from "@src/i18n/TranslationContext"
import { vscode } from "@src/utils/vscode"

type UsageState = MistralVibeUsage | "loading" | "inactive" | "unavailable" | undefined

export function MistralVibeUsageIndicator() {
	const { t } = useAppTranslation()
	const [usage, setUsage] = useState<UsageState>()
	const requestId = useRef<string | undefined>(undefined)

	useEffect(() => {
		const listener = (event: MessageEvent<ExtensionMessage>) => {
			const message = event.data
			if (message.type !== "mistralVibeUsage" || !requestId.current || requestId.current !== message.requestId) {
				return
			}
			requestId.current = undefined
			setUsage(message.mistralVibeUsage ?? (message.success === false ? "inactive" : "unavailable"))
		}
		window.addEventListener("message", listener)
		return () => window.removeEventListener("message", listener)
	}, [])

	const label = t("settings:providers.cliSubscription.vibeUsage.label")
	const budget = typeof usage === "object" ? usage : undefined

	return (
		<div className="flex flex-col gap-2">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<span className="font-medium">{label}</span>
				<Button
					type="button"
					variant="secondary"
					size="sm"
					disabled={usage === "loading"}
					onClick={() => {
						requestId.current = crypto.randomUUID()
						setUsage("loading")
						vscode.postMessage({ type: "requestMistralVibeUsage", requestId: requestId.current })
					}}>
					{t("settings:providers.cliSubscription.vibeUsage.check")}
				</Button>
			</div>
			<div role="status" className="text-sm text-vscode-descriptionForeground">
				{budget ? (
					<div className="flex flex-col gap-1">
						<progress
							className="w-full"
							aria-label={label}
							max={100}
							value={Math.min(budget.usedPercent, 100)}
						/>
						<span>
							{t("settings:providers.cliSubscription.vibeUsage.used", {
								percent: new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(
									budget.usedPercent,
								),
							})}
						</span>
						{budget.resetsAt !== undefined && (
							<span>
								{t("settings:providers.cliSubscription.vibeUsage.reset", {
									date: new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(
										budget.resetsAt,
									),
								})}
							</span>
						)}
						{budget.payAsYouGo && (
							<span>{t("settings:providers.cliSubscription.vibeUsage.payAsYouGo")}</span>
						)}
					</div>
				) : (
					usage && t(`settings:providers.cliSubscription.vibeUsage.${usage}`)
				)}
			</div>
		</div>
	)
}
