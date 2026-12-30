import { type Context, Hono } from 'hono'
import { getCookie } from 'hono/cookie'
import { createMasterUiSessionToken, createWorkerUiSessionToken } from './auth'
import { tables } from './db'
import { openSecret } from './secrets'
import { normalizeSparkAccess, type SparkAccess } from './spark-access'
import {
  isSparkProxyActionAllowed,
  sanitizeProxyRequestHeaders,
  sanitizeProxyResponseHeaders,
} from './spark-proxy-guard'
import {
  rewriteSparkFixedHostLinksInJson,
  SPARK_MASTER_MOUNT,
  SPARK_MASTER_SESSION_COOKIE,
  SPARK_WORKER_MOUNT,
  SPARK_WORKER_SESSION_COOKIE,
} from './spark-worker-link'
import type { Permission } from './sql-guard'
import { requireAuth } from '../middleware/auth'
import { isSecure } from '../middleware/security'
import type { DatabaseRow, Env, Variables } from '../types'

type Ctx = Context<{ Bindings: Env; Variables: Variables }>

export interface SparkProxySessionPayload {
  sub: string
  db: string
}

export interface SparkProxyConfig {
  /** Human-readable service name used in error messages and logs (e.g. "Spark UI"). */
  serviceName: string
  /** Mount path prefix, e.g. "/spark-ui" or "/spark-worker". */
  mount: string
  /** Signed HttpOnly session cookie name scoped to `mount`. */
  cookieName: string
  /** Extracts the upstream base URL and Bearer platform token from normalized Spark access. */
  extractTarget: (access: SparkAccess) => { url: string; token: string } | null
  /** Signs this proxy's primary session cookie token. */
  createSessionToken: (
    opts: { userId: string; role: 'admin' | 'member'; databaseId: string },
    env: Env
  ) => Promise<string>
  /** Verifies this proxy's primary session cookie token. */
  verifySessionToken: (token: string, env: Env) => Promise<SparkProxySessionPayload | null>
  /** Companion cookies to establish alongside the primary cookie so cross-service links work. */
  companionCookies: ReadonlyArray<'worker' | 'master'>
  /** Whether a first-hit `?db=<id>` preserves the request subpath/query or redirects to `${mount}/`. */
  preserveDeepLinkOnFirstHit: boolean
  /** Optional transform applied to the normalized remainder path before proxying (e.g. strip /proxy/<appId>). */
  transformRemainder?: (remainder: string) => string
  /** Optional hook to adjust sanitized response headers before returning (e.g. force text/plain on raw /log). */
  adjustResponseHeaders?: (resHeaders: Headers, remainder: string) => void
  rewriteLocation: (location: string, upstreamUrl: string, requestUrl: string) => string
  rewriteHtml: (html: string, upstreamUrl: string, requestUrl: string) => string
}

interface ResolvedTarget {
  db: DatabaseRow
  url: string
  token: string
  permission: Permission | 'admin'
}

export function createSparkProxyRoutes(config: SparkProxyConfig): {
  proxy: Hono<{ Bindings: Env; Variables: Variables }>
  api: Hono<{ Bindings: Env; Variables: Variables }>
} {
  const {
    serviceName,
    mount,
    cookieName,
    extractTarget,
    createSessionToken,
    verifySessionToken,
    companionCookies,
    preserveDeepLinkOnFirstHit,
    transformRemainder,
    adjustResponseHeaders,
    rewriteLocation,
    rewriteHtml,
  } = config

  async function resolveTargetDatabase(c: Ctx, databaseId: string): Promise<ResolvedTarget | Response> {
    const T = tables(c.env)
    const db = await c.env.DB.prepare(`SELECT * FROM ${T.d1_databases} WHERE id = ?1 AND is_active = 1`)
      .bind(databaseId)
      .first<DatabaseRow>()
    if (!db) return c.json({ error: 'Database not found' }, 404)
    if (db.kind !== 'spark') return c.json({ error: 'Database is not a Spark database' }, 404)
    if (!db.connection_secret) return c.json({ error: `${serviceName} not configured` }, 404)

    let parsed: unknown
    try {
      const raw = await openSecret(c.env, db.connection_secret)
      parsed = JSON.parse(raw)
    } catch {
      return c.json({ error: `${serviceName} not configured` }, 404)
    }
    const accessResult = normalizeSparkAccess(parsed)
    const target = accessResult.ok ? extractTarget(accessResult.access) : null
    if (!target) return c.json({ error: `${serviceName} not configured` }, 404)

    const userId = c.get('userId')
    const role = c.get('userRole')
    let permission: Permission | 'admin' = 'admin'
    if (role !== 'admin') {
      const permRow = await c.env.DB.prepare(
        `SELECT permission FROM ${T.user_database_permissions} WHERE user_id = ?1 AND database_id = ?2`
      )
        .bind(userId, db.id)
        .first<{ permission: string }>()
      if (!permRow || !['read', 'write', 'write_drop', 'manage'].includes(permRow.permission)) {
        return c.json({ error: 'Forbidden' }, 403)
      }
      permission = permRow.permission as Permission
    }

    return { db, url: target.url, token: target.token, permission }
  }

  async function setSessionCookies(c: Ctx, databaseId: string): Promise<void> {
    const tokenInput = { userId: c.get('userId'), role: c.get('userRole'), databaseId }
    const secure = isSecure(c)
    const cookieFlags = (path: string) =>
      `HttpOnly; Path=${path}; Max-Age=86400; SameSite=Lax${secure ? '; Secure' : ''}`

    const primaryToken = await createSessionToken(tokenInput, c.env)
    c.header('Set-Cookie', `${cookieName}=${primaryToken}; ${cookieFlags(mount)}`)

    for (const companion of companionCookies) {
      if (companion === 'worker') {
        const workerToken = await createWorkerUiSessionToken(tokenInput, c.env)
        c.header('Set-Cookie', `${SPARK_WORKER_SESSION_COOKIE}=${workerToken}; ${cookieFlags(SPARK_WORKER_MOUNT)}`, {
          append: true,
        })
      } else if (companion === 'master') {
        const masterToken = await createMasterUiSessionToken(tokenInput, c.env)
        c.header('Set-Cookie', `${SPARK_MASTER_SESSION_COOKIE}=${masterToken}; ${cookieFlags(SPARK_MASTER_MOUNT)}`, {
          append: true,
        })
      }
    }
  }

  function extractRemainder(pathname: string): string {
    let remainder = pathname.slice(mount.length)
    if (!remainder || remainder === '/') return '/'
    if (!remainder.startsWith('/')) remainder = `/${remainder}`
    return remainder
  }

  const api = new Hono<{ Bindings: Env; Variables: Variables }>()
  api.use('*', requireAuth)
  api.post('/session', async (c) => {
    const body = await c.req.json<{ db?: unknown }>().catch(() => null)
    if (!body || typeof body.db !== 'string' || !body.db.trim()) {
      return c.json({ error: 'db is required' }, 400)
    }

    const resolved = await resolveTargetDatabase(c, body.db.trim())
    if (resolved instanceof Response) return resolved

    await setSessionCookies(c, resolved.db.id)
    return c.body(null, 204)
  })

  const proxy = new Hono<{ Bindings: Env; Variables: Variables }>()
  proxy.use('*', requireAuth)
  proxy.all('*', async (c) => {
    const dbParam = c.req.query('db')

    // First hit: ?db=<id>. Establish the scoped session cookie(s) and strip ?db= via 302.
    if (dbParam) {
      const resolved = await resolveTargetDatabase(c, dbParam)
      if (resolved instanceof Response) return resolved

      await setSessionCookies(c, resolved.db.id)
      if (!preserveDeepLinkOnFirstHit) {
        return c.redirect(`${mount}/`, 302)
      }
      const reqUrl = new URL(c.req.url)
      const remainder = extractRemainder(reqUrl.pathname)
      reqUrl.searchParams.delete('db')
      const searchString = reqUrl.searchParams.toString()
      return c.redirect(`${mount}${remainder}${searchString ? `?${searchString}` : ''}`, 302)
    }

    // Subsequent requests: parse databaseId from signed cookie and bind it to the authenticated caller.
    const cookie = getCookie(c, cookieName)
    if (!cookie) return c.json({ error: 'Unauthorized' }, 401)
    const session = await verifySessionToken(cookie, c.env)
    if (!session || session.sub !== c.get('userId')) {
      return c.json({ error: 'Unauthorized' }, 401)
    }

    const resolved = await resolveTargetDatabase(c, session.db)
    if (resolved instanceof Response) return resolved

    const reqUrl = new URL(c.req.url)
    let remainder = extractRemainder(reqUrl.pathname)
    if (transformRemainder) remainder = transformRemainder(remainder)

    if (!isSparkProxyActionAllowed(c.req.method, remainder, c.get('userRole'), resolved.permission)) {
      return c.json({ error: 'Forbidden' }, 403)
    }

    const targetUrl = `${resolved.url}${remainder}${reqUrl.search}`
    const forwardHeaders = sanitizeProxyRequestHeaders(c.req.raw.headers)
    forwardHeaders.set('Authorization', `Bearer ${resolved.token}`)
    forwardHeaders.set('X-Forwarded-Context', mount)
    forwardHeaders.set('X-Forwarded-Prefix', mount)
    forwardHeaders.set('X-Forwarded-Proto', reqUrl.protocol.replace(':', ''))
    forwardHeaders.set('X-Forwarded-Host', reqUrl.host)

    const fetchInit: RequestInit = {
      method: c.req.method,
      headers: forwardHeaders,
      redirect: 'manual',
    }
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
      fetchInit.body = c.req.raw.body
      ;(fetchInit as RequestInit & { duplex?: string }).duplex = 'half'
    }

    let proxyRes: Response
    try {
      proxyRes = await fetch(targetUrl, fetchInit)
    } catch (err) {
      console.error(`${serviceName} proxy request failed:`, err instanceof Error ? err.message : String(err))
      return c.json({ error: `${serviceName} service unreachable` }, 502)
    }

    const resHeaders = sanitizeProxyResponseHeaders(proxyRes.headers)
    if (adjustResponseHeaders) adjustResponseHeaders(resHeaders, remainder)

    const loc = resHeaders.get('location')
    if (loc) {
      resHeaders.set('location', rewriteLocation(loc, resolved.url, c.req.url))
    }

    const contentType = resHeaders.get('content-type') || ''
    if (contentType.includes('text/html') || contentType.includes('application/xhtml+xml')) {
      const rawHtml = await proxyRes.text()
      const rewrittenHtml = rewriteHtml(rawHtml, resolved.url, c.req.url)
      return new Response(rewrittenHtml, {
        status: proxyRes.status,
        statusText: proxyRes.statusText,
        headers: resHeaders,
      })
    }

    if (contentType.includes('application/json')) {
      const rawJson = await proxyRes.text()
      let sanitizedJson = rawJson
      try {
        const parsedTarget = new URL(resolved.url)
        const fullBase = `${parsedTarget.origin}${parsedTarget.pathname.replace(/\/+$/, '')}`
        if (sanitizedJson.includes(fullBase)) sanitizedJson = sanitizedJson.replaceAll(fullBase, mount)
        if (sanitizedJson.includes(parsedTarget.origin)) {
          sanitizedJson = sanitizedJson.replaceAll(parsedTarget.origin, mount)
        }
      } catch {}
      sanitizedJson = rewriteSparkFixedHostLinksInJson(sanitizedJson)
      return new Response(sanitizedJson, {
        status: proxyRes.status,
        statusText: proxyRes.statusText,
        headers: resHeaders,
      })
    }

    return new Response(proxyRes.body, {
      status: proxyRes.status,
      statusText: proxyRes.statusText,
      headers: resHeaders,
    })
  })

  return { proxy, api }
}
