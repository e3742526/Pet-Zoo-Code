import { Trans } from "react-i18next"
import { renderHook, screen } from "@testing-library/react"

import { renderTranslated } from "./renderTranslated"

import { useAppTranslation } from "../TranslationContext"

const Consumer = () => {
	const { t, language } = useAppTranslation()

	return (
		<div>
			<span data-testid="label">{t("history:recentTasks")}</span>
			<span data-testid="trans">
				<Trans t={t} i18nKey="chat:about" />
			</span>
			<span data-testid="interpolated">{t("common:time_ago.days_ago", { count: 3 })}</span>
			<span data-testid="language">{language}</span>
		</div>
	)
}

describe("TranslationProvider", () => {
	it("provides messages with interpolation and the active language", () => {
		renderTranslated(<Consumer />)

		expect(screen.getByTestId("label")).toHaveTextContent("Recent Tasks")
		expect(screen.getByTestId("trans")).toHaveTextContent("Dory Code is a whole AI dev team in your editor")
		expect(screen.getByTestId("interpolated")).toHaveTextContent("3 days ago")
		expect(screen.getByTestId("language")).toHaveTextContent("en")
	})

	it("renders keys as-is without a provider", () => {
		const { result } = renderHook(() => useAppTranslation())

		expect(result.current.t("history:recentTasks")).toBe("history:recentTasks")
		expect(result.current.language).toBe("en")
	})
})
