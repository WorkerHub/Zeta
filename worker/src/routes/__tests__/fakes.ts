import type { D1Database, KVNamespace, R2Bucket } from '@cloudflare/workers-types'
import { createAccessToken } from '../../lib/auth'
import type { Env } from '../../types'

export interface DbCall {
  sql: string
  args: unknown[]
}

// Returns the row (first), rows (all) or nothing (run) for a statement.
export type DbHandler = (sql: string, args: unknown[]) => unknown

// Emulates the rate_limits statements issued by lib/auth.ts against an in-memory map.
function rateLimitTable() {
  const rows = new Map<string, { count: number; expires_at: number }>()
  const exec = (sql: string, args: unknown[]): unknown => {
    if (sql.startsWith('SELECT count')) {
      const [key, ts] = args as [string, number]
      const row = rows.get(key)
      if (row && row.expires_at > ts) return { count: row.count }
      return null
    }
    if (sql.startsWith('INSERT INTO')) {
      const [key, expiresAt, ts] = args as [string, number, number]
      const row = rows.get(key)
      const next =
        !row || row.expires_at <= ts
          ? { count: 1, expires_at: expiresAt }
          : { count: row.count + 1, expires_at: row.expires_at }
      rows.set(key, next)
      return { count: next.count, expires_at: next.expires_at }
    }
    if (sql.startsWith('UPDATE')) {
      const row = rows.get(args[0] as string)
      if (row) row.count = Math.max(row.count - 1, 0)
      return null
    }
    if (sql.includes('WHERE key = ?1')) rows.delete(args[0] as string)
    else for (const [key, row] of rows) if (row.expires_at <= (args[0] as number)) rows.delete(key)
    return null
  }
  return { rows, exec }
}

// Minimal in-memory stand-in for a D1 binding: every executed statement is recorded and
// answered by `handler`. Rate-limit counters are emulated unless `rateLimits` is false, in which
// case those statements go to `handler` too (returning null makes lib/auth.ts fall back to KV).
export function fakeD1(handler: DbHandler = () => null, opts: { rateLimits?: boolean } = {}) {
  const calls: DbCall[] = []
  const rateLimits = rateLimitTable()
  const exec = (sql: string, args: unknown[]) => {
    calls.push({ sql, args })
    if (opts.rateLimits !== false && /rate_limits\b/.test(sql)) return rateLimits.exec(sql, args)
    return handler(sql, args)
  }
  const statement = (sql: string, args: unknown[] = []) => ({
    sql,
    args,
    bind: (...next: unknown[]) => statement(sql, next),
    first: async () => exec(sql, args) ?? null,
    all: async () => {
      const rows = exec(sql, args)
      return { results: Array.isArray(rows) ? rows : [], meta: {} }
    },
    // `handler` may return { changes: n } to report how many rows a run() touched (default 1).
    run: async () => {
      const res = exec(sql, args) as { changes?: unknown } | null | undefined
      return { results: [], meta: { changes: typeof res?.changes === 'number' ? res.changes : 1 } }
    },
  })
  const db = {
    prepare: (sql: string) => statement(sql),
    batch: async (stmts: Array<ReturnType<typeof statement>>) =>
      stmts.map((s) => {
        exec(s.sql, s.args)
        return { results: [], meta: {} }
      }),
    // D1's multi-statement exec(): recorded as one call (the setup runner applies a whole
    // migration with it). No SQL is emulated here — tests that need real DDL use sqliteD1().
    exec: async (sql: string) => {
      calls.push({ sql, args: [] })
      return { count: 0, duration: 0 }
    },
  }
  return { db: db as unknown as D1Database, calls, rateLimits: rateLimits.rows }
}

export function fakeKV(): KVNamespace {
  const store = new Map<string, string>()
  return {
    get: async (key: string) => store.get(key) ?? null,
    put: async (key: string, value: string) => {
      store.set(key, value)
    },
    delete: async (key: string) => {
      store.delete(key)
    },
  } as unknown as KVNamespace
}

// Minimal in-memory R2 bucket stand-in: `head`/`delete` over a Map. Tests seed or inspect the
// returned `objects` map; the bucket object satisfies the `SPARK_JARS` binding type.
export function fakeR2Bucket() {
  const objects = new Map<string, { size: number }>()
  const bucket = {
    head: async (key: string) => {
      const object = objects.get(key)
      return object ? { key, size: object.size } : null
    },
    delete: async (key: string) => {
      objects.delete(key)
    },
  } as unknown as R2Bucket
  return { bucket, objects }
}

export function fakeEnv(overrides: Partial<Env> = {}): Env {
  return {
    DB: fakeD1().db,
    KV: fakeKV(),
    ASSETS: { fetch: async () => new Response('spa') },
    SPARK_JARS: fakeR2Bucket().bucket,
    R2_JAR_BUCKET: 'test-jar-bucket',
    R2_ACCESS_KEY_ID: 'test-access-key',
    R2_SECRET_ACCESS_KEY: 'test-secret-key',
    CF_ACCOUNT_ID: 'test-account-id',
    JWT_SECRET: 'test-jwt-secret',
    ENCRYPTION_KEY: 'ab'.repeat(32),
    SETUP_SECRET: 'test-setup-secret',
    APP_URL: 'http://localhost:8787',
    // The three-state contract resolves an unset TABLE_PREFIX to the default `zeta_` prefix.
    // Most tests model an explicitly-unprefixed deployment instead (a still-supported state) so
    // their SQL expectations stay meaningful; the default state gets dedicated coverage in
    // db.test.ts and the prefix-guard tests.
    TABLE_PREFIX: '',
    ...overrides,
  } as Env
}

// Sends a request through the real Worker entry point. `flush` settles the waitUntil() work the
// request registered; for a streaming response that work is registered while the body is read, so
// callers that read the body must flush afterwards (see callWorkerStream).
async function dispatch(
  env: Env,
  path: string,
  init?: RequestInit
): Promise<{ response: Response; flush: () => Promise<void> }> {
  const { default: worker } = await import('../../index')
  const pending: Promise<unknown>[] = []
  const ctx = {
    waitUntil: (p: Promise<unknown>) => {
      pending.push(p)
    },
    passThroughOnException: () => {},
    props: {},
  }
  const res = await worker.fetch(
    new Request(path.startsWith('http') ? path : `http://localhost:8787${path}`, init) as never,
    env,
    ctx as never
  )
  return {
    response: res as unknown as Response,
    flush: async () => {
      await Promise.allSettled(pending)
    },
  }
}

// Sends a request and waits for waitUntil() work, without reading the response body (JSON callers).
// `path` may also be an absolute URL (e.g. to send it over https).
export async function callWorker(env: Env, path: string, init?: RequestInit): Promise<Response> {
  const { response, flush } = await dispatch(env, path, init)
  await flush()
  return response
}

// The parsed events of a streaming batch response: one object per line, in order.
export interface BatchEvent {
  type: 'started' | 'statement_started' | 'statement_done' | 'done' | 'error'
  index?: number
  statementCount?: number
  result?: Record<string, unknown>
  halted?: boolean
  cancelled?: boolean
  message?: string
  run_id?: string
  seq?: number
  executed_at?: number
}

// Sends a streaming request, reads the body to completion (running the worker's stream), then waits
// for its waitUntil() work. Returns the status and the parsed NDJSON events.
export async function callWorkerStream(
  env: Env,
  path: string,
  init?: RequestInit
): Promise<{ status: number; events: BatchEvent[] }> {
  const { response, flush } = await dispatch(env, path, init)
  const text = await response.text()
  await flush()
  return {
    status: response.status,
    events: text
      .split('\n')
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line) as BatchEvent),
  }
}

// Reconstructs the JSON body the batch endpoint used to return from the stream's events, so the
// tests that asserted on that shape keep working unchanged.
export function batchBody(events: BatchEvent[]): {
  results: Array<Record<string, unknown>>
  halted: boolean
  cancelled: boolean
  run_id?: string
  seq?: number
  executed_at?: number
} {
  const started = events.find((e) => e.type === 'started')
  const done = events.find((e) => e.type === 'done')
  return {
    results: events.filter((e) => e.type === 'statement_done').map((e) => e.result as Record<string, unknown>),
    halted: done?.halted ?? false,
    cancelled: done?.cancelled ?? false,
    ...(started?.run_id !== undefined ? { run_id: started.run_id } : {}),
    ...(started?.seq !== undefined ? { seq: started.seq } : {}),
    ...(started?.executed_at !== undefined ? { executed_at: started.executed_at } : {}),
  }
}

export const postJson = (body: unknown, extra: RequestInit = {}): RequestInit => ({
  method: 'POST',
  ...extra,
  headers: { 'Content-Type': 'application/json', ...(extra.headers as Record<string, string> | undefined) },
  body: JSON.stringify(body),
})

export async function bearer(env: Env, userId: string, role: 'admin' | 'member' = 'member') {
  return { Authorization: `Bearer ${await createAccessToken(userId, role, env)}` }
}
