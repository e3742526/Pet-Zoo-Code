import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openAiCodexModels, applyLocalModels } from "@roo-code/types"
import { watchLocalModels, currentLocalModels } from "../runtime-catalog"

it("updates the extension provider and forwards only validated models to the webview", async () => {
	const dir = mkdtempSync(join(tmpdir(), "control-hooks-"))
	const path = join(dir, "models.json")
	vi.stubEnv("CONTROL_HOOKS_MODEL_FILE", path)
	const notify = vi.fn()
	const watcher = watchLocalModels(notify, 20)
	try {
		// Write immediately: a change that comes just after the start must not be missed.
		const row = { id: "gpt-9-test", adapter: "codex", context: 800, window: 400, unrelated: "discard" }
		writeFileSync(path, JSON.stringify({ schema: 1, models: [row] }))
		await vi.waitFor(() => expect(openAiCodexModels).toHaveProperty([row.id, "contextWindow"], 400))
		expect(notify).toHaveBeenCalledWith(currentLocalModels())
		expect(currentLocalModels()).not.toContain("discard")
		writeFileSync(path, "{")
		await vi.waitFor(() => expect(currentLocalModels()).toBe(""))
		expect(openAiCodexModels).not.toHaveProperty(row.id)
	} finally {
		watcher.dispose()
		applyLocalModels("")
		vi.unstubAllEnvs()
		rmSync(dir, { recursive: true })
	}
})
