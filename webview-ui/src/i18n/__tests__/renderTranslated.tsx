import React from "react"

import TranslationProvider from "@src/i18n/TranslationContext"

import {
	makeExtensionState,
	renderWithExtensionState,
	type RenderWithExtensionStateOptions,
} from "@src/utils/test-utils"

/**
 * Render `ui` under the real TranslationProvider (kept out of test-utils so specs that mock
 * react-i18next do not load i18next).
 */
export const renderTranslated = (ui: React.ReactElement, { state, ...options }: RenderWithExtensionStateOptions = {}) =>
	renderWithExtensionState(<TranslationProvider>{ui}</TranslationProvider>, {
		state: makeExtensionState(state),
		...options,
	})
