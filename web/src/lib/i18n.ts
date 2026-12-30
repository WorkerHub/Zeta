export type Locale = 'en' | 'zh'

const STORAGE_KEY = 'locale'

export function getStoredLocale(): Locale {
  try {
    const stored = localStorage.getItem(STORAGE_KEY)
    if (stored === 'zh' || stored === 'en') return stored
  } catch {}
  const browser = (typeof navigator !== 'undefined' ? navigator.language : '').toLowerCase()
  if (browser.startsWith('zh')) return 'zh'
  return 'en'
}

export function setStoredLocale(locale: Locale) {
  try {
    localStorage.setItem(STORAGE_KEY, locale)
  } catch {}
}
