import { createHistoryServerSessionToken, verifyHistoryServerSessionToken } from '../lib/auth'
import { createSparkProxyRoutes } from '../lib/spark-proxy-factory'
import { rewriteSparkFixedHostLink } from '../lib/spark-worker-link'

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

const { proxy: sparkHistory, api: sparkHistoryApi } = createSparkProxyRoutes({
  serviceName: 'History Server',
  mount: HISTORY_MOUNT,
  cookieName: 'spark_history_session',
  extractTarget: (access) =>
    access.history_url && access.history_platform_token
      ? { url: access.history_url, token: access.history_platform_token }
      : null,
  createSessionToken: createHistoryServerSessionToken,
  verifySessionToken: verifyHistoryServerSessionToken,
  companionCookies: ['worker', 'master'],
  preserveDeepLinkOnFirstHit: false,
  rewriteLocation: rewriteHistoryLocation,
  rewriteHtml: rewriteHistoryHtml,
})

export { sparkHistoryApi }
export default sparkHistory
