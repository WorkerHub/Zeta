import { type Context, Hono } from 'hono'
import { getCookie } from 'hono/cookie'
import {
  createHistoryServerSessionToken,
  createMasterUiSessionToken,
  createWorkerUiSessionToken,
  verifyHistoryServerSessionToken,
} from '../lib/auth'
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

// ── History Server reverse proxy ───────────────────────────────────────────────────────────────
// Mirrors /spark-ui for the Spark History Server: it verifies the Zeta login through a signed,
// HttpOnly session cookie scoped to this prefix, then forwards to the registered History Server
// publish address with the platform token as a Bearer header. The token never reaches the browser.
//
// Unlike Spark UI (spark.ui.reverseProxy), the History Server has no /proxy/<appId>/ segment to
// strip: its application pages live at /history/<application-id>/..., static assets at /static/...,
// and its JSON API at /api/v1/... . The Zeta mount is /spark-history, so a request for
// /spark-history/history/app-123/jobs/ is forwarded to <history_url>/history/app-123/jobs/.

const HISTORY_MOUNT = '/spark-history'

const sparkHistory = new Hono<{ Bindings: Env; Variables: Variables }>()
sparkHistory.use('*', requireAuth)

// Prefix a value that the History Server emitted as its own root-relative path. Empty uiRoot
// becomes the mount itself; anything else gets the mount prepended exactly once.
function withMount(path: string): string {
  const trimmed = path.trim()
  if (!trimmed) return HISTORY_MOUNT
  if (trimmed === HISTORY_MOUNT || trimmed.startsWith(`${HISTORY_MOUNT}/`)) return trimmed
  if (trimmed.startsWith('/')) return `${HISTORY_MOUNT}${trimmed}`
  return `${HISTORY_MOUNT}/${trimmed}`
}

export function rewriteHistoryLocation(location: string, historyUrl: string, requestUrl?: string): string {
  const fixedHostLink = rewriteSparkFixedHostLink(location)
  if (fixedHostLink) return fixedHostLink
  try {
    const locUrl = new URL(location)
    const targetUrl = new URL(historyUrl)
    const pathAndQuery = locUrl.pathname + locUrl.search + locUrl.hash

    // Already carrying the Zeta mount (e.g. a fixed proxyBase host the History Server was told
    // about): normalise to same-origin so the browser stays behind this reverse proxy.
    if (
      pathAndQuery === HISTORY_MOUNT ||
      pathAndQuery.startsWith(`${HISTORY_MOUNT}/`) ||
      pathAndQuery.startsWith(`${HISTORY_MOUNT}?`) ||
      pathAndQuery.startsWith(`${HISTORY_MOUNT}#`)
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
      location === HISTORY_MOUNT ||
      location.startsWith(`${HISTORY_MOUNT}/`) ||
      location.startsWith(`${HISTORY_MOUNT}?`) ||
      location.startsWith(`${HISTORY_MOUNT}#`)
    ) {
      return location
    }
    if (location.startsWith('/')) return withMount(location)
    if (requestUrl) {
      try {
        const resolved = new URL(location, requestUrl)
        const pathAndQuery = `${resolved.pathname}${resolved.search}${resolved.hash}`
        if (pathAndQuery.startsWith(HISTORY_MOUNT)) return pathAndQuery
        return withMount(pathAndQuery)
      } catch {
        // Fall back
      }
    }
    return withMount(location.replace(/^(\.\.\/)+/, ''))
  }
}

export function rewriteHistoryUrl(val: string, historyUrl: string, _requestUrl?: string, baseUrl?: string): string {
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
    const target = new URL(historyUrl)
    const pathAndQuery = parsed.pathname + parsed.search + parsed.hash

    if (
      pathAndQuery === HISTORY_MOUNT ||
      pathAndQuery.startsWith(`${HISTORY_MOUNT}/`) ||
      pathAndQuery.startsWith(`${HISTORY_MOUNT}?`) ||
      pathAndQuery.startsWith(`${HISTORY_MOUNT}#`)
    ) {
      return pathAndQuery
    }

    // Absolute URL on the private History Server origin (it echoed its own address): drop the host
    // and base so the browser resolves it against the current origin, keeping it behind this proxy.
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
    trimmed === HISTORY_MOUNT ||
    trimmed.startsWith(`${HISTORY_MOUNT}/`) ||
    trimmed.startsWith(`${HISTORY_MOUNT}?`) ||
    trimmed.startsWith(`${HISTORY_MOUNT}#`)
  ) {
    return trimmed
  }
  if (trimmed.startsWith('/')) return withMount(trimmed)
  // Relative (naked, ./ or ../): the History Server's application pages set
  // <base href="/history/<appId>/">, so a bare "jobs/" must resolve against that base before the
  // mount is prepended — otherwise it would land on /spark-history/jobs/ instead of the app page.
  if (baseUrl) {
    try {
      const resolved = new URL(trimmed, baseUrl)
      return withMount(`${resolved.pathname}${resolved.search}${resolved.hash}`)
    } catch {
      // Fall back to the mount-only treatment below.
    }
  }
  if (trimmed.startsWith('./')) return withMount(trimmed.slice(2))
  if (trimmed.startsWith('../')) return withMount(trimmed.replace(/^(\.\.\/)+/, ''))
  return withMount(trimmed)
}

export function rewriteHistoryHtml(html: string, historyUrl: string, requestUrl?: string): string {
  if (!html || typeof html !== 'string') return html

  // Resolve relative hrefs/srcs against the original <base href> when the page declares one.
  let baseUrl: string | undefined
  const baseMatch = html.match(/<base\b[^>]*href\s*=\s*(["'])(.*?)\1[^>]*>/i)
  if (baseMatch?.[2]) {
    try {
      baseUrl = new URL(baseMatch[2], historyUrl).toString()
    } catch {
      baseUrl = undefined
    }
  }

  // 1. Rewrite <base href="...">
  let result = html.replace(/<base(\s+[^>]*)?>/gi, (match) => {
    return match.replace(/href\s*=\s*(["'])(.*?)\1/i, (_m, quote, attrVal) => {
      return `href=${quote}${rewriteHistoryUrl(attrVal, historyUrl, requestUrl)}${quote}`
    })
  })

  // 2. Rewrite HTML attributes (href, src, action, srcset)
  result = result.replace(/<(link|script|img|a|form|source|iframe)\b([^>]*)>/gi, (_match, _tag, rest) => {
    let updatedRest = rest.replace(
      /\b(href|src|action)\s*=\s*(["'])(.*?)\2/gi,
      (_attrMatch: string, attrName: string, quote: string, attrVal: string) => {
        return `${attrName}=${quote}${rewriteHistoryUrl(attrVal, historyUrl, requestUrl, baseUrl)}${quote}`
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
            return [rewriteHistoryUrl(src, historyUrl, requestUrl, baseUrl), ...restTokens].join(' ')
          })
          .join(', ')
        return `srcset=${quote}${rewritten}${quote}`
      }
    )
    return `<${_tag}${updatedRest}>`
  })

  // 3. Rewrite the History Server's uiRoot (setUIRoot('/history/<appId>') and var uiRoot = ...).
  result = result.replace(/setUIRoot\s*\(\s*(['"])(.*?)\1\s*\)/g, (_match, quote, inner) => {
    return `setUIRoot(${quote}${withMount(inner)}${quote})`
  })
  result = result.replace(/(var\s+)?uiRoot\s*=\s*(['"])(.*?)\2/g, (_match, varKeyword, quote, inner) => {
    return `${varKeyword || ''}uiRoot = ${quote}${withMount(inner)}${quote}`
  })
  // Hard-coded root-relative API calls inside inline scripts.
  result = result.replace(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi, (_match, attrs, content) => {
    const rewritten = content.replace(/(['"])\/(?!spark-history\/)api\/v1\//g, '$1/spark-history/api/v1/')
    return `<script${attrs}>${rewritten}</script>`
  })

  // 4. Any direct mention of the private History Server origin/base (prevent leakage).
  try {
    const parsedTarget = new URL(historyUrl)
    const fullBase = `${parsedTarget.origin}${parsedTarget.pathname.replace(/\/+$/, '')}`
    if (result.includes(fullBase)) result = result.replaceAll(fullBase, HISTORY_MOUNT)
    if (result.includes(parsedTarget.origin)) result = result.replaceAll(parsedTarget.origin, HISTORY_MOUNT)
    result = result.replaceAll(`${HISTORY_MOUNT}${HISTORY_MOUNT}`, HISTORY_MOUNT)
  } catch {}

  return result
}

async function resolveTargetDatabase(
  c: Context<{ Bindings: Env; Variables: Variables }>,
  databaseId: string
): Promise<{ db: DatabaseRow; history_url: string; history_platform_token: string } | Response> {
  const T = tables(c.env)
  const db = await c.env.DB.prepare(`SELECT * FROM ${T.d1_databases} WHERE id = ?1 AND is_active = 1`)
    .bind(databaseId)
    .first<DatabaseRow>()
  if (!db) return c.json({ error: 'Database not found' }, 404)
  if (db.kind !== 'spark') return c.json({ error: 'Database is not a Spark database' }, 404)
  if (!db.connection_secret) return c.json({ error: 'History Server not configured' }, 404)

  let parsed: unknown
  try {
    const raw = await openSecret(c.env, db.connection_secret)
    parsed = JSON.parse(raw)
  } catch {
    return c.json({ error: 'History Server not configured' }, 404)
  }
  const accessResult = normalizeSparkAccess(parsed)
  if (!accessResult.ok || !accessResult.access.history_url || !accessResult.access.history_platform_token) {
    return c.json({ error: 'History Server not configured' }, 404)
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
    history_url: accessResult.access.history_url,
    history_platform_token: accessResult.access.history_platform_token,
  }
}

async function setHistoryServerSessionCookie(
  c: Context<{ Bindings: Env; Variables: Variables }>,
  databaseId: string
): Promise<void> {
  const sessionToken = await createHistoryServerSessionToken(
    {
      userId: c.get('userId'),
      role: c.get('userRole'),
      databaseId,
    },
    c.env
  )
  const secure = isSecure(c)
  const flags = `HttpOnly; Path=${HISTORY_MOUNT}; Max-Age=86400; SameSite=Lax${secure ? '; Secure' : ''}`
  c.header('Set-Cookie', `spark_history_session=${sessionToken}; ${flags}`)

  // The History Server page emits the same executor log links into the Worker UI. Establish the
  // Worker UI session cookie now so a later bare-navigation click on those links is authenticated.
  const workerSessionToken = await createWorkerUiSessionToken(
    {
      userId: c.get('userId'),
      role: c.get('userRole'),
      databaseId,
    },
    c.env
  )
  const workerFlags = `HttpOnly; Path=${SPARK_WORKER_MOUNT}; Max-Age=86400; SameSite=Lax${secure ? '; Secure' : ''}`
  c.header('Set-Cookie', `${SPARK_WORKER_SESSION_COOKIE}=${workerSessionToken}; ${workerFlags}`, { append: true })

  // The History Server page also links to the Master UI (`spark:8081`), so establish its session
  // cookie now for the same reason: a bare <a href> navigation cannot carry the ?db= first-hit bearer.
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

export const sparkHistoryApi = new Hono<{ Bindings: Env; Variables: Variables }>()
sparkHistoryApi.use('*', requireAuth)

sparkHistoryApi.post('/session', async (c) => {
  const body = await c.req.json<{ db?: unknown }>().catch(() => null)
  if (!body || typeof body.db !== 'string' || !body.db.trim()) {
    return c.json({ error: 'db is required' }, 400)
  }

  const resolved = await resolveTargetDatabase(c, body.db.trim())
  if (resolved instanceof Response) return resolved

  await setHistoryServerSessionCookie(c, resolved.db.id)
  return c.body(null, 204)
})

async function handleSparkHistory(c: Context<{ Bindings: Env; Variables: Variables }>) {
  const dbParam = c.req.query('db')

  // First hit: ?db=<id>
  if (dbParam) {
    const resolved = await resolveTargetDatabase(c, dbParam)
    if (resolved instanceof Response) return resolved

    await setHistoryServerSessionCookie(c, resolved.db.id)
    return c.redirect(`${HISTORY_MOUNT}/`, 302)
  }

  // Subsequent requests: parse databaseId from signed cookie
  const cookie = getCookie(c, 'spark_history_session')
  if (!cookie) {
    return c.json({ error: 'Unauthorized' }, 401)
  }
  const session = await verifyHistoryServerSessionToken(cookie, c.env)
  if (!session) {
    return c.json({ error: 'Unauthorized' }, 401)
  }

  const resolved = await resolveTargetDatabase(c, session.db)
  if (resolved instanceof Response) return resolved

  const reqUrl = new URL(c.req.url)
  let remainder = reqUrl.pathname.slice(HISTORY_MOUNT.length)
  if (!remainder || remainder === '/') {
    remainder = '/'
  } else if (!remainder.startsWith('/')) {
    remainder = `/${remainder}`
  }
  const targetUrl = `${resolved.history_url}${remainder}${reqUrl.search}`

  // Forward headers (excluding the caller's Authorization, Cookies, Host)
  const forwardHeaders = new Headers()
  for (const [key, value] of c.req.raw.headers.entries()) {
    const k = key.toLowerCase()
    if (k === 'authorization' || k === 'cookie' || k === 'host' || k === 'connection' || k === 'keep-alive') {
      continue
    }
    forwardHeaders.set(key, value)
  }
  forwardHeaders.set('Authorization', `Bearer ${resolved.history_platform_token}`)
  forwardHeaders.set('X-Forwarded-Context', HISTORY_MOUNT)
  forwardHeaders.set('X-Forwarded-Prefix', HISTORY_MOUNT)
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
    console.error('History Server proxy request failed:', err instanceof Error ? err.message : String(err))
    return c.json({ error: 'History Server service unreachable' }, 502)
  }

  const resHeaders = new Headers(proxyRes.headers)
  resHeaders.delete('content-encoding')
  resHeaders.delete('content-length')

  const loc = resHeaders.get('location')
  if (loc) {
    resHeaders.set('location', rewriteHistoryLocation(loc, resolved.history_url, c.req.url))
  }

  const contentType = resHeaders.get('content-type') || ''
  if (contentType.includes('text/html') || contentType.includes('application/xhtml+xml')) {
    const rawHtml = await proxyRes.text()
    const rewrittenHtml = rewriteHistoryHtml(rawHtml, resolved.history_url, c.req.url)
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
      const parsedTarget = new URL(resolved.history_url)
      const fullBase = `${parsedTarget.origin}${parsedTarget.pathname.replace(/\/+$/, '')}`
      if (sanitizedJson.includes(fullBase)) sanitizedJson = sanitizedJson.replaceAll(fullBase, HISTORY_MOUNT)
      if (sanitizedJson.includes(parsedTarget.origin)) {
        sanitizedJson = sanitizedJson.replaceAll(parsedTarget.origin, HISTORY_MOUNT)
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

sparkHistory.all('*', handleSparkHistory)

export default sparkHistory
