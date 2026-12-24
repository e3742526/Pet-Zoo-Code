import i18next from "./setup"

/**
 * Get an English message by its key. The extension has no other language.
 *
 * @param key The message key, can use namespace with colon, e.g. "common:welcome"
 * @param options Options for interpolation or pluralization
 * @returns The message
 */
export function t(key: string, options?: Record<string, unknown>): string {
	return i18next.t(key, options)
}

export default i18next
