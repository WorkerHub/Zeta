import type { Context, MiddlewareHandler } from 'hono'
import { getCookie } from 'hono/cookie'
import {
  verifyAccessToken,
  verifyHistoryServerSessionToken,
  verifyMasterUiSessionToken,
  verifySparkUiSessionToken,
  verifyWorkerUiSessionToken,
} from '../lib/auth'
import { KV } from '../lib/kv'
import { matchesMount } from '../lib/spark-proxy-guard'
import {
  SPARK_MASTER_MOUNT,
  SPARK_MASTER_SESSION_COOKIE,
  SPARK_WORKER_MOUNT,
  SPARK_WORKER_SESSION_COOKIE,
} from '../lib/spark-worker-link'
import type { Env, Variables } from '../types'

type Ctx = Context<{ Bindings: Env; Variables: Variables }>

// Returns the verified payload, or null if the token is invalid or was issued before the
// user's sessions were invalidated (password/role/email change, deletion).
async function authenticate(c: Ctx) {
  const isSparkUi = matchesMount(c.req.path, '/spark-ui')
  if (isSparkUi) {
    const cookie = getCookie(c, 'spark_ui_session')
    if (cookie) {
      const session = await verifySparkUiSessionToken(cookie, c.env)
      if (session && !(await c.env.KV.get(KV.jtiDeny(session.jti)))) {
        const invalidatedAt = await c.env.KV.get(KV.sessionInvalidatedAt(session.sub))
        if (!invalidatedAt || session.iat > parseInt(invalidatedAt, 10)) {
          return {
            sub: session.sub,
            role: session.role,
            iat: session.iat,
            exp: session.exp,
            type: 'access' as const,
            jti: session.jti,
          }
        }
      }
    }
  }

  const isSparkHistory = matchesMount(c.req.path, '/spark-history')
  if (isSparkHistory) {
    const cookie = getCookie(c, 'spark_history_session')
    if (cookie) {
      const session = await verifyHistoryServerSessionToken(cookie, c.env)
      if (session && !(await c.env.KV.get(KV.jtiDeny(session.jti)))) {
        const invalidatedAt = await c.env.KV.get(KV.sessionInvalidatedAt(session.sub))
        if (!invalidatedAt || session.iat > parseInt(invalidatedAt, 10)) {
          return {
            sub: session.sub,
            role: session.role,
            iat: session.iat,
            exp: session.exp,
            type: 'access' as const,
            jti: session.jti,
          }
        }
      }
    }
  }

  const isSparkWorker = matchesMount(c.req.path, SPARK_WORKER_MOUNT)
  if (isSparkWorker) {
    const cookie = getCookie(c, SPARK_WORKER_SESSION_COOKIE)
    if (cookie) {
      const session = await verifyWorkerUiSessionToken(cookie, c.env)
      if (session && !(await c.env.KV.get(KV.jtiDeny(session.jti)))) {
        const invalidatedAt = await c.env.KV.get(KV.sessionInvalidatedAt(session.sub))
        if (!invalidatedAt || session.iat > parseInt(invalidatedAt, 10)) {
          return {
            sub: session.sub,
            role: session.role,
            iat: session.iat,
            exp: session.exp,
            type: 'access' as const,
            jti: session.jti,
          }
        }
      }
    }
  }

  const isSparkMaster = matchesMount(c.req.path, SPARK_MASTER_MOUNT)
  if (isSparkMaster) {
    const cookie = getCookie(c, SPARK_MASTER_SESSION_COOKIE)
    if (cookie) {
      const session = await verifyMasterUiSessionToken(cookie, c.env)
      if (session && !(await c.env.KV.get(KV.jtiDeny(session.jti)))) {
        const invalidatedAt = await c.env.KV.get(KV.sessionInvalidatedAt(session.sub))
        if (!invalidatedAt || session.iat > parseInt(invalidatedAt, 10)) {
          return {
            sub: session.sub,
            role: session.role,
            iat: session.iat,
            exp: session.exp,
            type: 'access' as const,
            jti: session.jti,
          }
        }
      }
    }
  }

  const authHeader = c.req.header('Authorization')?.replace(/^Bearer\s+/i, '')
  if (authHeader) {
    const payload = await verifyAccessToken(authHeader, c.env)
    if (!payload) return null
    const invalidatedAt = await c.env.KV.get(KV.sessionInvalidatedAt(payload.sub))
    if (invalidatedAt && payload.iat <= parseInt(invalidatedAt, 10)) return null
    return payload
  }
  return null
}

export const requireAuth: MiddlewareHandler<{ Bindings: Env; Variables: Variables }> = async (c, next) => {
  const payload = await authenticate(c)
  if (!payload) return c.json({ error: 'Unauthorized' }, 401)
  c.set('userId', payload.sub)
  c.set('userRole', payload.role)
  await next()
}

export const requireAdmin: MiddlewareHandler<{ Bindings: Env; Variables: Variables }> = async (c, next) => {
  const payload = await authenticate(c)
  if (!payload) return c.json({ error: 'Unauthorized' }, 401)
  if (payload.role !== 'admin') return c.json({ error: 'Forbidden' }, 403)
  c.set('userId', payload.sub)
  c.set('userRole', payload.role)
  await next()
}
