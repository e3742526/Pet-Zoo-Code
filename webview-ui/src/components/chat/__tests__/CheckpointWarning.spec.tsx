// pnpm --filter @roo-code/vscode-webview test src/components/chat/__tests__/CheckpointWarning.spec.tsx

import { fireEvent, screen } from "@testing-library/react"

import { renderTranslated } from "@src/i18n/__tests__/renderTranslated"

import { CheckpointWarning } from "../CheckpointWarning"

describe("CheckpointWarning", () => {
	it.each([
		["WAIT_TIMEOUT", "Waited 15 seconds for checkpoint initialization."],
		["INIT_TIMEOUT", "Checkpoint initialization has taken more than 15 seconds"],
	] as const)("renders the %s message with the timeout", (type, expected) => {
		renderTranslated(<CheckpointWarning warning={{ type, timeout: 15 }} />)

		expect(screen.getByText(expected, { exact: false })).toBeInTheDocument()
	})

	it("opens the checkpoint settings from the inline link", () => {
		const postMessage = vi.spyOn(window, "postMessage")
		renderTranslated(<CheckpointWarning warning={{ type: "WAIT_TIMEOUT", timeout: 15 }} />)

		fireEvent.click(screen.getByText("the checkpoint settings"))

		expect(postMessage).toHaveBeenCalledWith(
			{ type: "action", action: "settingsButtonClicked", values: { section: "checkpoints" } },
			"*",
		)
		postMessage.mockRestore()
	})
})
