import { applyLocalModels } from "@roo-code/types"
import { lstatSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { isAbsolute, join } from "node:path"

function catalogPath(): string {
	return process.env.CONTROL_HOOKS_MODEL_FILE ?? join(homedir(), ".control-hooks", "models-v1.json")
}

function readCatalog(): string {
	try {
		const file = catalogPath()
		if (!isAbsolute(file)) return ""
		const stat = lstatSync(file)
		if (!stat.isFile() || stat.size > 262144) return ""
		return readFileSync(file, "utf8")
	} catch {
		return ""
	}
}

let catalog = ""
export function currentLocalModels() {
	return catalog
}

export function watchLocalModels(notify: (text: string) => void, interval = 5000) {
	const refresh = () => {
		const next = applyLocalModels(readCatalog())
		if (catalog !== next) {
			catalog = next
			notify(next)
		}
	}
	refresh()
	// `fs.watchFile` records its first state asynchronously and can miss a change that comes before it.
	const timer = setInterval(refresh, interval)
	timer.unref()
	return { dispose: () => clearInterval(timer) }
}
