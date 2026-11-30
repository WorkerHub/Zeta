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

// Sends a request through the real Worker entry point and waits for waitUntil() work.
// `path` may also be an absolute URL (e.g. to send it over https).
export async function callWorker(env: Env, path: string, init?: RequestInit): Promise<Response> {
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
  await Promise.allSettled(pending)
  return res as unknown as Response
}

// Reads a streaming response to completion, then re-materialises it as text so tests can read the
// body again. Reading drives the producer to the end, which is also what registers its waitUntil
// work (history rows, saved runs, execution cleanup) before we await it here.
export async function callWorkerStream(env: Env, path: string, init?: RequestInit): Promise<Response> {
  const { default: worker } = await import('../../index')
  const pending: Promise<unknown>[] = []
  const ctx = {
    waitUntil: (p: Promise<unknown>) => {
      pending.push(p)
    },
    passThroughOnException: () => {},
    props: {},
  }
  const res = (await worker.fetch(
    new Request(path.startsWith('http') ? path : `http://localhost:8787${path}`, init) as never,
    env,
    ctx as never
  )) as unknown as Response
  const text = await res.text()
  await Promise.allSettled(pending)
  return new Response(text, { status: res.status, statusText: res.statusText, headers: res.headers })
}

// Parses an application/x-ndjson body into its events, in order.
export function parseNdjson(text: string): Array<Record<string, unknown>> {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
}

// Reconstructs the old POST /api/query/batch JSON shape from its NDJSON events, so tests written
// against that shape keep reading `results` / `halted` / `cancelled`. The saved-run fields are only
// present when the stream really saved a run (started.seq is a number), exactly like before.
export function batchBody(text: string): {
  results: Array<Record<string, unknown>>
  halted?: boolean
  cancelled?: boolean
  run_id?: string
  seq?: number
  executed_at?: number
} {
  const events = parseNdjson(text)
  const started = events.find((e) => e.type === 'started')
  const done = events.find((e) => e.type === 'done')
  const results = events.filter((e) => e.type === 'statement_done').map((e) => e.result as Record<string, unknown>)
  const body: {
    results: Array<Record<string, unknown>>
    halted?: boolean
    cancelled?: boolean
    run_id?: string
    seq?: number
    executed_at?: number
  } = { results }
  if (done) {
    body.halted = done.halted as boolean
    body.cancelled = done.cancelled as boolean
  }
  if (typeof started?.seq === 'number') {
    body.run_id = started.run_id as string
    body.seq = started.seq as number
    body.executed_at = started.executed_at as number
  }
  return body
}

// Dispatches a batch request and returns `{ status, body }`: a streamed batch is reconstructed to the
// old JSON shape, a pre-stream JSON error (bad request, missing database, target resolution failure)
// stays the parsed JSON. Tests that only read one of the two can use callWorkerStream + batchBody.
export async function callWorkerBatch(
  env: Env,
  path: string,
  init?: RequestInit
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await callWorkerStream(env, path, init)
  const text = await res.text()
  const type = res.headers.get('content-type') ?? ''
  const body = type.includes('application/x-ndjson')
    ? (batchBody(text) as unknown as Record<string, unknown>)
    : (JSON.parse(text) as Record<string, unknown>)
  return { status: res.status, body }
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
