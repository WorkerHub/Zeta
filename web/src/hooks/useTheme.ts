import { useCallback, useEffect, useSyncExternalStore } from 'react'

export type Theme = 'auto' | 'light' | 'dark'

const STORAGE_KEY = 'theme'
const CYCLE: Theme[] = ['auto', 'light', 'dark']

function readStoredTheme(): Theme {
  try {
    const stored = localStorage.getItem(STORAGE_KEY)
    return CYCLE.find((t) => t === stored) ?? 'auto'
  } catch {
    return 'auto'
  }
}

function writeStoredTheme(theme: Theme) {
  try {
    localStorage.setItem(STORAGE_KEY, theme)
  } catch {}
}

function applyTheme(theme: Theme) {
  if (typeof document === 'undefined' || typeof window === 'undefined') return
  const html = document.documentElement
  const prefersDark = window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false
  const isDark = theme === 'dark' || (theme === 'auto' && prefersDark)
  if (isDark) {
    html.classList.add('dark')
  } else {
    html.classList.remove('dark')
  }
  const metaTheme = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')
  if (metaTheme) metaTheme.content = isDark ? '#211d1a' : '#f7f5f2'
}

// Single shared external store so multiple `useTheme()` callers (App, Query, AdminLayout) stay in
// sync and maintain at most one `prefers-color-scheme` listener.
let currentTheme: Theme = readStoredTheme()
const listeners = new Set<() => void>()
let mediaQueryAttached = false

function ensureMediaListener() {
  if (mediaQueryAttached || typeof window === 'undefined' || !window.matchMedia) return
  mediaQueryAttached = true
  const mq = window.matchMedia('(prefers-color-scheme: dark)')
  mq.addEventListener('change', () => {
    if (currentTheme === 'auto') applyTheme('auto')
  })
}

function setThemeStore(next: Theme) {
  currentTheme = next
  applyTheme(next)
  writeStoredTheme(next)
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function getSnapshot(): Theme {
  return currentTheme
}

export function useTheme() {
  const theme = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)

  useEffect(() => {
    ensureMediaListener()
    applyTheme(theme)
  }, [theme])

  const cycleTheme = useCallback(() => {
    const idx = CYCLE.indexOf(currentTheme)
    setThemeStore(CYCLE[(idx + 1) % CYCLE.length] as Theme)
  }, [])

  return { theme, cycleTheme }
}
