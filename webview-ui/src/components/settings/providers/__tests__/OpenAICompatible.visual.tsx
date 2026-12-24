import { expect, test } from "../../../../../playwright/coverage-fixture"
import { mountedStory } from "../../../../../playwright/mounted-story"
import { applyVisualTheme, visualThemes } from "../../../../../playwright/themes"

for (const theme of visualThemes) {
	test(`renders a populated Extra Body editor in the VS Code ${theme.name} theme`, async ({ mount, page }) => {
		await page.evaluate(() => Object.assign(globalThis, { z: undefined, z$1: undefined }))
		const component = mountedStory(await mount("openai-compatible-extra-body"))
		await applyVisualTheme(page, theme)

		await expect.poll(() => component.getByTestId("openai-extra-body-input").isVisible()).toBe(true)

		await component.evaluate(async () => {
			await document.fonts.ready
			await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
		})

		await expect(component).toHaveScreenshot(`openai-compatible-extra-body-${theme.name}.png`)
	})
}
