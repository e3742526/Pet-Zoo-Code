import React, { createContext, useContext, ReactNode } from "react"
import type { TFunction } from "i18next"

import i18next, { LANGUAGE } from "./setup"

export type TranslationContextValue = {
	t: TFunction
	/** The locale for date and time formats. */
	language: string
}

// Create context for messages. Without a provider (isolated component tests) keys render as-is.
export const TranslationContext = createContext<TranslationContextValue>({
	t: ((key: string) => key) as TFunction,
	language: LANGUAGE,
})

// The language never changes, so one value serves every provider and keeps `t` stable.
const value: TranslationContextValue = { t: i18next.getFixedT(LANGUAGE), language: LANGUAGE }

const TranslationProvider: React.FC<{ children: ReactNode }> = ({ children }) => (
	<TranslationContext.Provider value={value}>{children}</TranslationContext.Provider>
)

// Custom hook for messages
export const useAppTranslation = () => useContext(TranslationContext)

export default TranslationProvider
