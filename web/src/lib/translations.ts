import type { Locale } from './i18n'

const LOADERS: Record<Locale, () => Promise<{ default: Record<string, string> }>> = {
  en: () => import('./locales/en'),
  zh: () => import('./locales/zh'),
}

export const translations: Record<Locale, Record<string, string>> = {
  en: {},
  zh: {},
}

const loaded = new Set<Locale>()
const inflight = new Map<Locale, Promise<void>>()

let currentLocale: Locale = 'en'
let requestedLocale: Locale = 'en'
let revision = 0
const listeners = new Set<() => void>()

function notify() {
  revision += 1
  listeners.forEach((fn) => {
    fn()
  })
}

/**
 * Loads a locale's dictionary chunk on demand and populates `translations[locale]`.
 * Concurrent calls for the same locale share a single in-flight import.
 */
export function preloadLocale(locale: Locale): Promise<void> {
  if (loaded.has(locale)) return Promise.resolve()
  const pending = inflight.get(locale)
  if (pending) return pending
  const task = LOADERS[locale]()
    .then((mod) => {
      translations[locale] = mod.default
      loaded.add(locale)
      notify()
    })
    .finally(() => {
      inflight.delete(locale)
    })
  inflight.set(locale, task)
  return task
}

/**
 * Switches the active locale after ensuring its dictionary chunk is loaded.
 * Synchronous when the target locale is already cached; guards against stale
 * out-of-order switches when toggling quickly.
 */
export function loadLocale(locale: Locale): Promise<void> {
  requestedLocale = locale
  if (loaded.has(locale)) {
    currentLocale = locale
    notify()
    return Promise.resolve()
  }
  return preloadLocale(locale).then(() => {
    if (requestedLocale === locale) {
      currentLocale = locale
      notify()
    }
  })
}

export function setLocale(locale: Locale) {
  requestedLocale = locale
  currentLocale = locale
  notify()
  if (!loaded.has(locale)) {
    void preloadLocale(locale)
  }
}

export function getLocale(): Locale {
  return currentLocale
}

/**
 * Snapshot key for `useSyncExternalStore` so subscribers re-render both on
 * locale switches and when an async locale chunk finishes loading.
 */
export function getLocaleSnapshot(): string {
  return `${currentLocale}:${revision}`
}

// `vars` fills {placeholders}, e.g. t('results.rows', { n: 3 })
export function t(key: string, vars?: Record<string, string | number>): string {
  const text = translations[currentLocale]?.[key] ?? translations.en[key] ?? key
  if (!vars) return text
  return text.replace(/\{(\w+)\}/g, (m, name: string) => (name in vars ? String(vars[name]) : m))
}

export function subscribeLocale(fn: () => void): () => void {
  listeners.add(fn)
  return () => listeners.delete(fn)
}
