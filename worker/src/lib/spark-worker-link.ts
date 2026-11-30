// ── Spark Worker UI link rewriting ──────────────────────────────────────────────────────────────
// Spark's application UI and History Server emit executor log links that point straight at the
// Worker UI host Spark runs on, e.g. `spark:8082/logPage/?appId=…&executorId=…&logType=…`. That
// host is a container-internal name the browser cannot resolve, so the two proxies rewrite those
// links into Zeta's Worker UI reverse proxy mount. The database context rides in the Worker UI
// session cookie, which the Spark UI / History Server session bootstrap mints alongside its own.

export const SPARK_WORKER_MOUNT = '/spark-worker'
export const SPARK_WORKER_SESSION_COOKIE = 'spark_worker_session'

// Fixed by the apollo deployment's entrypoint: Master is 8081, the query service 8080, and the
// Worker UI 8082. The rewrite target is therefore the fixed host `spark:8082`, never discovered.
const SPARK_WORKER_UI_HOST = 'spark'
const SPARK_WORKER_UI_PORT = '8082'
const SPARK_WORKER_HOST_PORT = `${SPARK_WORKER_UI_HOST}:${SPARK_WORKER_UI_PORT}`

// Spark emits the Worker UI address as a bare `host:port` (parsed by a browser as a `spark:` URL
// scheme), but tolerate the absolute and protocol-relative spellings too.
function stripScheme(value: string): string {
  const lower = value.toLowerCase()
  if (lower.startsWith('http://')) return value.slice('http://'.length)
  if (lower.startsWith('https://')) return value.slice('https://'.length)
  if (lower.startsWith('//')) return value.slice(2)
  return value
}

/**
 * Rewrites a value that points at the fixed Worker UI host (`spark:8082`) into the Worker UI
 * reverse proxy mount. The data-source context rides in the Worker UI session cookie, established
 * together with the Spark UI / History Server session, so it never has to appear in a URL. Returns
 * null for anything else, so callers can fall through to their normal rewriting.
 */
export function rewriteSparkWorkerLink(val: string): string | null {
  if (!val || typeof val !== 'string') return null
  const trimmed = val.trim()
  if (!trimmed) return null

  const body = stripScheme(trimmed)
  if (!body.toLowerCase().startsWith(SPARK_WORKER_HOST_PORT)) return null
  let rest = body.slice(SPARK_WORKER_HOST_PORT.length)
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

  return `${SPARK_WORKER_MOUNT}${path}${query}${hash}`
}

/**
 * Rewrites Spark Worker UI (`spark:8082`) links embedded in the string values of a JSON document.
 * Spark carries the executor stdout/stderr links in REST JSON (for example the History Server's
 * `allexecutors` response under each executor's `executorLogs`), not only in HTML, so the JSON
 * proxy branch has to run the same rewriteSparkWorkerLink treatment. This stays at the raw-text
 * level — like the JSON origin sanitisation already in place — so non-target fields keep their
 * exact bytes and JSON is never re-serialised. The boundary lookahead keeps `spark:80820` and
 * similar host:port spellings intact.
 */
export function rewriteSparkWorkerLinksInJson(rawJson: string): string {
  if (!rawJson || typeof rawJson !== 'string') return rawJson
  // Spark emits the Worker UI address with no scheme, `http://`, `https://`, or `//`; the URL then
  // runs to the enclosing JSON string boundary (a quote, backslash, or whitespace).
  const pattern = /(?:https?:\/\/|\/\/)?spark:8082(?=[/?#"\\\s]|$)(?:[/?#][^"\\\s]*)?/gi
  return rawJson.replace(pattern, (match) => rewriteSparkWorkerLink(match) ?? match)
}
