import { createInstance } from "i18next"

import common from "../locales/en/common.json"

it("renders the checkpoint errors and restart consent", async () => {
	const messages = createInstance()
	await messages.init({
		lng: "en",
		fallbackLng: false,
		resources: { en: { common } },
		interpolation: { escapeValue: false },
	})

	expect(messages.t("common:errors.checkpoint_restore_failed", { error: "specific failure" })).toContain(
		"specific failure",
	)
	expect(messages.t("common:errors.checkpoint_missing", { commitHash: "abc123" })).toContain("abc123")
	expect(common.errors.checkpoint_invalid_hash).toBeTruthy()
	expect(common.checkpoints.restart_after_restore_failure).toBeTruthy()
	expect(common.checkpoints.restart).toBeTruthy()
})
