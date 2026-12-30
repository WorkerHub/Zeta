import { afterEach, describe, expect, it, vi } from 'vitest'
import { getMigrations } from '../../lib/migrations'
import { sealSecret } from '../../lib/secrets'
import type { Permission } from '../../lib/sql-guard'
import type { Env } from '../../types'
import { bearer, callWorker, callWorkerBatch, fakeEnv, postJson } from './fakes'
import { sqliteD1 } from './sqlite-d1'

// SparkSQL targets on the query routes. The executor is replaced by a scripted session, so these
// tests check the wiring: the spark dialect, the payload round trip, the four failure messages with
// their codes, and the probe endpoint's contract (no history row, no run number, no D1 request).

type Run = { sql: string; kind: string }

const spark = vi.hoisted(() => ({
  opened: [] as Array<{ url: string; runs: Run[]; closed: boolean; opts: unknown }>,
  queue: [] as Array<{
    results?: unknown[]
    truncated?: boolean
    error?: { message: string; kind: string; code: string; detail?: Record<string, unknown> }
  }>,
  openError: null as null | { message: string; kind: string; code: string },
}))

vi.mock('../../lib/spark-executor', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/spark-executor')>()
  return {
    ...actual,
    openSparkSession: async (access: { url: string }, opts?: unknown) => {
      if (spark.openError) {
        const pending = spark.openError
        spark.openError = null
        throw new actual.SparkQueryError(pending.message, pending.kind as never, pending.code as never)
      }
      const record = { url: access.url, runs: [] as Run[], closed: false, opts }
      spark.opened.push(record)
      return {
        sparkVersion: '3.5.3',
        async run(sql: string, kind: string) {
          record.runs.push({ sql, kind })
          const next = spark.queue.shift()
          if (next?.error) {
            throw new actual.SparkQueryError(
              next.error.message,
              next.error.kind as never,
              next.error.code as never,
              next.error.detail
            )
          }
          return { results: next?.results ?? [], meta: {}, truncated: next?.truncated ?? false }
        },
        async close() {
          record.closed = true
        },
      }
    },
  }
})

const { SPARK_PUBLISH_TOKEN_MESSAGE, SPARK_STARTING_MESSAGE, SPARK_STOPPED_MESSAGE, VERIFY_HEALTH } = await import(
  '../../lib/spark-executor'
)
const { sparkSessionKey } = await import('../../lib/spark-profile')

// The session a request opens: the caller and the config it carries (lib/spark-profile.ts). The
// default config has a key no profile request can use, which is what makes switching back to it work.
const PROFILE_CONFIG = { 'spark.sql.shuffle.partitions': '1000' }
const DEFAULT_U1 = await sparkSessionKey('u1', null)
const PROFILE_U1 = await sparkSessionKey('u1', PROFILE_CONFIG)
const DEFAULT_A1 = await sparkSessionKey('a1', null)

const HOST = 'spark-3f9a.publish.example.dev'
const PAYLOAD = {
  url: `https://${HOST}`,
  platform_token: 'platform-token-abc123',
}

afterEach(() => {
  spark.opened.length = 0
  spark.queue.length = 0
  spark.openError = null
})

// The app database is a real in-memory SQLite with the production schema, so the registry,
// permission, history and run statements all run for real.
async function sparkEnv(
  storedPermission: Permission = 'read'
): Promise<{ env: Env; app: ReturnType<typeof sqliteD1> }> {
  const app = sqliteD1()
  for (const migration of getMigrations({ TABLE_PREFIX: '' })) app.sqlite.exec(migration.sql)
  const env = fakeEnv({ DB: app.db })
  const sealed = await sealSecret(env, JSON.stringify(PAYLOAD))
  app.sqlite.exec(`
    INSERT INTO users (id, email, name, role, created_at, updated_at)
      VALUES ('u1', 'member@example.com', 'Member', 'member', 0, 0),
             ('a1', 'admin@example.com', 'Admin', 'admin', 0, 0);
    INSERT INTO d1_databases (id, name, binding_name, kind, connection_secret, is_active, created_at)
      VALUES ('sp1', 'spark', 'spark:sp1', 'spark', '${sealed}', 1, 0),
             ('d1', 'local', 'cf:d1', 'sqlite', NULL, 1, 0);
    INSERT INTO user_database_permissions (id, user_id, database_id, permission, granted_at)
      VALUES ('p1', 'u1', 'sp1', '${storedPermission}', 0);
  `)
  return { env, app }
}

const post = (env: Env, path: string, body: unknown, headers: Record<string, string>) =>
  callWorker(env, path, postJson(body, { headers }))
const postBatch = (env: Env, body: unknown, headers: Record<string, string>) =>
  callWorkerBatch(env, '/api/query/batch', postJson(body, { headers }))

const countRows = (app: ReturnType<typeof sqliteD1>, table: string): number => {
  const rows = app.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).all() as Array<{ n: number }>
  return Number(rows[0]!.n)
}

describe('query a SparkSQL target', () => {
  it('decrypts the payload, re-normalises it, runs the read and closes the session', async () => {
    const { env } = await sparkEnv('read')
    spark.queue.push({ results: [{ n: 1 }] })
    const res = await post(env, '/api/query', { databaseId: 'sp1', sql: 'SELECT 1 AS n' }, await bearer(env, 'u1'))
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ results: [{ n: 1 }], truncated: false })
    expect(spark.opened).toHaveLength(1)
    // The stored payload is normalised again before the executor sees it
    expect(spark.opened[0]!.url).toBe(PAYLOAD.url)
    expect(spark.opened[0]!.runs).toEqual([{ sql: 'SELECT 1 AS n', kind: 'read' }])
    expect(spark.opened[0]!.closed).toBe(true)
    // A query gets the short budget, never the connection check's — and carries the caller's session
    expect(spark.opened[0]!.opts).toStrictEqual({ session: DEFAULT_U1 })
  })

  it('resolves a profileId to the runtime config the session opens with', async () => {
    const { env, app } = await sparkEnv('read')
    app.sqlite.exec(`
      INSERT INTO spark_config_profiles (id, user_id, database_id, name, entries, created_at, updated_at)
      VALUES ('p1', 'u1', 'sp1', 'mine', '[{"key":"spark.sql.shuffle.partitions","value":"1000"}]', 0, 0)
    `)
    spark.queue.push({ results: [{ n: 1 }] })
    const res = await post(
      env,
      '/api/query',
      { databaseId: 'sp1', sql: 'SELECT 1', profileId: 'p1' },
      await bearer(env, 'u1')
    )
    expect(res.status).toBe(200)
    expect(spark.opened[0]!.opts).toStrictEqual({
      session: PROFILE_U1,
      config: PROFILE_CONFIG,
    })
  })

  it('treats an unknown or foreign profileId as the default session', async () => {
    const { env, app } = await sparkEnv('read')
    app.sqlite.exec(`
      INSERT INTO spark_config_profiles (id, user_id, database_id, name, entries, created_at, updated_at)
      VALUES ('p1', 'a1', 'sp1', 'other', '[{"key":"spark.sql.shuffle.partitions","value":"999"}]', 0, 0)
    `)
    spark.queue.push({ results: [{ n: 1 }] })
    const res = await post(
      env,
      '/api/query',
      { databaseId: 'sp1', sql: 'SELECT 1', profileId: 'p1' },
      await bearer(env, 'u1')
    )
    expect(res.status).toBe(200)
    expect(spark.opened[0]!.opts).toStrictEqual({ session: DEFAULT_U1 })
  })

  it('keeps a profile on its own session and returns to the default one after switching back', async () => {
    const { env, app } = await sparkEnv('read')
    app.sqlite.exec(`
      INSERT INTO spark_config_profiles (id, user_id, database_id, name, entries, created_at, updated_at)
      VALUES ('p1', 'u1', 'sp1', 'mine', '[{"key":"spark.sql.shuffle.partitions","value":"1000"}]', 0, 0)
    `)
    const headers = await bearer(env, 'u1')
    for (const body of [
      { databaseId: 'sp1', sql: 'SELECT 1' },
      { databaseId: 'sp1', sql: 'SELECT 1', profileId: 'p1' },
      { databaseId: 'sp1', sql: 'SELECT 1' },
      { databaseId: 'sp1', sql: 'SELECT 1', profileId: 'p1' },
    ]) {
      spark.queue.push({ results: [{ n: 1 }] })
      expect((await post(env, '/api/query', body, headers)).status).toBe(200)
    }
    const sessions = spark.opened.map((opened) => (opened.opts as { session?: string }).session)
    // Default, profile, default, profile: two stable keys, and the default one is never the profile's
    expect(sessions).toEqual([DEFAULT_U1, PROFILE_U1, DEFAULT_U1, PROFILE_U1])
  })

  it('surfaces a rejected profile key with its code and key to everyone', async () => {
    const { env } = await sparkEnv()
    spark.queue.push({
      error: { message: 'x', kind: 'profile', code: 'invalid_key', detail: { key: 'spark.sql.nope' } },
    })
    const res = await post(env, '/api/query', { databaseId: 'sp1', sql: 'SELECT 1' }, await bearer(env, 'u1'))
    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({ code: 'invalid_key', key: 'spark.sql.nope' })
  })

  it('surfaces a rebuilt environment as 409 with the new epoch', async () => {
    const { env } = await sparkEnv()
    spark.queue.push({ error: { message: 'x', kind: 'context', code: 'context_rebuilt', detail: { epoch: 7 } } })
    const res = await post(env, '/api/query', { databaseId: 'sp1', sql: 'SELECT 1' }, await bearer(env, 'u1'))
    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({ code: 'context_rebuilt', epoch: 7 })
  })

  it('refuses the spark-forbidden statements before opening a session', async () => {
    const { env } = await sparkEnv()
    for (const sql of [
      'SET spark.sql.shuffle.partitions=2',
      'CACHE TABLE t',
      'ADD JAR /tmp/x.jar',
      "CREATE FUNCTION f AS 'com.evil.Payload'",
      "SELECT TRANSFORM(a) USING 'bash -c id' FROM t",
      'SELECT * FROM parquet.`/data/x`',
    ]) {
      const res = await post(env, '/api/query', { databaseId: 'sp1', sql }, await bearer(env, 'a1', 'admin'))
      expect(res.status, sql).toBe(403)
    }
    expect(spark.opened).toHaveLength(0)
  })

  it('lets USE through as a session statement, and refuses a session database it cannot use', async () => {
    const { env } = await sparkEnv('read')
    spark.queue.push({ results: [] })
    const res = await post(env, '/api/query', { databaseId: 'sp1', sql: 'USE other' }, await bearer(env, 'u1'))
    expect(res.status).toBe(200)
    expect(spark.opened[0]!.runs).toEqual([{ sql: 'USE other', kind: 'read' }])

    // `sessionDatabase` is MySQL-only: a Spark target refuses it instead of ignoring it.
    const pinned = await post(
      env,
      '/api/query',
      { databaseId: 'sp1', sql: 'SELECT 1', sessionDatabase: 'other' },
      await bearer(env, 'u1')
    )
    expect(pinned.status).toBe(400)
    expect(((await pinned.json()) as { error: string }).error).toContain('only supported for MySQL')
    expect(spark.opened).toHaveLength(1)
  })

  it('shows a stopped machine to members, with the sentence and the code', async () => {
    const { env } = await sparkEnv()
    spark.openError = { message: SPARK_STOPPED_MESSAGE, kind: 'stopped', code: 'spark_stopped' }
    const res = await post(env, '/api/query', { databaseId: 'sp1', sql: 'SELECT 1' }, await bearer(env, 'u1'))
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ error: SPARK_STOPPED_MESSAGE, code: 'spark_stopped' })
  })

  it('shows a booting machine to members as "try again shortly", with its own code', async () => {
    const { env } = await sparkEnv()
    spark.openError = { message: SPARK_STARTING_MESSAGE, kind: 'starting', code: 'spark_not_ready' }
    const res = await post(env, '/api/query', { databaseId: 'sp1', sql: 'SELECT 1' }, await bearer(env, 'u1'))
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ error: SPARK_STARTING_MESSAGE, code: 'spark_not_ready' })
  })

  it('keeps a rejected token to admins, and sends no code to a member', async () => {
    const { env } = await sparkEnv()
    spark.queue.push({ error: { message: SPARK_PUBLISH_TOKEN_MESSAGE, kind: 'auth', code: 'spark_publish_token' } })

    const member = await post(env, '/api/query', { databaseId: 'sp1', sql: 'SELECT 1' }, await bearer(env, 'u1'))
    expect(member.status).toBe(500)
    expect(await member.json()).toEqual({ error: 'Database configuration error. Contact the admin.' })

    spark.queue.push({ error: { message: SPARK_PUBLISH_TOKEN_MESSAGE, kind: 'auth', code: 'spark_publish_token' } })
    const admin = await post(
      env,
      '/api/query',
      { databaseId: 'sp1', sql: 'SELECT 1' },
      await bearer(env, 'a1', 'admin')
    )
    expect(admin.status).toBe(500)
    expect(await admin.json()).toEqual({ error: SPARK_PUBLISH_TOKEN_MESSAGE, code: 'spark_publish_token' })
  })

  it('shows a rejected statement to everyone as a 400 with the sql code', async () => {
    const { env } = await sparkEnv()
    spark.queue.push({
      error: {
        message: '[TABLE_OR_VIEW_NOT_FOUND] The table or view `zeta.nope` cannot be found.',
        kind: 'sql',
        code: 'spark_sql',
      },
    })
    const res = await post(env, '/api/query', { databaseId: 'sp1', sql: 'SELECT * FROM nope' }, await bearer(env, 'u1'))
    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({ code: 'spark_sql' })
  })

  it('leaves a batch statement error as plain text, with no code', async () => {
    const { env } = await sparkEnv()
    spark.queue.push({ results: [{ n: 1 }] }, { error: { message: 'boom', kind: 'sql', code: 'spark_sql' } })
    const { status, body } = await postBatch(
      env,
      { databaseId: 'sp1', statements: ['SELECT 1', 'SELECT * FROM nope'] },
      await bearer(env, 'a1', 'admin')
    )
    expect(status).toBe(200)
    const results = body.results as Array<{ error?: string; code?: string }>
    expect(results[0]!.error).toBeUndefined()
    expect(results[1]!.error).toBe('boom')
    expect(results[1]!.code).toBeUndefined()
    expect(spark.opened).toHaveLength(1)
    // One session for the whole batch, opened for the caller (here the admin)
    expect(spark.opened[0]!.opts).toStrictEqual({ session: DEFAULT_A1 })
    expect(spark.opened[0]!.runs).toHaveLength(2)
  })

  it('carries a rejected profile key on a batch entry with its code and key', async () => {
    const { env } = await sparkEnv()
    spark.queue.push({
      error: { message: 'x', kind: 'profile', code: 'invalid_key', detail: { key: 'spark.sql.nope' } },
    })
    const { status, body } = await postBatch(
      env,
      { databaseId: 'sp1', statements: ['SELECT 1'] },
      await bearer(env, 'u1')
    )
    expect(status).toBe(200)
    expect((body.results as Array<Record<string, unknown>>)[0]).toMatchObject({
      error: 'x',
      code: 'invalid_key',
      key: 'spark.sql.nope',
    })
  })

  it('carries a draining state on a batch entry with its in-flight count', async () => {
    const { env } = await sparkEnv()
    spark.queue.push({
      error: { message: 'x', kind: 'context', code: 'context_draining', detail: { inflight: 3 } },
    })
    const { status, body } = await postBatch(
      env,
      { databaseId: 'sp1', statements: ['SELECT 1'] },
      await bearer(env, 'u1')
    )
    expect(status).toBe(200)
    expect((body.results as Array<Record<string, unknown>>)[0]).toMatchObject({
      error: 'x',
      code: 'context_draining',
      inflight: 3,
    })
  })

  it('refuses a spark row whose stored payload is missing', async () => {
    const { env } = await sparkEnv()
    await env.DB.prepare(`UPDATE d1_databases SET connection_secret = NULL WHERE id = 'sp1'`).run()
    const res = await post(env, '/api/query', { databaseId: 'sp1', sql: 'SELECT 1' }, await bearer(env, 'a1', 'admin'))
    expect(res.status).toBe(500)
    expect(((await res.json()) as { error: string }).error).toContain('no stored connection')
    expect(spark.opened).toHaveLength(0)
  })
})

describe('POST /api/query/probe', () => {
  it('reports a reachable spark target with the connection-check budget', async () => {
    const { env } = await sparkEnv()
    spark.queue.push({ results: [{ '1': 1 }] })
    const res = await post(env, '/api/query/probe', { databaseId: 'sp1' }, await bearer(env, 'u1'))
    expect(res.status).toBe(200)
    const body = (await res.json()) as { ok: boolean; kind: string; latency_ms: number }
    expect(body).toMatchObject({ ok: true, kind: 'spark' })
    expect(typeof body.latency_ms).toBe('number')
    // The probe opens with the patient budget: 20 s health, 120 s hard cap — plus the caller's session
    expect(spark.opened[0]!.opts).toStrictEqual({ health: VERIFY_HEALTH, hardCapMs: 120_000, session: DEFAULT_U1 })
    expect(spark.opened[0]!.runs).toEqual([{ sql: 'select 1', kind: 'read' }])
    expect(spark.opened[0]!.closed).toBe(true)
  })

  it('runs the probe under the selected profile', async () => {
    const { env, app } = await sparkEnv()
    app.sqlite.exec(`
      INSERT INTO spark_config_profiles (id, user_id, database_id, name, entries, created_at, updated_at)
      VALUES ('p1', 'u1', 'sp1', 'mine', '[{"key":"spark.sql.shuffle.partitions","value":"1000"}]', 0, 0)
    `)
    spark.queue.push({ results: [{ '1': 1 }] })
    const res = await post(env, '/api/query/probe', { databaseId: 'sp1', profileId: 'p1' }, await bearer(env, 'u1'))
    expect(res.status).toBe(200)
    expect(spark.opened[0]!.opts).toStrictEqual({
      health: VERIFY_HEALTH,
      hardCapMs: 120_000,
      session: PROFILE_U1,
      config: PROFILE_CONFIG,
    })
  })

  it('ignores a profileId on a non-Spark target', async () => {
    const { env } = await sparkEnv()
    const res = await post(
      env,
      '/api/query/probe',
      { databaseId: 'd1', profileId: 'p1' },
      await bearer(env, 'a1', 'admin')
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, kind: 'sqlite', latency_ms: 0 })
    expect(spark.opened).toHaveLength(0)
  })

  it('answers a D1 target without probing anything', async () => {
    const { env, app } = await sparkEnv()
    const res = await post(env, '/api/query/probe', { databaseId: 'd1' }, await bearer(env, 'a1', 'admin'))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, kind: 'sqlite', latency_ms: 0 })
    expect(spark.opened).toHaveLength(0)
    expect(countRows(app, 'query_history')).toBe(0)
  })

  it('reports a stopped machine with its code, and writes nothing', async () => {
    const { env, app } = await sparkEnv()
    spark.openError = { message: SPARK_STOPPED_MESSAGE, kind: 'stopped', code: 'spark_stopped' }
    const res = await post(env, '/api/query/probe', { databaseId: 'sp1' }, await bearer(env, 'u1'))
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ error: SPARK_STOPPED_MESSAGE, code: 'spark_stopped' })
    expect(countRows(app, 'query_history')).toBe(0)
    expect(countRows(app, 'notebook_runs')).toBe(0)
  })

  it('records neither history nor a run for a successful probe', async () => {
    const { env, app } = await sparkEnv()
    spark.queue.push({ results: [{ '1': 1 }] })
    const res = await post(env, '/api/query/probe', { databaseId: 'sp1' }, await bearer(env, 'u1'))
    expect(res.status).toBe(200)
    expect(countRows(app, 'query_history')).toBe(0)
    expect(countRows(app, 'notebook_runs')).toBe(0)
  })

  it('refuses a member without a permission row, and an unknown target', async () => {
    const { env } = await sparkEnv()
    await env.DB.prepare(`DELETE FROM user_database_permissions WHERE database_id = 'sp1'`).run()
    const denied = await post(env, '/api/query/probe', { databaseId: 'sp1' }, await bearer(env, 'u1'))
    expect(denied.status).toBe(403)

    const missing = await post(env, '/api/query/probe', { databaseId: 'nope' }, await bearer(env, 'a1', 'admin'))
    expect(missing.status).toBe(404)
    expect(spark.opened).toHaveLength(0)
  })

  it('requires a databaseId', async () => {
    const { env } = await sparkEnv()
    const res = await post(env, '/api/query/probe', {}, await bearer(env, 'a1', 'admin'))
    expect(res.status).toBe(400)
  })
})

describe('SparkSQL LOCATION allowlist on query routes', () => {
  const externalTableSql = `CREATE TABLE ods_game_dev.user_friend (   user_id STRING,   friend_id STRING) USING parquet
LOCATION '/data/spark/external/ods_game_dev/user_friend'
;`

  it('allows a write user to run CREATE TABLE with a LOCATION under /data/spark/external', async () => {
    const { env } = await sparkEnv('write')
    spark.queue.push({ results: [] })
    const res = await post(env, '/api/query', { databaseId: 'sp1', sql: externalTableSql }, await bearer(env, 'u1'))
    expect(res.status).toBe(200)
    expect(spark.opened).toHaveLength(1)
    expect(spark.opened[0]!.runs[0]!.kind).toBe('write')
  })

  it('rejects a read user running CREATE TABLE with an allowlisted LOCATION', async () => {
    const { env } = await sparkEnv('read')
    const res = await post(env, '/api/query', { databaseId: 'sp1', sql: externalTableSql }, await bearer(env, 'u1'))
    expect(res.status).toBe(403)
    expect(spark.opened).toHaveLength(0)
  })

  it('forbids LOCATION outside the allowlist or with path traversal even for admins', async () => {
    const { env } = await sparkEnv('write')
    for (const badSql of [
      "CREATE TABLE t (id INT) USING parquet LOCATION '/etc/passwd'",
      "CREATE TABLE t (id INT) USING parquet LOCATION '/data/spark/external/../secret'",
    ]) {
      const res = await post(env, '/api/query', { databaseId: 'sp1', sql: badSql }, await bearer(env, 'a1', 'admin'))
      expect(res.status).toBe(403)
    }
    expect(spark.opened).toHaveLength(0)
  })

  it('respects SPARK_ALLOWED_LOCATION_PREFIXES on both single and batch routes', async () => {
    const { env } = await sparkEnv('write')
    env.SPARK_ALLOWED_LOCATION_PREFIXES = '/data/spark/external,s3a://analytics-lake/ext'
    const s3Sql = "CREATE TABLE ods.t (id INT) USING parquet LOCATION 's3a://analytics-lake/ext/ods/t'"

    spark.queue.push({ results: [] })
    const single = await post(env, '/api/query', { databaseId: 'sp1', sql: s3Sql }, await bearer(env, 'u1'))
    expect(single.status).toBe(200)

    spark.queue.push({ results: [] })
    const batch = await postBatch(env, { databaseId: 'sp1', statements: [s3Sql] }, await bearer(env, 'u1'))
    expect(batch.status).toBe(200)
    const batchResults = batch.body.results as Array<{ error?: string }>
    expect(batchResults).toHaveLength(1)
    expect(batchResults[0]!.error).toBeUndefined()

    // Setting SPARK_ALLOWED_LOCATION_PREFIXES="false" forbids all LOCATION clauses
    env.SPARK_ALLOWED_LOCATION_PREFIXES = 'false'
    const blocked = await post(
      env,
      '/api/query',
      { databaseId: 'sp1', sql: externalTableSql },
      await bearer(env, 'a1', 'admin')
    )
    expect(blocked.status).toBe(403)
  })
})
