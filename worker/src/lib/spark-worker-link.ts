// ── Spark fixed-host link rewriting ─────────────────────────────────────────────────────────────
// Spark's application UI, History Server, Master UI and Worker UI link to each other by the fixed
// container-internal host names `spark:8081` (Master UI) and `spark:8082` (Worker UI). A browser
// cannot resolve those names, so every reverse proxy rewrites them into Zeta's mounts before the
// response leaves the Worker. The database context rides in each mount's session cookie, minted by
// the proxy's session bootstrap, so it never has to appear in a URL.

export const SPARK_WORKER_MOUNT = '/spark-worker'
export const SPARK_MASTER_MOUNT = '/spark-master'
export const SPARK_WORKER_SESSION_COOKIE = 'spark_worker_session'
export const SPARK_MASTER_SESSION_COOKIE = 'spark_master_session'

// Fixed by the apollo deployment's entrypoint: Master is 8081, the query service 8080, and the
// Worker UI 8082. The rewrite targets are the fixed host names, never discovered.
const SPARK_HOST = 'spark'
const SPARK_MASTER_UI_PORT = '8081'
const SPARK_WORKER_UI_PORT = '8082'
const FIXED_HOSTS = [
  { hostPort: `${SPARK_HOST}:${SPARK_MASTER_UI_PORT}`, mount: SPARK_MASTER_MOUNT },
  { hostPort: `${SPARK_HOST}:${SPARK_WORKER_UI_PORT}`, mount: SPARK_WORKER_MOUNT },
] as const

// Spark emits the Master/Worker UI addresses as a bare `host:port` (parsed by a browser as a
// `spark:` URL scheme), but tolerate the absolute and protocol-relative spellings too.
function stripScheme(value: string): string {
  const lower = value.toLowerCase()
  if (lower.startsWith('http://')) return value.slice('http://'.length)
  if (lower.startsWith('https://')) return value.slice('https://'.length)
  if (lower.startsWith('//')) return value.slice(2)
  return value
}

/**
 * Rewrites a value that points at a fixed Spark host (`spark:8081` Master UI or `spark:8082` Worker
 * UI) into the matching reverse proxy mount. Returns null for anything else, so callers can fall
 * through to their normal rewriting.
 */
export function rewriteSparkFixedHostLink(val: string): string | null {
  if (!val || typeof val !== 'string') return null
  const trimmed = val.trim()
  if (!trimmed) return null

  const body = stripScheme(trimmed)
  const lower = body.toLowerCase()
  for (const { hostPort, mount } of FIXED_HOSTS) {
    if (!lower.startsWith(hostPort)) continue
    let rest = body.slice(hostPort.length)
    if (rest.length > 0 && !rest.startsWith('/') && !rest.startsWith('?') && !rest.startsWith('#')) {
      return null
    }

    let hash = ''
    const hashIdx = rest.indexOf('#')
    if (hashIdx >= 0) {
      hash = rest.slice(hashIdx)
      rest = rest.slice(0, hashIdx)
    }
    let query = ''
    const queryIdx = rest.indexOf('?')
    if (queryIdx >= 0) {
      query = rest.slice(queryIdx)
      rest = rest.slice(0, queryIdx)
    }
    const path = rest.startsWith('/') ? rest : `/${rest}`

    return `${mount}${path}${query}${hash}`
  }
  return null
}

/**
 * Rewrites the fixed Spark hosts (`spark:8081`, `spark:8082`) embedded in the string values of a
 * JSON document. Spark carries the executor stdout/stderr links in REST JSON (for example the
 * History Server's `allexecutors` response under each executor's `executorLogs`), not only in HTML,
 * so the JSON proxy branch has to run the same rewriteSparkFixedHostLink treatment. This stays at
 * the raw-text level — like the JSON origin sanitisation already in place — so non-target fields
 * keep their exact bytes and JSON is never re-serialised. The boundary lookahead keeps `spark:80810`
 * / `spark:80820` and similar host:port spellings intact.
 */
export function rewriteSparkFixedHostLinksInJson(rawJson: string): string {
  if (!rawJson || typeof rawJson !== 'string') return rawJson
  // Spark emits these addresses with no scheme, `http://`, `https://`, or `//`; the URL then runs to
  // the enclosing JSON string boundary (a quote, backslash, or whitespace).
  const pattern = /(?:https?:\/\/|\/\/)?spark:808[12](?=[/?#"\\\s]|$)(?:[/?#][^"\\\s]*)?/gi
  return rawJson.replace(pattern, (match) => rewriteSparkFixedHostLink(match) ?? match)
}
