import { type Context, Hono } from 'hono'
import { getCookie } from 'hono/cookie'
import { createMasterUiSessionToken, createWorkerUiSessionToken, verifyWorkerUiSessionToken } from '../lib/auth'
import { tables } from '../lib/db'
import { openSecret } from '../lib/secrets'
import { normalizeSparkAccess } from '../lib/spark-access'
import {
  rewriteSparkFixedHostLink,
  rewriteSparkFixedHostLinksInJson,
  SPARK_MASTER_MOUNT,
  SPARK_MASTER_SESSION_COOKIE,
  SPARK_WORKER_MOUNT,
  SPARK_WORKER_SESSION_COOKIE,
} from '../lib/spark-worker-link'
import { requireAuth } from '../middleware/auth'
import { isSecure } from '../middleware/security'
import type { DatabaseRow, Env, Variables } from '../types'

// ── Worker UI reverse proxy ─────────────────────────────────────────────────────────────────────
// Mirrors /spark-ui for the Spark Worker UI: it verifies the Zeta login through a signed, HttpOnly
// session cookie scoped to this prefix, then forwards to the registered Worker UI publish address
// with the platform token as a Bearer header. The token never reaches the browser.
//
// The Worker UI has no `/proxy/<appId>/` segment to strip: its pages live at /logPage/...,
// /json/... and /static/... . A request for /spark-worker/logPage/?appId=… is forwarded to
// <worker_url>/logPage/?appId=… .

const WORKER_MOUNT = SPARK_WORKER_MOUNT

const sparkWorker = new Hono<{ Bindings: Env; Variables: Variables }>()
sparkWorker.use('*', requireAuth)

// Prefix a value that the Worker UI emitted as its own root-relative path. Empty becomes the mount
// itself; anything else gets the mount prepended exactly once.
function withMount(path: string): string {
  const trimmed = path.trim()
  if (!trimmed) return WORKER_MOUNT
  if (trimmed === WORKER_MOUNT || trimmed.startsWith(`${WORKER_MOUNT}/`)) return trimmed
  if (trimmed.startsWith('/')) return `${WORKER_MOUNT}${trimmed}`
  return `${WORKER_MOUNT}/${trimmed}`
}

export function rewriteWorkerLocation(location: string, workerUrl: string, requestUrl?: string): string {
  const fixedHostLink = rewriteSparkFixedHostLink(location)
  if (fixedHostLink) return fixedHostLink
  try {
    const locUrl = new URL(location)
    const targetUrl = new URL(workerUrl)
    const pathAndQuery = locUrl.pathname + locUrl.search + locUrl.hash

    if (
      pathAndQuery === WORKER_MOUNT ||
      pathAndQuery.startsWith(`${WORKER_MOUNT}/`) ||
      pathAndQuery.startsWith(`${WORKER_MOUNT}?`) ||
      pathAndQuery.startsWith(`${WORKER_MOUNT}#`)
    ) {
      return pathAndQuery
    }

    if (locUrl.origin === targetUrl.origin) {
      let p = pathAndQuery
      if (targetUrl.pathname && targetUrl.pathname !== '/' && p.startsWith(targetUrl.pathname)) {
        p = p.slice(targetUrl.pathname.length)
      }
      if (!p.startsWith('/')) p = `/${p}`
      return withMount(p)
    }
    return location
  } catch {
    if (
      location === WORKER_MOUNT ||
      location.startsWith(`${WORKER_MOUNT}/`) ||
      location.startsWith(`${WORKER_MOUNT}?`) ||
      location.startsWith(`${WORKER_MOUNT}#`)
    ) {
      return location
    }
    if (location.startsWith('/')) return withMount(location)
    if (requestUrl) {
      try {
        const resolved = new URL(location, requestUrl)
        const pathAndQuery = `${resolved.pathname}${resolved.search}${resolved.hash}`
        if (pathAndQuery.startsWith(WORKER_MOUNT)) return pathAndQuery
        return withMount(pathAndQuery)
      } catch {
        // Fall back
      }
    }
    return withMount(location.replace(/^(\.\.\/)+/, ''))
  }
}

export function rewriteWorkerUrl(val: string, workerUrl: string, _requestUrl?: string, baseUrl?: string): string {
  if (!val || typeof val !== 'string') return val
  const trimmed = val.trim()
  const fixedHostLink = rewriteSparkFixedHostLink(trimmed)
  if (fixedHostLink) return fixedHostLink
  if (
    !trimmed ||
    trimmed.startsWith('#') ||
    trimmed.startsWith('//') ||
    trimmed.startsWith('data:') ||
    trimmed.startsWith('javascript:') ||
    trimmed.startsWith('mailto:')
  ) {
    return val
  }

  try {
    const parsed = new URL(trimmed)
    const target = new URL(workerUrl)
    const pathAndQuery = parsed.pathname + parsed.search + parsed.hash

    if (
      pathAndQuery === WORKER_MOUNT ||
      pathAndQuery.startsWith(`${WORKER_MOUNT}/`) ||
      pathAndQuery.startsWith(`${WORKER_MOUNT}?`) ||
      pathAndQuery.startsWith(`${WORKER_MOUNT}#`)
    ) {
      return pathAndQuery
    }

    if (parsed.origin === target.origin) {
      let p = pathAndQuery
      if (target.pathname && target.pathname !== '/' && p.startsWith(target.pathname)) {
        p = p.slice(target.pathname.length)
      }
      if (!p.startsWith('/')) p = `/${p}`
      return withMount(p)
    }
    return val
  } catch {
    // Relative or domain-relative URL
  }

  if (
    trimmed === WORKER_MOUNT ||
    trimmed.startsWith(`${WORKER_MOUNT}/`) ||
    trimmed.startsWith(`${WORKER_MOUNT}?`) ||
    trimmed.startsWith(`${WORKER_MOUNT}#`)
  ) {
    return trimmed
  }
  if (trimmed.startsWith('/')) return withMount(trimmed)
  if (baseUrl) {
    try {
      const resolved = new URL(trimmed, baseUrl)
      return withMount(`${resolved.pathname}${resolved.search}${resolved.hash}`)
    } catch {
      // Fall back
    }
  }
  if (trimmed.startsWith('./')) return withMount(trimmed.slice(2))
  if (trimmed.startsWith('../')) return withMount(trimmed.replace(/^(\.\.\/)+/, ''))
  return withMount(trimmed)
}

export function rewriteWorkerHtml(html: string, workerUrl: string, requestUrl?: string): string {
  if (!html || typeof html !== 'string') return html

  let baseUrl: string | undefined
  const baseMatch = html.match(/<base\b[^>]*href\s*=\s*(["'])(.*?)\1[^>]*>/i)
  if (baseMatch?.[2]) {
    try {
      baseUrl = new URL(baseMatch[2], workerUrl).toString()
    } catch {
      baseUrl = undefined
    }
  }

  // 1. Rewrite <base href="...">
  let result = html.replace(/<base(\s+[^>]*)?>/gi, (match) => {
    return match.replace(/href\s*=\s*(["'])(.*?)\1/i, (_m, quote, attrVal) => {
      return `href=${quote}${rewriteWorkerUrl(attrVal, workerUrl, requestUrl)}${quote}`
    })
  })

  // 2. Rewrite HTML attributes (href, src, action, srcset)
  result = result.replace(/<(link|script|img|a|form|source|iframe)\b([^>]*)>/gi, (_match, _tag, rest) => {
    let updatedRest = rest.replace(
      /\b(href|src|action)\s*=\s*(["'])(.*?)\2/gi,
      (_attrMatch: string, attrName: string, quote: string, attrVal: string) => {
        return `${attrName}=${quote}${rewriteWorkerUrl(attrVal, workerUrl, requestUrl, baseUrl)}${quote}`
      }
    )
    updatedRest = updatedRest.replace(
      /\bsrcset\s*=\s*(["'])(.*?)\1/gi,
      (_attrMatch: string, quote: string, attrVal: string) => {
        const rewritten = attrVal
          .split(',')
          .map((part) => {
            const trimmed = part.trim()
            const [src, ...restTokens] = trimmed.split(/\s+/)
            if (!src) return part
            return [rewriteWorkerUrl(src, workerUrl, requestUrl, baseUrl), ...restTokens].join(' ')
          })
          .join(', ')
        return `srcset=${quote}${rewritten}${quote}`
      }
    )
    return `<${_tag}${updatedRest}>`
  })

  // 3. Any direct mention of the private Worker UI origin/base (prevent leakage).
  try {
    const parsedTarget = new URL(workerUrl)
    const fullBase = `${parsedTarget.origin}${parsedTarget.pathname.replace(/\/+$/, '')}`
    if (result.includes(fullBase)) result = result.replaceAll(fullBase, WORKER_MOUNT)
    if (result.includes(parsedTarget.origin)) result = result.replaceAll(parsedTarget.origin, WORKER_MOUNT)
    result = result.replaceAll(`${WORKER_MOUNT}${WORKER_MOUNT}`, WORKER_MOUNT)
  } catch {}

  return result
}

async function resolveTargetDatabase(
  c: Context<{ Bindings: Env; Variables: Variables }>,
  databaseId: string
): Promise<{ db: DatabaseRow; worker_url: string; worker_platform_token: string } | Response> {
  const T = tables(c.env)
  const db = await c.env.DB.prepare(`SELECT * FROM ${T.d1_databases} WHERE id = ?1 AND is_active = 1`)
    .bind(databaseId)
    .first<DatabaseRow>()
  if (!db) return c.json({ error: 'Database not found' }, 404)
  if (db.kind !== 'spark') return c.json({ error: 'Database is not a Spark database' }, 404)
  if (!db.connection_secret) return c.json({ error: 'Worker UI not configured' }, 404)

  let parsed: unknown
  try {
    const raw = await openSecret(c.env, db.connection_secret)
    parsed = JSON.parse(raw)
  } catch {
    return c.json({ error: 'Worker UI not configured' }, 404)
  }
  const accessResult = normalizeSparkAccess(parsed)
  if (!accessResult.ok || !accessResult.access.worker_url || !accessResult.access.worker_platform_token) {
    return c.json({ error: 'Worker UI not configured' }, 404)
  }

  const userId = c.get('userId')
  const role = c.get('userRole')
  if (role !== 'admin') {
    const permRow = await c.env.DB.prepare(
      `SELECT permission FROM ${T.user_database_permissions} WHERE user_id = ?1 AND database_id = ?2`
    )
      .bind(userId, db.id)
      .first<{ permission: string }>()
    if (!permRow || !['read', 'write', 'write_drop', 'manage'].includes(permRow.permission)) {
      return c.json({ error: 'Forbidden' }, 403)
    }
  }

  return {
    db,
    worker_url: accessResult.access.worker_url,
    worker_platform_token: accessResult.access.worker_platform_token,
  }
}

async function setWorkerSessionCookie(
  c: Context<{ Bindings: Env; Variables: Variables }>,
  databaseId: string
): Promise<void> {
  const sessionToken = await createWorkerUiSessionToken(
    {
      userId: c.get('userId'),
      role: c.get('userRole'),
      databaseId,
    },
    c.env
  )
  const secure = isSecure(c)
  const flags = `HttpOnly; Path=${WORKER_MOUNT}; Max-Age=86400; SameSite=Lax${secure ? '; Secure' : ''}`
  c.header('Set-Cookie', `${SPARK_WORKER_SESSION_COOKIE}=${sessionToken}; ${flags}`)

  // The Worker UI can link back to the Master UI; establish its session cookie now so a later
  // bare-navigation click on those links is authenticated.
  const masterSessionToken = await createMasterUiSessionToken(
    {
      userId: c.get('userId'),
      role: c.get('userRole'),
      databaseId,
    },
    c.env
  )
  const masterFlags = `HttpOnly; Path=${SPARK_MASTER_MOUNT}; Max-Age=86400; SameSite=Lax${secure ? '; Secure' : ''}`
  c.header('Set-Cookie', `${SPARK_MASTER_SESSION_COOKIE}=${masterSessionToken}; ${masterFlags}`, { append: true })
}

export const sparkWorkerApi = new Hono<{ Bindings: Env; Variables: Variables }>()
sparkWorkerApi.use('*', requireAuth)

sparkWorkerApi.post('/session', async (c) => {
  const body = await c.req.json<{ db?: unknown }>().catch(() => null)
  if (!body || typeof body.db !== 'string' || !body.db.trim()) {
    return c.json({ error: 'db is required' }, 400)
  }

  const resolved = await resolveTargetDatabase(c, body.db.trim())
  if (resolved instanceof Response) return resolved

  await setWorkerSessionCookie(c, resolved.db.id)
  return c.body(null, 204)
})

async function handleSparkWorker(c: Context<{ Bindings: Env; Variables: Variables }>) {
  const dbParam = c.req.query('db')

  // First hit: ?db=<id>. Establish the scoped cookie, then redirect back to the same path without
  // the db parameter so a rewritten deep link (e.g. /spark-worker/logPage/?db=…&appId=…) lands on
  // the right Worker UI page instead of being sent to the mount root.
  if (dbParam) {
    const resolved = await resolveTargetDatabase(c, dbParam)
    if (resolved instanceof Response) return resolved

    await setWorkerSessionCookie(c, resolved.db.id)

    const reqUrl = new URL(c.req.url)
    let remainder = reqUrl.pathname.slice(WORKER_MOUNT.length)
    if (!remainder || remainder === '/') {
      remainder = '/'
    } else if (!remainder.startsWith('/')) {
      remainder = `/${remainder}`
    }
    reqUrl.searchParams.delete('db')
    const searchString = reqUrl.searchParams.toString()
    return c.redirect(`${WORKER_MOUNT}${remainder}${searchString ? `?${searchString}` : ''}`, 302)
  }

  // Subsequent requests: parse databaseId from the signed cookie.
  const cookie = getCookie(c, SPARK_WORKER_SESSION_COOKIE)
  if (!cookie) {
    return c.json({ error: 'Unauthorized' }, 401)
  }
  const session = await verifyWorkerUiSessionToken(cookie, c.env)
  if (!session) {
    return c.json({ error: 'Unauthorized' }, 401)
  }

  const resolved = await resolveTargetDatabase(c, session.db)
  if (resolved instanceof Response) return resolved

  const reqUrl = new URL(c.req.url)
  let remainder = reqUrl.pathname.slice(WORKER_MOUNT.length)
  if (!remainder || remainder === '/') {
    remainder = '/'
  } else if (!remainder.startsWith('/')) {
    remainder = `/${remainder}`
  }
  const targetUrl = `${resolved.worker_url}${remainder}${reqUrl.search}`

  // Forward headers (excluding the caller's Authorization, Cookies, Host).
  const forwardHeaders = new Headers()
  for (const [key, value] of c.req.raw.headers.entries()) {
    const k = key.toLowerCase()
    if (k === 'authorization' || k === 'cookie' || k === 'host' || k === 'connection' || k === 'keep-alive') {
      continue
    }
    forwardHeaders.set(key, value)
  }
  forwardHeaders.set('Authorization', `Bearer ${resolved.worker_platform_token}`)
  forwardHeaders.set('X-Forwarded-Context', WORKER_MOUNT)
  forwardHeaders.set('X-Forwarded-Prefix', WORKER_MOUNT)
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
    console.error('Worker UI proxy request failed:', err instanceof Error ? err.message : String(err))
    return c.json({ error: 'Worker UI service unreachable' }, 502)
  }

  const resHeaders = new Headers(proxyRes.headers)
  resHeaders.delete('content-encoding')
  resHeaders.delete('content-length')

  const loc = resHeaders.get('location')
  if (loc) {
    resHeaders.set('location', rewriteWorkerLocation(loc, resolved.worker_url, c.req.url))
  }

  const contentType = resHeaders.get('content-type') || ''
  if (contentType.includes('text/html') || contentType.includes('application/xhtml+xml')) {
    const rawHtml = await proxyRes.text()
    const rewrittenHtml = rewriteWorkerHtml(rawHtml, resolved.worker_url, c.req.url)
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
      const parsedTarget = new URL(resolved.worker_url)
      const fullBase = `${parsedTarget.origin}${parsedTarget.pathname.replace(/\/+$/, '')}`
      if (sanitizedJson.includes(fullBase)) sanitizedJson = sanitizedJson.replaceAll(fullBase, WORKER_MOUNT)
      if (sanitizedJson.includes(parsedTarget.origin)) {
        sanitizedJson = sanitizedJson.replaceAll(parsedTarget.origin, WORKER_MOUNT)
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
}

sparkWorker.all('*', handleSparkWorker)

export default sparkWorker
