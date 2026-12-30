import { createWorkerUiSessionToken, verifyWorkerUiSessionToken } from '../lib/auth'
import { createSparkProxyRoutes } from '../lib/spark-proxy-factory'
import { rewriteSparkFixedHostLink, SPARK_WORKER_MOUNT, SPARK_WORKER_SESSION_COOKIE } from '../lib/spark-worker-link'

// ── Worker UI reverse proxy ─────────────────────────────────────────────────────────────────────
// Mirrors /spark-ui for the Spark Worker UI: it verifies the Zeta login through a signed, HttpOnly
// session cookie scoped to this prefix, then forwards to the registered Worker UI publish address
// with the platform token as a Bearer header. The token never reaches the browser.
//
// The Worker UI has no `/proxy/<appId>/` segment to strip: its pages live at /logPage/...,
// /json/... and /static/... . A request for /spark-worker/logPage/?appId=… is forwarded to
// <worker_url>/logPage/?appId=… .

const WORKER_MOUNT = SPARK_WORKER_MOUNT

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

const { proxy: sparkWorker, api: sparkWorkerApi } = createSparkProxyRoutes({
  serviceName: 'Worker UI',
  mount: WORKER_MOUNT,
  cookieName: SPARK_WORKER_SESSION_COOKIE,
  extractTarget: (access) =>
    access.worker_url && access.worker_platform_token
      ? { url: access.worker_url, token: access.worker_platform_token }
      : null,
  createSessionToken: createWorkerUiSessionToken,
  verifySessionToken: verifyWorkerUiSessionToken,
  companionCookies: ['master'],
  preserveDeepLinkOnFirstHit: true,
  adjustResponseHeaders: (resHeaders, remainder) => {
    if (/^\/log\/?$/i.test(remainder)) {
      resHeaders.set('content-type', 'text/plain; charset=utf-8')
    }
  },
  rewriteLocation: rewriteWorkerLocation,
  rewriteHtml: rewriteWorkerHtml,
})

export { sparkWorkerApi }
export default sparkWorker
