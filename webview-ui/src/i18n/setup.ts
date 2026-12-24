import i18next from "i18next"
import { initReactI18next } from "react-i18next"

/** The interface has one language. Date and time formats also use it. */
export const LANGUAGE = "en"

/**
 * A message file is a tree of strings, e.g.
 * `{ "errorBoundary": { "title": "Something went wrong" } }`.
 */
type Messages = { [key: string]: string | Messages }

// Example path: "./locales/en/common.json" -> namespace: "common"
const files = import.meta.glob<Messages>("./locales/en/*.json", { eager: true, import: "default" })
const namespaces = Object.fromEntries(
	Object.entries(files).map(([path, messages]) => [path.replace(/^.*\/|\.json$/g, ""), messages]),
)

void i18next.use(initReactI18next).init({
	lng: LANGUAGE,
	fallbackLng: LANGUAGE,
	debug: false,
	// Handed to `init` so the first render already resolves keys.
	resources: { [LANGUAGE]: namespaces },
	interpolation: {
		escapeValue: false, // React already escapes by default
	},
})

export default i18next
