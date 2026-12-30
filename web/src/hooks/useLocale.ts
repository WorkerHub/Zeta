import { useCallback, useSyncExternalStore } from 'react'
import type { Locale } from '../lib/i18n'
import { setStoredLocale } from '../lib/i18n'
import { getLocale, getLocaleSnapshot, loadLocale, subscribeLocale, t } from '../lib/translations'

export function useLocale() {
  // The snapshot includes a revision counter so components re-render both when switching locales
  // and when an asynchronously loaded locale chunk arrives.
  useSyncExternalStore(subscribeLocale, getLocaleSnapshot, getLocaleSnapshot)
  const locale = getLocale()

  const changeLocale = useCallback((l: Locale) => {
    setStoredLocale(l)
    void loadLocale(l)
  }, [])

  return { locale, t, changeLocale }
}
