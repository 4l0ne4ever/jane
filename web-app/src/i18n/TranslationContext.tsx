import React, { ReactNode, useEffect, useCallback, useMemo, useState } from "react"
import i18next, { loadLanguage, loadTranslations } from "./setup"
import { useGeneralSetting } from "@/hooks/useGeneralSetting"
import { TranslationContext } from "./context"

// Translation provider component
export const TranslationProvider: React.FC<{ children: ReactNode }> = ({ children }) => {
	// Get the current language from general settings
	const { currentLanguage } = useGeneralSetting()

	// Load translations once when the component mounts
	useEffect(() => {
		try {
			loadTranslations()
		} catch (error) {
			console.error("Failed to load translations:", error)
		}
	}, [])

	// Update language when currentLanguage changes
	// Other languages load on demand; re-render once one has arrived.
	const [loadedLanguage, setLoadedLanguage] = useState(i18next.language)
	useEffect(() => {
		if (!currentLanguage) return
		let cancelled = false
		void loadLanguage(currentLanguage)
			.then(() => {
				if (cancelled) return
				i18next.changeLanguage(currentLanguage)
				setLoadedLanguage(currentLanguage)
			})
			.catch((error) => {
				console.error("Failed to load language:", currentLanguage, error)
			})
		return () => {
			cancelled = true
		}
	}, [currentLanguage])

	// Memoize the translation function; updates identity when language finishes loading
	const translate = useCallback(
		(key: string, options?: Record<string, unknown>) => {
			void loadedLanguage
			return i18next.t(key, options)
		},
		[loadedLanguage],
	)

	const contextValue = useMemo(
		() => ({
			t: translate,
			i18n: i18next,
		}),
		[translate],
	)

	return (
		<TranslationContext.Provider value={contextValue}>
			{children}
		</TranslationContext.Provider>
	)
}

export default TranslationProvider
