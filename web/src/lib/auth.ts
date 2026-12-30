// ── Auth state (in-memory only, never localStorage) ───────────────────────────

import type { User } from '../types'

let accessToken: string | null = null
let currentUser: User | null = null

export function getAccessToken(): string | null {
  return accessToken
}

export function setAccessToken(token: string): void {
  accessToken = token
}

export function setCurrentUser(user: User): void {
  currentUser = user
}

export function setSession(token: string, user: User): void {
  accessToken = token
  currentUser = user
}

export function clearSession(): void {
  accessToken = null
  currentUser = null
}

// Clears tab-local and persisted UI session state belonging to the previous user (connected target
// badges, MySQL USE pins, Spark selected/connected profile maps, active notebook pointer).
export function clearClientSessionState(): void {
  try {
    const keys: string[] = []
    for (let i = 0; i < sessionStorage.length; i++) {
      const k = sessionStorage.key(i)
      if (k?.startsWith('zeta:')) keys.push(k)
    }
    for (const k of keys) sessionStorage.removeItem(k)
  } catch {}
  try {
    localStorage.removeItem('zeta_active_notebook')
  } catch {}
}

export function getCurrentUser(): User | null {
  return currentUser
}

export function isAuthenticated(): boolean {
  return accessToken !== null
}
