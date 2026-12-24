import React from "react"
import { screen } from "@/utils/test-utils"

import { renderTranslated } from "@src/i18n/__tests__/renderTranslated"
import { EXTERNAL_LINKS } from "@/constants/externalLinks"

import { IssueFooter } from "../IssueFooter"

vi.mock("@vscode/webview-ui-toolkit/react", () => ({
	VSCodeLink: ({ children, href, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement>) => (
		<a href={href} {...props}>
			{children}
		</a>
	),
}))

describe("IssueFooter", () => {
	it("links marketplace issue reporting to the Zoo Code repository", () => {
		renderTranslated(<IssueFooter />)

		expect(screen.getByRole("link", { name: "Open a GitHub issue" })).toHaveAttribute(
			"href",
			EXTERNAL_LINKS.MARKETPLACE_ISSUE,
		)
	})
})
