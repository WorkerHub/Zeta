import { createContext, useContext, useEffect, useState, useCallback, type ReactNode } from 'react'
import type { User } from '../types'
import { clearClientSessionState, clearSession, getCurrentUser, setCurrentUser, setSession } from '../lib/auth'
import { profileApi, authApi, tryRefresh } from '../lib/api'

interface AuthContext {
  user: User | null
  loading: boolean
  login: (token: string, user: User) => void
  logout: () => Promise<void>
  refresh: () => Promise<void>
}

const Ctx = createContext<AuthContext | null>(null)

// Shared single-flight restore promise so React StrictMode double-mount never triggers two
// concurrent POST /api/auth/refresh rotations.
let bootRefreshPromise: Promise<User | null> | null = null

async function restoreSessionOnce(): Promise<User | null> {
  if (bootRefreshPromise) return bootRefreshPromise
  bootRefreshPromise = (async () => {
    try {
      const ok = await tryRefresh()
      if (!ok) {
        clearSession()
        return null
      }
      const me = await profileApi.me()
      setCurrentUser(me)
      return me
    } catch {
      clearSession()
      return null
    } finally {
      bootRefreshPromise = null
    }
  })()
  return bootRefreshPromise
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(getCurrentUser())
  const [loading, setLoading] = useState(!getCurrentUser())

  const login = useCallback((token: string, u: User) => {
    setSession(token, u)
    setUser(u)
  }, [])

  const logout = useCallback(async () => {
    await authApi.logout().catch(() => {})
    clearSession()
    clearClientSessionState()
    setUser(null)
    window.location.href = '/login'
  }, [])

  const refresh = useCallback(async () => {
    const me = await restoreSessionOnce()
    setUser(me)
  }, [])

  // On mount: try to restore session via refresh cookie
  useEffect(() => {
    if (getCurrentUser()) {
      setLoading(false)
      return
    }
    let active = true
    restoreSessionOnce()
      .then((me) => {
        if (active) setUser(me)
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [])

  return <Ctx.Provider value={{ user, loading, login, logout, refresh }}>{children}</Ctx.Provider>
}

export function useAuthContext(): AuthContext {
  const ctx = useContext(Ctx)
  if (!ctx) throw new Error('useAuthContext must be inside AuthProvider')
  return ctx
}
