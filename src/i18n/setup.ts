import fs from "fs"
import path from "path"

import i18next, { type Resource } from "i18next"

/** Reads the English message files that the build copies next to the bundle. */
function loadMessages(): Resource {
	const directory = path.join(__dirname, "i18n", "locales", "en")
	const namespaces: Resource[string] = {}

	try {
		for (const file of fs.readdirSync(directory)) {
			if (!file.endsWith(".json") || file.startsWith(".")) continue

			const filePath = path.join(directory, file)
			try {
				namespaces[path.basename(file, ".json")] = JSON.parse(fs.readFileSync(filePath, "utf8"))
			} catch (error) {
				console.error(`Error loading message file ${filePath}:`, error)
			}
		}
	} catch (error) {
		console.error("Error loading messages:", error)
	}

	return { en: namespaces }
}

// Tests assert on keys, so they load no messages.
void i18next.init({
	lng: "en",
	fallbackLng: "en",
	debug: false,
	resources: process.env.NODE_ENV === "test" ? {} : loadMessages(),
	interpolation: {
		escapeValue: false,
	},
})

export default i18next
