import type { Permission } from './sql-guard'

// Segment-boundary mount check: `/spark-ui` matches `/spark-ui` and `/spark-ui/...`,
// never `/spark-ui-anything` (which falls through to the SPA).
export function matchesMount(path: string, mount: string): boolean {
  return path === mount || path.startsWith(`${mount}/`)
}

// Request headers that must never be forwarded from the browser to upstream Spark services.
const STRIPPED_REQUEST_HEADERS = new Set([
  'authorization',
  'cookie',
  'host',
  'connection',
  'keep-alive',
  'transfer-encoding',
  'te',
  'trailer',
  'upgrade',
  'proxy-authorization',
  'proxy-connection',
])

export function sanitizeProxyRequestHeaders(incoming: Headers): Headers {
  const out = new Headers()
  for (const [key, value] of incoming.entries()) {
    const k = key.toLowerCase()
    if (STRIPPED_REQUEST_HEADERS.has(k) || k.startsWith('cf-')) continue
    out.set(key, value)
  }
  return out
}

// Response headers stripped before returning upstream Spark proxy responses on Zeta's origin.
// Blocks upstream cookie tossing (`set-cookie`), permissive CORS injection, CSP/framing overrides,
// and hop-by-hop headers.
const STRIPPED_RESPONSE_HEADERS = new Set([
  'content-encoding',
  'content-length',
  'set-cookie',
  'access-control-allow-origin',
  'access-control-allow-credentials',
  'access-control-allow-methods',
  'access-control-allow-headers',
  'access-control-expose-headers',
  'access-control-max-age',
  'content-security-policy',
  'content-security-policy-report-only',
  'x-frame-options',
  'strict-transport-security',
  'connection',
  'keep-alive',
  'transfer-encoding',
  'te',
  'trailer',
  'upgrade',
  'proxy-authenticate',
  'proxy-authorization',
])

export function sanitizeProxyResponseHeaders(upstream: Headers): Headers {
  const out = new Headers()
  for (const [key, value] of upstream.entries()) {
    if (STRIPPED_RESPONSE_HEADERS.has(key.toLowerCase())) continue
    out.append(key, value)
  }
  return out
}

// Spark UI/Master mutating paths that can terminate jobs, stages, apps, or drivers via GET or POST.
const SPARK_KILL_PATH_RE = /(?:^|\/)(?:jobs\/kill|stages\/stage\/kill|app\/kill|driver\/kill)(?:\/|$)/i

// RBAC check for Spark UI/Master/Worker/History reverse proxies:
// - `read` / `write` / `write_drop` users may only inspect (GET/HEAD) non-kill endpoints.
// - Non-GET/HEAD methods (POST/PUT/DELETE/…) and Spark kill paths require `admin` role or `manage` grant.
export function isSparkProxyActionAllowed(
  method: string,
  remainderPath: string,
  role: string,
  permission: Permission | 'admin'
): boolean {
  const isManager = role === 'admin' || permission === 'manage'
  if (isManager) return true
  const upperMethod = method.toUpperCase()
  if (upperMethod !== 'GET' && upperMethod !== 'HEAD') return false
  if (SPARK_KILL_PATH_RE.test(remainderPath)) return false
  return true
}
