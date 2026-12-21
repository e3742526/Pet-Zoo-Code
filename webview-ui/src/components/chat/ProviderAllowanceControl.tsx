import { useCallback, useEffect, useRef, useState } from "react"
import { Gauge } from "lucide-react"

import type { AllowanceProvider, ExtensionMessage, ProviderAllowance } from "@roo-code/types"

import { Button, Popover, PopoverContent, PopoverTrigger } from "@src/components/ui"
import { useRooPortal } from "@src/components/ui/hooks/useRooPortal"
import { enabledSelectorTriggerClassName, selectorTriggerClassName } from "@src/components/ui/selectorTriggerStyles"
import { useAppTranslation } from "@src/i18n/TranslationContext"
import { cn } from "@src/lib/utils"
import { vscode } from "@src/utils/vscode"

/** A request must stay finished this long before the allowance is read again. */
const TURN_SETTLE_MS = 2_000

export function ProviderAllowanceControl({
	provider,
	profileId,
	busy = false,
}: {
	provider: AllowanceProvider
	profileId: string
	/** True while a model request runs. */
	busy?: boolean
}) {
	const { t } = useAppTranslation()
	const portal = useRooPortal("roo-portal")
	const [allowance, setAllowance] = useState<ProviderAllowance>()
	const [refreshing, setRefreshing] = useState(false)
	const request = useRef<{ id: string; timeout: ReturnType<typeof setTimeout> }>()
	const usedSinceRefresh = useRef(false)

	const refresh = useCallback(() => {
		if (request.current) clearTimeout(request.current.timeout)
		const id = crypto.randomUUID()
		setRefreshing(true)
		request.current = {
			id,
			timeout: setTimeout(() => {
				request.current = undefined
				setRefreshing(false)
				setAllowance(undefined)
			}, 20_000),
		}
		vscode.postMessage({
			type: "requestProviderAllowance",
			requestId: id,
			providerAllowanceProfile: { provider, profileId },
		})
	}, [provider, profileId])

	useEffect(() => {
		const onMessage = ({ data }: MessageEvent<ExtensionMessage>) => {
			const pending = request.current
			if (data.type !== "providerAllowance" || !pending || data.requestId !== pending.id) return
			clearTimeout(pending.timeout)
			request.current = undefined
			setRefreshing(false)
			setAllowance(data.providerAllowance)
		}
		window.addEventListener("message", onMessage)
		refresh()
		return () => {
			window.removeEventListener("message", onMessage)
			if (request.current) clearTimeout(request.current.timeout)
			request.current = undefined
		}
	}, [refresh])

	// A turn changes the allowance, and some CLIs report none until the first turn of a window.
	useEffect(() => {
		if (busy) {
			usedSinceRefresh.current = true
			return
		}
		if (!usedSinceRefresh.current) return
		const timer = setTimeout(() => {
			usedSinceRefresh.current = false
			refresh()
		}, TURN_SETTLE_MS)
		return () => clearTimeout(timer)
	}, [busy, refresh])

	if (!allowance?.length) return null

	return (
		<Popover>
			<PopoverTrigger
				aria-label={t("chat:providerAllowance.title")}
				className={cn(
					"inline-flex shrink-0 items-center gap-1 px-1.5 py-1 text-xs",
					selectorTriggerClassName,
					enabledSelectorTriggerClassName,
				)}>
				<Gauge className="size-3.5" aria-hidden="true" />
				{t("chat:providerAllowance.button")}
			</PopoverTrigger>
			<PopoverContent
				aria-label={t("chat:providerAllowance.title")}
				container={portal}
				align="end"
				side="top"
				className="max-w-[calc(100vw-24px)] w-64 max-h-[60vh] overflow-y-auto p-3">
				<div className="flex items-center justify-between gap-2 pb-2">
					<span className="font-medium">{t("chat:providerAllowance.title")}</span>
					<Button type="button" variant="secondary" size="sm" onClick={refresh} disabled={refreshing}>
						{t("chat:providerAllowance.refresh")}
					</Button>
				</div>
				<div className="flex flex-col gap-3" aria-busy={refreshing}>
					{allowance.map(({ label, windows }) => (
						<div key={label ?? provider} className="flex flex-col gap-2">
							{label && <div className="font-medium">{label}</div>}
							{windows.map(({ period, remainingPercent, resetsAt }) => {
								const label = t(`chat:providerAllowance.period.${period}`)
								return (
									<div key={period} className="flex flex-col gap-0.5 text-xs">
										<div className="flex flex-wrap justify-between gap-x-3">
											<span>{label}</span>
											<span>
												{t("chat:providerAllowance.remaining", {
													percent: Math.round(remainingPercent),
												})}
											</span>
										</div>
										<meter
											className="h-2 w-full"
											aria-label={label}
											min={0}
											max={100}
											value={remainingPercent}
										/>
										{resetsAt !== undefined && (
											<span className="text-vscode-descriptionForeground">
												{t("chat:providerAllowance.reset", {
													time: new Intl.DateTimeFormat(undefined, {
														dateStyle: "medium",
														timeStyle: "short",
													}).format(resetsAt),
												})}
											</span>
										)}
									</div>
								)
							})}
						</div>
					))}
				</div>
			</PopoverContent>
		</Popover>
	)
}
