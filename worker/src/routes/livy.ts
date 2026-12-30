import type { Context } from 'hono'
import { Hono } from 'hono'
import { now, tables } from '../lib/db'
import { uuid } from '../lib/id'
import { MAX_LOG_BYTES, MAX_LOG_LINES, truncateLogTail } from '../lib/log-archive'
import { openSecret } from '../lib/secrets'
import type { SparkAccess } from '../lib/spark-access'
import { normalizeSparkAccess } from '../lib/spark-access'
import { sanitize } from '../lib/spark-executor'
import { type Permission, permissionRank } from '../lib/sql-guard'
import { requireAuth } from '../middleware/auth'
import type { DatabaseRow, Env, LivyBatchRow, Variables } from '../types'

// ── Livy Forwarding Layer (Batches / Logs) ───────────────────────────────────
// Proxies requests to a Spark Livy 0.8.0 instance using the stored platform token.
// Fixed configuration: spark.hadoop.hive.metastore.schema.verification=false and
// spark.cores.max=2 are injected into POST /batches on the server side. The latter fills the
// Worker's two cores because the single-flight gate keeps the registration table to at most one
// non-terminal row per database.
// Submissions are single-flight: the registration table admits at most one non-terminal batch per
// database, enforced atomically by a partial unique index. A concurrent submit that loses the race
// to the INSERT cleans up the Livy job it just created before returning 409.
// Credentials and internal URLs are never echoed to clients or logs.

const livy = new Hono<{ Bindings: Env; Variables: Variables }>()
livy.use('*', requireAuth)

type Ctx = Context<{ Bindings: Env; Variables: Variables }>

export const FIXED_LIVY_CONF = {
  'spark.hadoop.hive.metastore.schema.verification': 'false',
}

// Team-level whitelist directory for Spark Livy submits. A `file` entered in "filename" mode
// (a bare jar name such as `spark-examples_2.12-3.5.3.jar`) is resolved under this directory
// before the payload is forwarded to Livy. Configurable via the optional LIVY_JARS_DIR var,
// which patch-wrangler injects from the GitHub repo Variable of the same name; the fallback is
// the Livy-side default the platform agrees on.
export const DEFAULT_LIVY_JARS_DIR = '/data/jars'

export function livyJarsDir(env: Env): string {
  const dir = env.LIVY_JARS_DIR?.trim()
  return dir || DEFAULT_LIVY_JARS_DIR
}

// Resolves a Livy submit `file`:
//   - a URL (any `://` scheme) and an absolute path (leading `/`) pass through unchanged;
//   - a bare filename is resolved under the whitelist jars directory, canonicalised to a single
//     `/` between the directory and the name;
//   - a bare filename whose path segments contain `..` is rejected so it can never escape the
//     whitelist directory.
export function resolveSparkFile(file: string, dir: string): { ok: true; file: string } | { ok: false; error: string } {
  const trimmed = file.trim()
  if (trimmed.includes('://') || trimmed.startsWith('/')) {
    return { ok: true, file: trimmed }
  }
  if (trimmed.split('/').includes('..')) {
    return { ok: false, error: 'file must not contain path traversal (..)' }
  }
  const base = dir.trim().replace(/\/+$/, '')
  return { ok: true, file: base ? `${base}/${trimmed}` : `/${trimmed}` }
}

// Keys the platform owns. A user-supplied conf entry that collides with any of these rejects the
// whole submission and names the offending key — we never silently override platform config.
const RESERVED_CONF_KEYS = new Set([
  'spark.master',
  'spark.submit.deployMode',
  'spark.cores.max',
  'spark.hadoop.hive.metastore.schema.verification',
  'spark.driver.memory',
  'spark.executor.memory',
  'spark.driver.memoryOverhead',
  'spark.executor.memoryOverhead',
  'spark.driver.cores',
  'spark.executor.cores',
  'spark.executor.instances',
  'spark.dynamicAllocation.maxExecutors',
  'spark.driver.extraJavaOptions',
  'spark.executor.extraJavaOptions',
  'spark.driver.extraClassPath',
  'spark.executor.extraClassPath',
])

// The two memory keys are not just reserved: they map to the resource section fields.
const MEMORY_CONF_KEYS = new Set(['spark.driver.memory', 'spark.executor.memory'])

const MAX_DRIVER_MEMORY_BYTES = 2 * 1024 ** 3
const MAX_EXECUTOR_MEMORY_BYTES = 1.5 * 1024 ** 3
const MAX_USER_CONF_ENTRIES = 50
const MAX_USER_CONF_KEY_LENGTH = 128
const MAX_USER_CONF_VALUE_LENGTH = 512
const MAX_LOG_SIZE_PARAM = 5000

// Spark memory sizes: a decimal number with an optional unit suffix. Unitless values are bytes.
const MEMORY_UNIT_BYTES: Record<string, number> = {
  b: 1,
  k: 1024,
  kb: 1024,
  m: 1024 ** 2,
  mb: 1024 ** 2,
  g: 1024 ** 3,
  gb: 1024 ** 3,
  t: 1024 ** 4,
  tb: 1024 ** 4,
  p: 1024 ** 5,
  pb: 1024 ** 5,
}

function parseMemoryToBytes(value: string): number | null {
  const match = /^(\d+(?:\.\d+)?)\s*([a-zA-Z]+)?$/.exec(value.trim())
  if (!match) return null
  const number = Number(match[1])
  if (!Number.isFinite(number)) return null
  const unit = (match[2] ?? 'b').toLowerCase()
  const multiplier = MEMORY_UNIT_BYTES[unit]
  if (multiplier === undefined) return null
  return number * multiplier
}

// Normalises a memory size that has already passed parseMemoryToBytes into an
// integer-unit string Spark 3.5.3's spark-submit accepts. Decimal strings are
// scaled down to a whole unit (e.g. '1.5g' -> '1536m'); whole-megabyte values
// become integer MB, the most compatible form. Values below 1 MB fall back to
// integer KB, then integer bytes, preserving the numeric size exactly.
export function normalizeMemory(value: string): string {
  const bytes = parseMemoryToBytes(value)
  if (bytes === null) return value.trim()

  if (bytes >= 1024 ** 2 && bytes % 1024 ** 2 === 0) {
    return `${bytes / 1024 ** 2}m`
  }
  if (bytes >= 1024 && bytes % 1024 === 0) {
    return `${bytes / 1024}k`
  }
  if (Number.isInteger(bytes)) {
    return `${bytes}b`
  }
  // Fallback for any non-whole-byte size (e.g. '1.1g'): round to the nearest
  // whole byte and keep it positive, so the emitted size is an integer string
  // Spark accepts rather than a decimal.
  return `${Math.max(1, Math.round(bytes))}b`
}

// Terminal states the single-flight gate and the web UI agree on. Any other Livy state
// (starting, running, idle, busy, recovering, not_started, …) is in-flight and blocks a
// new submission for the same database.
const TERMINAL_LIVY_STATES = ['success', 'dead', 'killed', 'error', 'unknown'] as const

const isTerminalLivyState = (state: string): boolean =>
  (TERMINAL_LIVY_STATES as readonly string[]).includes(state.toLowerCase())

// Terminal states that still hold a fetchable driver log in Livy. `unknown` is the sentinel
// written when Livy answers 404 (the batch is already purged), so there is nothing left to archive.
const ARCHIVABLE_TERMINAL_STATES = ['success', 'dead', 'killed', 'error'] as const

const isArchivableTerminalState = (state: string): boolean =>
  (ARCHIVABLE_TERMINAL_STATES as readonly string[]).includes(state.toLowerCase())

// The message both the pre-flight check and the INSERT gate return when a job is already
// in flight for the same database.
const SINGLE_FLIGHT_ERROR =
  'A batch job is already running for this Spark database. Wait for it to finish, or terminate it first.'

// The fixed driver-log line that carries the Spark application id in client mode:
//   StandaloneSchedulerBackend: Connected to Spark cluster with app ID app-…
// Livy returns logs as an array of strings. Parse the first match; nothing is produced when the
// line is absent, so a batch whose log does not (yet) carry it keeps app_id null.
const APP_ID_LOG_LINE = /StandaloneSchedulerBackend:\s*Connected to Spark cluster with app ID\s+(app-[^\s"']+)/i

export function extractAppIdFromDriverLog(logs: unknown): string | null {
  if (!Array.isArray(logs)) return null
  for (const line of logs) {
    if (typeof line !== 'string') continue
    const match = line.match(APP_ID_LOG_LINE)
    if (match?.[1]) return match[1]
  }
  return null
}

interface ResolvedLivyTarget {
  databaseId: string
  livyUrl: string
  livyToken: string
  access: SparkAccess
}

async function resolveLivyTarget(
  c: Ctx,
  databaseId: string,
  requiredPermission: Permission = 'read'
): Promise<ResolvedLivyTarget | Response> {
  const T = tables(c.env)
  const db = await c.env.DB.prepare(`SELECT * FROM ${T.d1_databases} WHERE id = ?1 AND is_active = 1`)
    .bind(databaseId)
    .first<DatabaseRow>()
  if (!db) return c.json({ error: 'Database not found' }, 404)
  let userPerm: Permission | null = null
  if (c.get('userRole') !== 'admin') {
    const perm = await c.env.DB.prepare(
      `SELECT permission FROM ${T.user_database_permissions} WHERE user_id = ?1 AND database_id = ?2`
    )
      .bind(c.get('userId'), databaseId)
      .first<{ permission: string }>()
    if (!perm) return c.json({ error: 'Access denied' }, 403)
    userPerm = perm.permission as Permission
  }
  if ((db.kind ?? 'sqlite') !== 'spark') {
    return c.json({ error: 'Livy is only available for Spark databases' }, 400)
  }
  if (!db.connection_secret) {
    return c.json({ error: 'Livy is not configured for this database' }, 400)
  }
  try {
    const unsealed = JSON.parse(await openSecret(c.env, db.connection_secret))
    const access = normalizeSparkAccess(unsealed)
    if (!access.ok || !access.access.livy_url || !access.access.livy_platform_token) {
      return c.json({ error: 'Livy is not configured for this database' }, 400)
    }
    if (userPerm !== null && (permissionRank(userPerm) ?? -1) < permissionRank(requiredPermission)) {
      return c.json({ error: 'Access denied' }, 403)
    }
    return {
      databaseId,
      livyUrl: access.access.livy_url,
      livyToken: access.access.livy_platform_token,
      access: access.access,
    }
  } catch {
    return c.json({ error: 'Failed to read database connection' }, 500)
  }
}

interface LivyFetchResult {
  ok: boolean
  status: number
  data: unknown
}

function sanitizeLivyErrorData(data: unknown, access: SparkAccess): { error: string } {
  let rawText = ''
  if (data && typeof data === 'object') {
    const d = data as Record<string, unknown>
    if (typeof d.error === 'string' && d.error) {
      rawText = d.error
    } else if (typeof d.msg === 'string' && d.msg) {
      rawText = d.msg
    } else if (typeof d.message === 'string' && d.message) {
      rawText = d.message
    } else {
      rawText = JSON.stringify(d)
    }
  } else if (typeof data === 'string') {
    rawText = data
  }
  const clean = sanitize(rawText, access)
  return { error: clean || 'Livy request failed' }
}

async function livyFetch(
  target: ResolvedLivyTarget,
  path: string,
  options: {
    method?: string
    body?: unknown
  } = {}
): Promise<LivyFetchResult> {
  const url = `${target.livyUrl}${path}`
  const headers: Record<string, string> = {
    Authorization: `Bearer ${target.livyToken}`,
    Accept: 'application/json',
  }
  let bodyStr: string | undefined
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json'
    bodyStr = JSON.stringify(options.body)
  }

  let res: Response
  try {
    res = await fetch(url, {
      method: options.method ?? 'GET',
      headers,
      body: bodyStr,
    })
  } catch (err) {
    console.error(`Livy request failed: ${err instanceof Error ? err.name : typeof err}`)
    return { ok: false, status: 502, data: { error: 'The Livy service could not be reached.' } }
  }

  const contentType = res.headers.get('content-type') ?? ''
  let data: unknown
  if (contentType.includes('application/json')) {
    try {
      data = await res.json()
    } catch {
      data = null
    }
  } else {
    data = await res.text()
  }

  if (!res.ok) {
    data = sanitizeLivyErrorData(data, target.access)
  }

  return { ok: res.ok, status: res.status, data }
}

interface InFlightBatchRow {
  id: string
  batch_id: number
}

// The registry's non-terminal rows for one database — the exact predicate the partial unique
// index enforces, so the friendly pre-check and the authoritative gate never disagree.
async function activeBatchRows(c: Ctx, databaseId: string): Promise<InFlightBatchRow[]> {
  const T = tables(c.env)
  const placeholders = TERMINAL_LIVY_STATES.map((_, i) => `?${i + 2}`).join(',')
  const rows = await c.env.DB.prepare(
    `SELECT id, batch_id FROM ${T.livy_batches} WHERE database_id = ?1 AND status NOT IN (${placeholders})`
  )
    .bind(databaseId, ...TERMINAL_LIVY_STATES)
    .all<InFlightBatchRow>()
  return rows.results
}

// Writes a refreshed state back to a registry row only while that row is still in flight. A
// terminal state — most importantly the `killed` written by DELETE /batches/:batchId — must never
// be downgraded by a late or racy refresh (e.g. a list poll that read the row as in-flight just
// before the DELETE settled it). The guard keeps terminal states sticky without disturbing the
// single-flight partial unique index, which only constrains non-terminal rows.
async function writeStatusIfActive(c: Ctx, rowId: string, state: string): Promise<void> {
  const T = tables(c.env)
  const placeholders = TERMINAL_LIVY_STATES.map((_, i) => `?${i + 3}`).join(',')
  await c.env.DB.prepare(`UPDATE ${T.livy_batches} SET status = ?1 WHERE id = ?2 AND status NOT IN (${placeholders})`)
    .bind(state, rowId, ...TERMINAL_LIVY_STATES)
    .run()
}

// Pulls the live state for one registered batch and writes it back to the registry when the
// answer is authoritative: a 2xx state, or a 404 (the batch is gone). A transient failure is not
// written back, so a flaky Livy read can never release the single-flight slot on its own.
async function refreshBatchStatus(c: Ctx, target: ResolvedLivyTarget, row: InFlightBatchRow): Promise<string | null> {
  const res = await livyFetch(target, `/batches/${encodeURIComponent(String(row.batch_id))}`)
  let state: string | null = null
  if (res.ok && res.data && typeof res.data === 'object') {
    const d = res.data as Record<string, unknown>
    if (typeof d.state === 'string') state = d.state
  } else if (res.status === 404) {
    state = 'unknown'
  }
  if (state !== null) {
    await writeStatusIfActive(c, row.id, state)
    if (isArchivableTerminalState(state)) c.executionCtx.waitUntil(archiveDriverLog(c, target, row.id, row.batch_id))
  }
  return state
}

// Reports the state to surface for one already-fetched batch and keeps the registry status fresh.
// Only a 2xx state or a 404 is authoritative enough to write back; anything else degrades the
// display to 'unknown' without releasing the slot.
async function settleBatchStatus(
  c: Ctx,
  rowId: string,
  batchId: number,
  target: ResolvedLivyTarget,
  res: LivyFetchResult
): Promise<string> {
  if (res.ok && res.data && typeof res.data === 'object') {
    const d = res.data as Record<string, unknown>
    if (typeof d.state === 'string') {
      await writeStatusIfActive(c, rowId, d.state)
      if (isArchivableTerminalState(d.state)) c.executionCtx.waitUntil(archiveDriverLog(c, target, rowId, batchId))
      return d.state
    }
    return 'unknown'
  }
  if (res.status === 404) {
    await writeStatusIfActive(c, rowId, 'unknown')
  }
  return 'unknown'
}

// Fetches a terminal batch's full driver log from Livy and stores the (possibly truncated) tail in
// the registry. Idempotent: a row that already has log_body is left alone, and the UPDATE's
// `log_body IS NULL` guard keeps a concurrent archiver from overwriting it. Best-effort by design —
// a flaky or purged Livy only logs and leaves the row unarchived for a later terminal refresh to
// retry, never failing the request that settled the status. Call sites run it via
// `c.executionCtx.waitUntil(...)`, so the settle/response path is never blocked on Livy.
async function archiveDriverLog(c: Ctx, target: ResolvedLivyTarget, rowId: string, batchId: number): Promise<void> {
  const T = tables(c.env)
  try {
    const existing = await c.env.DB.prepare(`SELECT log_body FROM ${T.livy_batches} WHERE id = ?1`)
      .bind(rowId)
      .first<{ log_body: string | null }>()
    if (existing?.log_body != null) return

    const encoded = encodeURIComponent(String(batchId))
    const first = await livyFetch(target, `/batches/${encoded}/log?from=0&size=${MAX_LOG_LINES}`)
    if (!first.ok || first.status === 404) return
    const data = first.data as { total?: number; log?: string[] } | null
    if (!data || !Array.isArray(data.log)) return

    // The "Connected to Spark cluster with app ID app-…" line appears near the head of the driver
    // log, so the first `from=0` fetch is where it is found. Extract it before the tail refetch
    // below reassigns `lines`, and backfill it in the same UPDATE that stores the body. This closes
    // the archive race: a batch that reached its terminal state without any prior log read now
    // gets its app_id at archive time instead of staying null forever.
    const appId = extractAppIdFromDriverLog(data.log)

    const total = typeof data.total === 'number' ? data.total : data.log.length
    let lines = data.log
    if (total > MAX_LOG_LINES) {
      const from = Math.max(0, total - MAX_LOG_LINES)
      const tail = await livyFetch(target, `/batches/${encoded}/log?from=${from}&size=${MAX_LOG_LINES}`)
      if (!tail.ok || tail.status === 404) return
      const tailData = tail.data as { log?: string[] } | null
      if (!tailData || !Array.isArray(tailData.log)) return
      lines = tailData.log
    }

    const { lines: kept, truncated } = truncateLogTail(lines, MAX_LOG_BYTES, MAX_LOG_LINES)
    await c.env.DB.prepare(
      `UPDATE ${T.livy_batches} SET log_body = ?1, log_truncated = ?2, log_archived_at = ?3, app_id = COALESCE(app_id, ?5) WHERE id = ?4 AND log_body IS NULL`
    )
      .bind(kept.join('\n'), truncated ? 1 : 0, now(), rowId, appId)
      .run()
  } catch (err) {
    console.error(
      `Failed to archive driver log for batch ${batchId}: ${err instanceof Error ? err.message : String(err)}`
    )
  }
}

// ── Batch job submission and monitoring ──────────────────────────────────────

livy.post('/:id/livy/batches', async (c) => {
  const target = await resolveLivyTarget(c, c.req.param('id'), 'write')
  if (target instanceof Response) return target

  const body = await c.req
    .json<{
      file?: unknown
      className?: unknown
      args?: unknown
      jars?: unknown
      files?: unknown
      pyFiles?: unknown
      archives?: unknown
      driverMemory?: unknown
      executorMemory?: unknown
      conf?: unknown
    }>()
    .catch(() => null)
  if (!body || typeof body.file !== 'string' || !body.file.trim()) {
    return c.json({ error: 'file is required' }, 400)
  }
  const file = resolveSparkFile(body.file.trim(), livyJarsDir(c.env))
  if (!file.ok) {
    return c.json({ error: file.error }, 400)
  }

  // Dependency arrays: optional string[] passed through to Livy under their original field names.
  const dependencyArrays: Record<string, string[]> = {}
  for (const field of ['jars', 'files', 'pyFiles', 'archives'] as const) {
    const value = body[field]
    if (value === undefined) continue
    if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
      return c.json({ error: `${field} must be an array of strings` }, 400)
    }
    dependencyArrays[field] = value as string[]
  }

  // Resource section: both fields default to 1g and are always forwarded.
  const driverMemoryRaw = body.driverMemory === undefined ? '1g' : body.driverMemory
  const driverMemoryBytes = typeof driverMemoryRaw === 'string' ? parseMemoryToBytes(driverMemoryRaw) : null
  if (driverMemoryBytes === null || driverMemoryBytes <= 0) {
    return c.json({ error: 'driverMemory must be a memory size such as "1g"' }, 400)
  }
  if (driverMemoryBytes > MAX_DRIVER_MEMORY_BYTES) {
    return c.json({ error: 'driverMemory exceeds the 2g limit' }, 400)
  }
  const driverMemory = normalizeMemory(driverMemoryRaw as string)
  const executorMemoryRaw = body.executorMemory === undefined ? '1g' : body.executorMemory
  if (typeof executorMemoryRaw !== 'string') {
    return c.json({ error: 'executorMemory must be a memory size such as "1g"' }, 400)
  }
  const executorMemoryBytes = parseMemoryToBytes(executorMemoryRaw)
  if (executorMemoryBytes === null || executorMemoryBytes <= 0) {
    return c.json({ error: 'executorMemory must be a memory size such as "1g"' }, 400)
  }
  if (executorMemoryBytes > MAX_EXECUTOR_MEMORY_BYTES) {
    return c.json({ error: 'executorMemory exceeds the 1.5g limit' }, 400)
  }
  const executorMemory = normalizeMemory(executorMemoryRaw)

  // Extra conf section: non-reserved key/value pairs are merged after the platform fixed conf.
  const userConf: Record<string, string> = {}
  if (body.conf !== undefined) {
    if (typeof body.conf !== 'object' || body.conf === null || Array.isArray(body.conf)) {
      return c.json({ error: 'conf must be an object of string values' }, 400)
    }
    const entries = Object.entries(body.conf as Record<string, unknown>)
    if (entries.length > MAX_USER_CONF_ENTRIES) {
      return c.json({ error: `conf cannot contain more than ${MAX_USER_CONF_ENTRIES} entries` }, 400)
    }
    for (const [rawKey, value] of entries) {
      const key = rawKey.trim()
      if (!key || key.length > MAX_USER_CONF_KEY_LENGTH) {
        return c.json({ error: `conf key "${rawKey}" is invalid` }, 400)
      }
      if (RESERVED_CONF_KEYS.has(key)) {
        if (MEMORY_CONF_KEYS.has(key)) {
          const field = key === 'spark.driver.memory' ? 'driverMemory' : 'executorMemory'
          return c.json({ error: `conf key "${key}" is reserved; set ${field} in the resource section instead` }, 400)
        }
        return c.json({ error: `conf key "${key}" is reserved and cannot be overridden` }, 400)
      }
      if (typeof value !== 'string' || value.length > MAX_USER_CONF_VALUE_LENGTH) {
        return c.json({ error: `conf value for "${key}" must be a string` }, 400)
      }
      userConf[key] = value
    }
  }

  const livyPayload: Record<string, unknown> = {
    file: file.file,
    conf: { ...FIXED_LIVY_CONF, 'spark.cores.max': '2', ...userConf },
    driverMemory,
    executorMemory,
    ...dependencyArrays,
  }
  let className: string | null = null
  if (typeof body.className === 'string' && body.className.trim()) {
    className = body.className.trim()
    livyPayload.className = className
  }
  if (Array.isArray(body.args)) {
    livyPayload.args = body.args.map(String)
  } else if (typeof body.args === 'string' && body.args.trim()) {
    livyPayload.args = [body.args.trim()]
  }

  // Friendly single-flight pre-check: refresh the registry's in-flight rows from Livy so their
  // status stays fresh, and reject with a clear message if one is still running. The authoritative
  // gate is the INSERT below — its partial unique index is what stops two concurrent submits.
  const inFlight = await activeBatchRows(c, target.databaseId)
  for (const row of inFlight) {
    const state = await refreshBatchStatus(c, target, row)
    if (state === null || !isTerminalLivyState(state)) {
      return c.json({ error: SINGLE_FLIGHT_ERROR }, 409)
    }
  }

  const res = await livyFetch(target, '/batches', {
    method: 'POST',
    body: livyPayload,
  })

  if (!res.ok) {
    return c.json(res.data, res.status as 200)
  }

  const livyData = res.data as { id: number; state?: string; appId?: string }
  const batchId = livyData.id
  const recordId = uuid()
  const ts = now()
  const T = tables(c.env)

  // After a Livy restart, Livy's in-memory batch_id counter resets to 0 and can collide with a
  // historical *terminal* row in livy_batches. Re-key any terminal collision to a negative archived
  // batch_id before inserting so restarts never wedge submissions behind UNIQUE(database_id, batch_id).
  const prior = await c.env.DB.prepare(
    `SELECT id, status FROM ${T.livy_batches} WHERE database_id = ?1 AND batch_id = ?2`
  )
    .bind(target.databaseId, batchId)
    .first<{ id: string; status: string }>()
  if (prior && isTerminalLivyState(prior.status)) {
    const minRow = await c.env.DB.prepare(
      `SELECT COALESCE(MIN(batch_id), 0) AS min_id FROM ${T.livy_batches} WHERE database_id = ?1`
    )
      .bind(target.databaseId)
      .first<{ min_id: number }>()
    const archivedBatchId = Math.min(0, minRow?.min_id ?? 0) - 1
    await c.env.DB.prepare(`UPDATE ${T.livy_batches} SET batch_id = ?1 WHERE id = ?2`)
      .bind(archivedBatchId, prior.id)
      .run()
  }

  try {
    await c.env.DB.prepare(
      `INSERT INTO ${T.livy_batches} (id, database_id, batch_id, user_id, file, class_name, created_at, status)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'starting')`
    )
      .bind(recordId, target.databaseId, batchId, c.get('userId'), file.file, className, ts)
      .run()
  } catch (err) {
    // The partial unique index admits at most one non-terminal row per database. A concurrent
    // submit that won the race to the INSERT surfaces here as a UNIQUE constraint failure. Clean
    // up the Livy job we just created but could not register, so the loser never leaves an orphan.
    if (/unique constraint failed/i.test(err instanceof Error ? err.message : String(err))) {
      await livyFetch(target, `/batches/${encodeURIComponent(String(batchId))}`, { method: 'DELETE' })
      return c.json({ error: SINGLE_FLIGHT_ERROR }, 409)
    }
    throw err
  }

  return c.json(
    {
      id: recordId,
      batch_id: batchId,
      state: livyData.state ?? 'starting',
      // The Livy batch state's appId is null in client mode, so it is never trusted here; the
      // application id is parsed from the driver log later and surfaced from the registry instead.
      appId: null,
      file: file.file,
      class_name: className,
      created_at: ts,
    },
    201
  )
})

livy.get('/:id/livy/batches', async (c) => {
  const target = await resolveLivyTarget(c, c.req.param('id'), 'read')
  if (target instanceof Response) return target

  const T = tables(c.env)
  const rows = await c.env.DB.prepare(
    `SELECT * FROM ${T.livy_batches} WHERE database_id = ?1 AND user_id = ?2 ORDER BY created_at DESC LIMIT 50`
  )
    .bind(target.databaseId, c.get('userId'))
    .all<LivyBatchRow>()

  const results = await Promise.all(
    rows.results.map(async (row) => {
      // Terminal rows are settled for good: re-querying Livy for a killed batch (which Livy has
      // already purged, so it answers 404) would downgrade the sticky `killed` back to `unknown`.
      // Surface the stored terminal state directly and never touch the registry.
      const state = isTerminalLivyState(row.status)
        ? row.status
        : await settleBatchStatus(
            c,
            row.id,
            row.batch_id,
            target,
            await livyFetch(target, `/batches/${encodeURIComponent(String(row.batch_id))}`)
          )
      // Retry a failed archive for an already-terminal row that still lacks a body. The terminal
      // branch above does not re-query Livy for state, so this is the only place a batch whose
      // archive failed on first sight gets another chance.
      if (isArchivableTerminalState(row.status) && row.log_body == null) {
        c.executionCtx.waitUntil(archiveDriverLog(c, target, row.id, row.batch_id))
      }
      return {
        id: row.id,
        batch_id: row.batch_id,
        file: row.file,
        class_name: row.class_name,
        created_at: row.created_at,
        state,
        appId: row.app_id ?? null,
      }
    })
  )

  return c.json({ results })
})

livy.get('/:id/livy/batches/:batchId', async (c) => {
  const target = await resolveLivyTarget(c, c.req.param('id'), 'read')
  if (target instanceof Response) return target

  const rawBatchId = c.req.param('batchId')
  const batchIdNum = Number(rawBatchId)
  if (!rawBatchId.trim() || !Number.isInteger(batchIdNum)) {
    return c.json({ error: 'Batch not found' }, 404)
  }

  const T = tables(c.env)
  const batchRow = await c.env.DB.prepare(
    `SELECT id, app_id FROM ${T.livy_batches} WHERE database_id = ?1 AND user_id = ?2 AND batch_id = ?3`
  )
    .bind(target.databaseId, c.get('userId'), batchIdNum)
    .first<{ id: string; app_id: string | null }>()
  if (!batchRow) return c.json({ error: 'Batch not found' }, 404)

  const batchId = encodeURIComponent(String(batchIdNum))
  const res = await livyFetch(target, `/batches/${batchId}`)
  if (res.status === 404) {
    await writeStatusIfActive(c, batchRow.id, 'unknown')
    return c.json({ error: 'Batch not found' }, 404)
  }
  if (res.ok && res.data && typeof res.data === 'object') {
    const d = res.data as Record<string, unknown>
    if (typeof d.state === 'string') {
      await writeStatusIfActive(c, batchRow.id, d.state)
      if (isArchivableTerminalState(d.state))
        c.executionCtx.waitUntil(archiveDriverLog(c, target, batchRow.id, batchIdNum))
    }
    // The Livy batch detail's own appId is untrustworthy in client mode; surface the registry value.
    return c.json({ ...d, appId: batchRow.app_id ?? null }, res.status as 200)
  }
  return c.json(res.data, res.status as 200)
})

livy.get('/:id/livy/batches/:batchId/log', async (c) => {
  const target = await resolveLivyTarget(c, c.req.param('id'), 'read')
  if (target instanceof Response) return target

  const rawBatchId = c.req.param('batchId')
  const batchIdNum = Number(rawBatchId)
  if (!rawBatchId.trim() || !Number.isInteger(batchIdNum)) {
    return c.json({ error: 'Batch not found' }, 404)
  }

  const T = tables(c.env)
  const batchRow = await c.env.DB.prepare(
    `SELECT id, status, app_id, log_body, log_truncated FROM ${T.livy_batches} WHERE database_id = ?1 AND user_id = ?2 AND batch_id = ?3`
  )
    .bind(target.databaseId, c.get('userId'), batchIdNum)
    .first<{ id: string; status: string; app_id: string | null; log_body: string | null; log_truncated: number }>()
  if (!batchRow) return c.json({ error: 'Batch not found' }, 404)

  // Archive-first read: a terminal batch whose driver log was already archived is served from
  // Zeta's own copy, so the log stays readable after Livy restarts or purges the batch.
  if (isTerminalLivyState(batchRow.status) && batchRow.log_body !== null) {
    const log = batchRow.log_body.split('\n')
    // A row archived by an older worker may still carry a null app_id even though its stored body
    // contains the app-id line. Backfill it here so the Spark UI button renders on the next list
    // poll instead of staying missing forever.
    if (batchRow.app_id == null) {
      const appId = extractAppIdFromDriverLog(log)
      if (appId) {
        await c.env.DB.prepare(`UPDATE ${T.livy_batches} SET app_id = ?1 WHERE id = ?2 AND app_id IS NULL`)
          .bind(appId, batchRow.id)
          .run()
      }
    }
    return c.json({
      id: batchIdNum,
      from: 0,
      size: log.length,
      total: log.length,
      log,
      truncated: batchRow.log_truncated === 1,
      archived: true,
    })
  }

  const searchParams = new URLSearchParams()
  const from = c.req.query('from')
  const size = c.req.query('size')
  if (from !== undefined && /^\d+$/.test(from)) searchParams.set('from', from)
  if (size !== undefined && /^\d+$/.test(size)) {
    searchParams.set('size', String(Math.min(Number(size), MAX_LOG_SIZE_PARAM)))
  }
  const qs = searchParams.toString() ? `?${searchParams.toString()}` : ''

  const batchId = encodeURIComponent(String(batchIdNum))
  const res = await livyFetch(target, `/batches/${batchId}/log${qs}`)
  if (res.status === 404) return c.json({ error: 'Batch not found' }, 404)

  // The driver log is the authoritative source for the application id (the Livy batch state's
  // appId is null in client mode). Parse it on the way out and store the result when found.
  const logLines = res.data && typeof res.data === 'object' ? (res.data as Record<string, unknown>).log : undefined
  const appId = extractAppIdFromDriverLog(logLines)
  if (appId) {
    await c.env.DB.prepare(`UPDATE ${T.livy_batches} SET app_id = ?1 WHERE id = ?2`).bind(appId, batchRow.id).run()
  }

  if (res.ok) {
    return c.json({ ...(res.data as Record<string, unknown>), truncated: false, archived: false }, res.status as 200)
  }
  return c.json(res.data, res.status as 200)
})

livy.delete('/:id/livy/batches/:batchId', async (c) => {
  const target = await resolveLivyTarget(c, c.req.param('id'), 'write')
  if (target instanceof Response) return target

  const rawBatchId = c.req.param('batchId')
  const batchIdNum = Number(rawBatchId)
  if (!rawBatchId.trim() || !Number.isInteger(batchIdNum)) {
    return c.json({ error: 'Batch not found' }, 404)
  }

  const T = tables(c.env)
  const batchRow = await c.env.DB.prepare(
    `SELECT id, user_id FROM ${T.livy_batches} WHERE database_id = ?1 AND batch_id = ?2`
  )
    .bind(target.databaseId, batchIdNum)
    .first<{ id: string; user_id: string }>()
  if (!batchRow) return c.json({ error: 'Batch not found' }, 404)

  // Ownership: the submitter or an admin. A non-owner is answered with 404, exactly like
  // detail/log, so a caller cannot learn whether another user's batch exists.
  if (batchRow.user_id !== c.get('userId') && c.get('userRole') !== 'admin') {
    return c.json({ error: 'Batch not found' }, 404)
  }

  // Best-effort archive driver log *before* sending DELETE (Livy immediately purges the batch and
  // its logs from memory once killed, which otherwise makes a post-DELETE log fetch 404).
  await archiveDriverLog(c, target, batchRow.id, batchIdNum).catch(() => {})

  // Forward the kill to Livy. Fail-closed: only a 2xx or a 404 proves the job is gone (or was
  // already gone). Any other failure keeps the slot, so a still-running job is not orphaned.
  const kill = await livyFetch(target, `/batches/${encodeURIComponent(String(batchIdNum))}`, { method: 'DELETE' })
  if (!kill.ok && kill.status !== 404) {
    return c.json(kill.data, 502)
  }
  // Never overwrite an already-terminal state (e.g. a batch that finished `success` right before kill).
  await c.env.DB.prepare(
    `UPDATE ${T.livy_batches} SET status = 'killed'
     WHERE id = ?1 AND status NOT IN ('success', 'dead', 'killed', 'error')`
  )
    .bind(batchRow.id)
    .run()

  return c.json({ status: 'killed' })
})

export default livy
