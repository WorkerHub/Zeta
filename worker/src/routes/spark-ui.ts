import { createSparkUiSessionToken, verifySparkUiSessionToken } from '../lib/auth'
import { createSparkProxyRoutes } from '../lib/spark-proxy-factory'
import { rewriteSparkFixedHostLink } from '../lib/spark-worker-link'

// Upstream Spark runs with spark.ui.reverseProxy=true and a proxyBase such as
// https://zeta.oneboy.app/spark-ui/proxy/local-<appId>. It therefore bakes a spurious
// /proxy/<appId>/ segment into every URL and Location it emits. Zeta serves the Spark UI directly
// at /spark-ui/<rest> and forwards to ui_url/<rest>, so that segment never names a real upstream
// resource and must be dropped on both the rewrite side and the proxy side.
function stripSparkUiProxySegment(path: string): string {
  return path.replace(/^(\/spark-ui)?\/proxy\/[^/?#]+/, '$1')
}

export function rewriteSparkUiLocation(location: string, uiUrl: string, requestUrl?: string): string {
  const fixedHostLink = rewriteSparkFixedHostLink(location)
  if (fixedHostLink) return fixedHostLink
  try {
    const locUrl = new URL(location)
    const targetUrl = new URL(uiUrl)

    // Keep parity with rewriteSparkUiUrl: the upstream's fixed proxyBase host may differ from
    // ui_url, so an absolute Location that already carries the /spark-ui prefix (e.g.
    // https://zeta.oneboy.app/spark-ui/proxy/<appId>/SQL/) is normalised to same-origin instead of
    // being returned verbatim — otherwise the browser would jump to the proxyBase host and leave
    // this reverse proxy (and on a *.workers.dev origin it would also be cross-origin).
    const pathAndQuery = locUrl.pathname + locUrl.search + locUrl.hash
    if (
      pathAndQuery === '/spark-ui' ||
      pathAndQuery.startsWith('/spark-ui/') ||
      pathAndQuery.startsWith('/spark-ui?') ||
      pathAndQuery.startsWith('/spark-ui#')
    ) {
      return stripSparkUiProxySegment(pathAndQuery)
    }

    if (locUrl.origin === targetUrl.origin) {
      let p = pathAndQuery
      if (targetUrl.pathname && targetUrl.pathname !== '/' && p.startsWith(targetUrl.pathname)) {
        p = p.slice(targetUrl.pathname.length)
      }
      if (!p.startsWith('/')) {
        p = `/${p}`
      }
      return stripSparkUiProxySegment(`/spark-ui${p}`)
    }
    return location
  } catch {
    if (
      location === '/spark-ui' ||
      location.startsWith('/spark-ui/') ||
      location.startsWith('/spark-ui?') ||
      location.startsWith('/spark-ui#')
    ) {
      return stripSparkUiProxySegment(location)
    }
    if (location.startsWith('/')) {
      return stripSparkUiProxySegment(`/spark-ui${location}`)
    }
    if (requestUrl) {
      try {
        const resolved = new URL(location, requestUrl)
        let pathname = resolved.pathname
        if (!pathname.startsWith('/spark-ui')) {
          pathname = `/spark-ui${pathname.startsWith('/') ? pathname : `/${pathname}`}`
        }
        return stripSparkUiProxySegment(`${pathname}${resolved.search}${resolved.hash}`)
      } catch {
        // Fall back
      }
    }
    const clean = location.replace(/^(\.\.\/)+/, '')
    return stripSparkUiProxySegment(`/spark-ui/${clean}`)
  }
}

export function rewriteSparkUiUrl(val: string, uiUrl: string, _requestUrl?: string): string {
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

  // If it's an absolute URL
  try {
    const parsed = new URL(trimmed)
    const target = new URL(uiUrl)

    // The upstream Spark is configured with spark.ui.reverseProxy + a fixed proxyBase whose host
    // (e.g. https://zeta.oneboy.app) differs from the private ui_url. Its HTML therefore carries
    // absolute URLs such as https://zeta.oneboy.app/spark-ui/proxy/<appId>/static/webui.css.
    // Drop the host so they resolve against the current origin: that keeps them behind this
    // reverse proxy and admits them under the /spark-ui CSP's 'self' source whitelist, no matter
    // which deployment domain (custom or *.workers.dev) the browser actually used.
    const pathAndQuery = parsed.pathname + parsed.search + parsed.hash
    if (
      pathAndQuery === '/spark-ui' ||
      pathAndQuery.startsWith('/spark-ui/') ||
      pathAndQuery.startsWith('/spark-ui?') ||
      pathAndQuery.startsWith('/spark-ui#')
    ) {
      return stripSparkUiProxySegment(pathAndQuery)
    }

    // Absolute URL on the private ui_url origin (the upstream echoed its own address).
    if (parsed.origin === target.origin) {
      let p = pathAndQuery
      if (target.pathname && target.pathname !== '/' && p.startsWith(target.pathname)) {
        p = p.slice(target.pathname.length)
      }
      if (!p.startsWith('/')) {
        p = `/${p}`
      }
      return stripSparkUiProxySegment(`/spark-ui${p}`)
    }
    // External absolute URL (e.g. https://spark.apache.org)
    return val
  } catch {
    // Relative or domain-relative URL
  }

  // Already prefixed
  if (
    trimmed === '/spark-ui' ||
    trimmed.startsWith('/spark-ui/') ||
    trimmed.startsWith('/spark-ui?') ||
    trimmed.startsWith('/spark-ui#')
  ) {
    return stripSparkUiProxySegment(val)
  }

  // Root-relative
  if (trimmed.startsWith('/')) {
    return stripSparkUiProxySegment(`/spark-ui${trimmed}`)
  }

  // Relative with ./ or ../ or naked relative
  if (trimmed.startsWith('./')) {
    const rest = trimmed.slice(2)
    return stripSparkUiProxySegment(rest.startsWith('/') ? `/spark-ui${rest}` : `/spark-ui/${rest}`)
  }
  if (trimmed.startsWith('../')) {
    const clean = trimmed.replace(/^(\.\.\/)+/, '')
    return stripSparkUiProxySegment(clean.startsWith('/') ? `/spark-ui${clean}` : `/spark-ui/${clean}`)
  }

  // Naked relative like "static/bootstrap.min.css" or "jobs/job?id=1"
  return stripSparkUiProxySegment(`/spark-ui/${trimmed}`)
}

export function rewriteSparkUiHtml(html: string, uiUrl: string, requestUrl?: string): string {
  if (!html || typeof html !== 'string') return html

  // 1. Rewrite <base href="...">
  let result = html.replace(/<base(\s+[^>]*)?>/gi, (match) => {
    return match.replace(/href\s*=\s*(["'])(.*?)\1/i, (_m, quote, attrVal) => {
      const rewritten = rewriteSparkUiUrl(attrVal, uiUrl, requestUrl)
      return `href=${quote}${rewritten}${quote}`
    })
  })

  // 2. Rewrite HTML attributes (href, src, action) on elements
  result = result.replace(/<(link|script|img|a|form|source|iframe)\b([^>]*)>/gi, (_match, tag, rest) => {
    let updatedRest = rest.replace(
      /\b(href|src|action)\s*=\s*(["'])(.*?)\2/gi,
      (_attrMatch: string, attrName: string, quote: string, attrVal: string) => {
        const rewritten = rewriteSparkUiUrl(attrVal, uiUrl, requestUrl)
        return `${attrName}=${quote}${rewritten}${quote}`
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
            return [rewriteSparkUiUrl(src, uiUrl, requestUrl), ...restTokens].join(' ')
          })
          .join(', ')
        return `srcset=${quote}${rewritten}${quote}`
      }
    )
    return `<${tag}${updatedRest}>`
  })

  // 3. Rewrite inline script references to setUIRoot and uiRoot
  result = result.replace(/setUIRoot\s*\(\s*(['"])(.*?)\1\s*\)/g, (_match, quote) => {
    return `setUIRoot(${quote}/spark-ui${quote})`
  })
  result = result.replace(/(var\s+)?uiRoot\s*=\s*(['"])(.*?)\2/g, (_match, varKeyword, quote) => {
    return `${varKeyword || ''}uiRoot = ${quote}/spark-ui${quote}`
  })
  result = result.replace(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi, (_match, attrs, content) => {
    const rewritten = content.replace(/(['"])\/(?!spark-ui\/)api\/v1\//g, '$1/spark-ui/api/v1/')
    return `<script${attrs}>${rewritten}</script>`
  })

  // 4. Any direct mention of uiUrl origin or uiUrl base in the HTML (prevent leakage)
  try {
    const parsedTarget = new URL(uiUrl)
    const fullBase = `${parsedTarget.origin}${parsedTarget.pathname.replace(/\/+$/, '')}`
    if (result.includes(fullBase)) {
      result = result.replaceAll(fullBase, '/spark-ui')
    }
    const targetOrigin = parsedTarget.origin
    if (result.includes(targetOrigin)) {
      result = result.replaceAll(targetOrigin, '/spark-ui')
    }
    result = result.replaceAll('/spark-ui/spark-ui', '/spark-ui')
  } catch {}

  return result
}

const { proxy: sparkUi, api: sparkUiApi } = createSparkProxyRoutes({
  serviceName: 'Spark UI',
  mount: '/spark-ui',
  cookieName: 'spark_ui_session',
  extractTarget: (access) =>
    access.ui_url && access.ui_platform_token ? { url: access.ui_url, token: access.ui_platform_token } : null,
  createSessionToken: createSparkUiSessionToken,
  verifySessionToken: verifySparkUiSessionToken,
  companionCookies: ['worker', 'master'],
  preserveDeepLinkOnFirstHit: false,
  transformRemainder: (remainder) => stripSparkUiProxySegment(remainder) || '/',
  rewriteLocation: rewriteSparkUiLocation,
  rewriteHtml: rewriteSparkUiHtml,
})

export { sparkUiApi }
export default sparkUi
