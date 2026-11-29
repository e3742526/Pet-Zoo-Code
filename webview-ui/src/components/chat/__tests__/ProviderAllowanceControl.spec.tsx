import { providerIdentifiers, type ProviderAllowance } from "@roo-code/types"

import { act, fireEvent, render, screen } from "@src/utils/test-utils"
import { vscode } from "@src/utils/vscode"

import { ProviderAllowanceControl } from "../ProviderAllowanceControl"

vi.mock("@src/utils/vscode", () => ({ vscode: { postMessage: vi.fn() } }))

const allowance: ProviderAllowance = [
	{ label: "Gemini Models", windows: [{ period: "fiveHours", remainingPercent: 0 }] },
]

function currentRequest() {
	const [message] = vi.mocked(vscode.postMessage).mock.lastCall ?? []
	expect(message?.type).toBe("requestProviderAllowance")
	return message?.requestId
}

function respond(requestId: string | undefined, providerAllowance?: ProviderAllowance) {
	act(() =>
		window.dispatchEvent(
			new MessageEvent("message", {
				data: { type: "providerAllowance", requestId, providerAllowance },
			}),
		),
	)
}

it("shows a real zero balance and hides the control if refreshing no longer returns usage", () => {
	render(<ProviderAllowanceControl provider={providerIdentifiers.antigravity} profileId="google" />)
	expect(screen.queryByRole("button", { name: "chat:providerAllowance.title" })).toBeNull()

	respond(currentRequest(), allowance)
	fireEvent.click(screen.getByRole("button", { name: "chat:providerAllowance.title" }))
	expect(screen.getByRole("meter", { name: "chat:providerAllowance.period.fiveHours" })).toHaveProperty("value", 0)

	fireEvent.click(screen.getByRole("button", { name: "chat:providerAllowance.refresh" }))
	respond(currentRequest())
	expect(screen.queryByRole("button", { name: "chat:providerAllowance.title" })).toBeNull()
})

it("ignores a response for the previous profile", () => {
	const { rerender } = render(
		<ProviderAllowanceControl key="google" provider={providerIdentifiers.antigravity} profileId="google" />,
	)
	const previousRequest = currentRequest()
	rerender(<ProviderAllowanceControl key="muse" provider={providerIdentifiers.museCode} profileId="muse" />)
	const pending = currentRequest()
	expect(pending).not.toBe(previousRequest)
	respond(previousRequest, allowance)
	expect(screen.queryByRole("button", { name: "chat:providerAllowance.title" })).toBeNull()

	respond(pending, [{ windows: [{ period: "weekly", remainingPercent: 50 }] }])
	expect(screen.getByRole("button", { name: "chat:providerAllowance.title" })).toBeVisible()
})
