import TranslationProvider from "@/i18n/TranslationContext"
import { fireEvent, render, screen } from "@/utils/test-utils"
import { EXTERNAL_LINKS } from "@/constants/externalLinks"
import { vscode } from "@/utils/vscode"

import Announcement from "../Announcement"

vi.mock("@src/utils/vscode", () => ({
	vscode: {
		postMessage: vi.fn(),
	},
}))

vi.mock("@roo/package", () => ({
	Package: {
		version: "4.5.6",
	},
}))

function renderAnnouncement(hideAnnouncement = vi.fn()) {
	return render(
		<TranslationProvider>
			<Announcement hideAnnouncement={hideAnnouncement} />
		</TranslationProvider>,
	)
}

describe("Announcement", () => {
	it("renders the announcement title and highlights", () => {
		renderAnnouncement()

		expect(screen.getByText("Dory Code 4.5.6 Released")).toBeInTheDocument()
		expect(screen.getByText("What is new in Dory Code v4.5.6")).toBeInTheDocument()
		expect(
			screen.getByText(
				"🔌 Models: Use Gemini 3.8 Flash and the new Gemini 4 Carbon, Hydrogen, and Neon models. Set xhigh thinking on Gemini.",
			),
		).toBeInTheDocument()
		expect(
			screen.getByText(
				"🌐 Responses API: Turn on Responses API support for OpenAI Compatible providers. Reasoning with tool use works on endpoints that require it.",
			),
		).toBeInTheDocument()
		expect(
			screen.getByText(
				"🔧 Fixes: Vertex Gemini requests no longer end on a model turn. Gemini thought signatures stay intact through LiteLLM. Ollama tasks condense at the configured context limit.",
			),
		).toBeInTheDocument()
	})

	it("omits the Zoo Pass promotion", () => {
		renderAnnouncement()

		expect(screen.getAllByRole("listitem")).toHaveLength(3)
		expect(screen.queryByText(/Zoo Pass/)).not.toBeInTheDocument()
	})

	it("identifies the GitHub link as the upstream project", () => {
		renderAnnouncement()

		expect(screen.getByRole("dialog")).toHaveTextContent("View the upstream project on GitHub.")
		expect(screen.getByRole("dialog")).not.toHaveTextContent("Zoo Code")
		expect(screen.getByRole("link", { name: "GitHub" })).toHaveAttribute("href", EXTERNAL_LINKS.GITHUB_REPO)
	})

	it("posts each announcement link to the extension host exactly once", () => {
		renderAnnouncement()

		fireEvent.click(screen.getByRole("link", { name: "GitHub" }))
		fireEvent.click(screen.getByRole("link", { name: "X" }))
		fireEvent.click(screen.getByRole("link", { name: "Discord" }))
		fireEvent.click(screen.getByRole("link", { name: "Reddit" }))

		expect(vscode.postMessage).toHaveBeenCalledTimes(4)
		expect(vscode.postMessage).toHaveBeenNthCalledWith(1, { type: "openExternal", url: EXTERNAL_LINKS.GITHUB_REPO })
		expect(vscode.postMessage).toHaveBeenNthCalledWith(2, { type: "openExternal", url: "https://x.com/ZooCodeDev" })
		expect(vscode.postMessage).toHaveBeenNthCalledWith(3, {
			type: "openExternal",
			url: "https://discord.gg/VxfP4Vx3gX",
		})
		expect(vscode.postMessage).toHaveBeenNthCalledWith(4, {
			type: "openExternal",
			url: "https://www.reddit.com/r/ZooCode/",
		})
	})

	// VS Code's webview bootstrap intercepts clicks on any anchor with an href
	// at the document level and never checks defaultPrevented, so the
	// announcement links must stop propagation to avoid opening twice.
	it("keeps announcement link clicks from reaching the document level", () => {
		const documentClick = vi.fn()
		document.addEventListener("click", documentClick)

		try {
			render(
				<div>
					<a href="#control">control</a>
					<TranslationProvider>
						<Announcement hideAnnouncement={vi.fn()} />
					</TranslationProvider>
				</div>,
			)

			fireEvent.click(screen.getByRole("link", { name: "GitHub" }))
			expect(documentClick).not.toHaveBeenCalled()

			fireEvent.click(screen.getByText("control"))
			expect(documentClick).toHaveBeenCalledTimes(1)
		} finally {
			document.removeEventListener("click", documentClick)
		}
	})

	it("hides the announcement when the dialog closes", () => {
		const hideAnnouncement = vi.fn()
		renderAnnouncement(hideAnnouncement)

		fireEvent.keyDown(document.body, { key: "Escape" })

		expect(hideAnnouncement).toHaveBeenCalledTimes(1)
	})
})
