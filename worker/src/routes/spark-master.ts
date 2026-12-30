import { createMasterUiSessionToken, verifyMasterUiSessionToken } from '../lib/auth'
import { createSparkProxyRoutes } from '../lib/spark-proxy-factory'
import { rewriteSparkFixedHostLink, SPARK_MASTER_MOUNT, SPARK_MASTER_SESSION_COOKIE } from '../lib/spark-worker-link'

// ── Master UI reverse proxy ─────────────────────────────────────────────────────────────────────
// Mirrors /spark-worker for the Spark Master UI: it verifies the Zeta login through a signed,
// HttpOnly session cookie scoped to this prefix, then forwards to the registered Master UI publish
// address with the platform token as a Bearer header. The token never reaches the browser.
//
// Like the Worker UI, the Master UI has no `/proxy/<appId>/` segment to strip: its pages live at
// `/`, `/app/...`, `/json/...` and `/static/...`. A request for `/spark-master/...` is forwarded to
// <master_url>/... .

const MASTER_MOUNT = SPARK_MASTER_MOUNT

// Prefix a value that the Master UI emitted as its own root-relative path. Empty becomes the mount
// itself; anything else gets the mount prepended exactly once.
function withMount(path: string): string {
  const trimmed = path.trim()
  if (!trimmed) return MASTER_MOUNT
  if (trimmed === MASTER_MOUNT || trimmed.startsWith(`${MASTER_MOUNT}/`)) return trimmed
  if (trimmed.startsWith('/')) return `${MASTER_MOUNT}${trimmed}`
  return `${MASTER_MOUNT}/${trimmed}`
}

export function rewriteMasterLocation(location: string, masterUrl: string, requestUrl?: string): string {
  const fixedHostLink = rewriteSparkFixedHostLink(location)
  if (fixedHostLink) return fixedHostLink
  try {
    const locUrl = new URL(location)
    const targetUrl = new URL(masterUrl)
    const pathAndQuery = locUrl.pathname + locUrl.search + locUrl.hash

    if (
      pathAndQuery === MASTER_MOUNT ||
      pathAndQuery.startsWith(`${MASTER_MOUNT}/`) ||
      pathAndQuery.startsWith(`${MASTER_MOUNT}?`) ||
      pathAndQuery.startsWith(`${MASTER_MOUNT}#`)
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
      location === MASTER_MOUNT ||
      location.startsWith(`${MASTER_MOUNT}/`) ||
      location.startsWith(`${MASTER_MOUNT}?`) ||
      location.startsWith(`${MASTER_MOUNT}#`)
    ) {
      return location
    }
    if (location.startsWith('/')) return withMount(location)
    if (requestUrl) {
      try {
        const resolved = new URL(location, requestUrl)
        const pathAndQuery = `${resolved.pathname}${resolved.search}${resolved.hash}`
        if (pathAndQuery.startsWith(MASTER_MOUNT)) return pathAndQuery
        return withMount(pathAndQuery)
      } catch {
        // Fall back
      }
    }
    return withMount(location.replace(/^(\.\.\/)+/, ''))
  }
}

export function rewriteMasterUrl(val: string, masterUrl: string, _requestUrl?: string, baseUrl?: string): string {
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
    const target = new URL(masterUrl)
    const pathAndQuery = parsed.pathname + parsed.search + parsed.hash

    if (
      pathAndQuery === MASTER_MOUNT ||
      pathAndQuery.startsWith(`${MASTER_MOUNT}/`) ||
      pathAndQuery.startsWith(`${MASTER_MOUNT}?`) ||
      pathAndQuery.startsWith(`${MASTER_MOUNT}#`)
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
    trimmed === MASTER_MOUNT ||
    trimmed.startsWith(`${MASTER_MOUNT}/`) ||
    trimmed.startsWith(`${MASTER_MOUNT}?`) ||
    trimmed.startsWith(`${MASTER_MOUNT}#`)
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

export function rewriteMasterHtml(html: string, masterUrl: string, requestUrl?: string): string {
  if (!html || typeof html !== 'string') return html

  let baseUrl: string | undefined
  const baseMatch = html.match(/<base\b[^>]*href\s*=\s*(["'])(.*?)\1[^>]*>/i)
  if (baseMatch?.[2]) {
    try {
      baseUrl = new URL(baseMatch[2], masterUrl).toString()
    } catch {
      baseUrl = undefined
    }
  }

  // 1. Rewrite <base href="...">
  let result = html.replace(/<base(\s+[^>]*)?>/gi, (match) => {
    return match.replace(/href\s*=\s*(["'])(.*?)\1/i, (_m, quote, attrVal) => {
      return `href=${quote}${rewriteMasterUrl(attrVal, masterUrl, requestUrl)}${quote}`
    })
  })

  // 2. Rewrite HTML attributes (href, src, action, srcset)
  result = result.replace(/<(link|script|img|a|form|source|iframe)\b([^>]*)>/gi, (_match, _tag, rest) => {
    let updatedRest = rest.replace(
      /\b(href|src|action)\s*=\s*(["'])(.*?)\2/gi,
      (_attrMatch: string, attrName: string, quote: string, attrVal: string) => {
        return `${attrName}=${quote}${rewriteMasterUrl(attrVal, masterUrl, requestUrl, baseUrl)}${quote}`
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
            return [rewriteMasterUrl(src, masterUrl, requestUrl, baseUrl), ...restTokens].join(' ')
          })
          .join(', ')
        return `srcset=${quote}${rewritten}${quote}`
      }
    )
    return `<${_tag}${updatedRest}>`
  })

  // 3. Any direct mention of the private Master UI origin/base (prevent leakage).
  try {
    const parsedTarget = new URL(masterUrl)
    const fullBase = `${parsedTarget.origin}${parsedTarget.pathname.replace(/\/+$/, '')}`
    if (result.includes(fullBase)) result = result.replaceAll(fullBase, MASTER_MOUNT)
    if (result.includes(parsedTarget.origin)) result = result.replaceAll(parsedTarget.origin, MASTER_MOUNT)
    result = result.replaceAll(`${MASTER_MOUNT}${MASTER_MOUNT}`, MASTER_MOUNT)
  } catch {}

  return result
}

const { proxy: sparkMaster, api: sparkMasterApi } = createSparkProxyRoutes({
  serviceName: 'Master UI',
  mount: MASTER_MOUNT,
  cookieName: SPARK_MASTER_SESSION_COOKIE,
  extractTarget: (access) =>
    access.master_url && access.master_platform_token
      ? { url: access.master_url, token: access.master_platform_token }
      : null,
  createSessionToken: createMasterUiSessionToken,
  verifySessionToken: verifyMasterUiSessionToken,
  companionCookies: ['worker'],
  preserveDeepLinkOnFirstHit: true,
  rewriteLocation: rewriteMasterLocation,
  rewriteHtml: rewriteMasterHtml,
})

export { sparkMasterApi }
export default sparkMaster
