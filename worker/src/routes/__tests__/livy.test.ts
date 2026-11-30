import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { getMigrations } from '../../lib/migrations'
import { MAX_LOG_BYTES, MAX_LOG_LINES, pruneArchivedLogs, truncateLogTail } from '../../lib/log-archive'
import { sealSecret } from '../../lib/secrets'
import type { Env } from '../../types'
import {
  DEFAULT_LIVY_JARS_DIR,
  extractAppIdFromDriverLog,
  livyJarsDir,
  normalizeMemory,
  resolveSparkFile,
} from '../livy'
import { bearer, callWorker, fakeEnv, postJson } from './fakes'
import { sqliteD1 } from './sqlite-d1'

const LIVY_URL = 'https://livy-internal.example.org:8998'
const LIVY_TOKEN = 'livy-secret-platform-token-xyz'
const SPARK_URL = 'https://spark.example.org'
const PLATFORM_TOKEN = 'spark-platform-tok'
const APP_TOKEN = 'spark-app-tok'

interface CapturedFetchCall {
  url: string
  method: string
  headers: Record<string, string>
  body?: unknown
}

const capturedCalls: CapturedFetchCall[] = []
let mockFetchHandler: (url: string, init?: RequestInit) => Promise<Response> | Response = () =>
  new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } })

const originalFetch = globalThis.fetch

beforeEach(() => {
  capturedCalls.length = 0
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const headersObj: Record<string, string> = {}
    if (init?.headers) {
      const h = new Headers(init.headers)
      h.forEach((v, k) => {
        headersObj[k.toLowerCase()] = v
      })
    }
    let bodyParsed: unknown
    if (typeof init?.body === 'string') {
      try {
        bodyParsed = JSON.parse(init.body)
      } catch {
        bodyParsed = init.body
      }
    }
    capturedCalls.push({
      url: urlStr,
      method: init?.method ?? 'GET',
      headers: headersObj,
      body: bodyParsed,
    })
    return mockFetchHandler(urlStr, init)
  }) as typeof fetch
})

afterEach(() => {
  globalThis.fetch = originalFetch
})

async function createTestEnv(): Promise<{ env: Env; sparkDbId: string; noLivyDbId: string; sqliteDbId: string }> {
  const app = sqliteD1()
  for (const migration of getMigrations({ TABLE_PREFIX: '' })) app.sqlite.exec(migration.sql)

  app.sqlite.exec(`
    INSERT INTO users (id, email, name, role, created_at, updated_at)
    VALUES ('a1', 'admin@example.com', 'Admin', 'admin', 0, 0),
           ('u1', 'member@example.com', 'Member', 'member', 0, 0),
           ('u2', 'other@example.com', 'Other', 'member', 0, 0),
           ('u3', 'reader@example.com', 'Reader', 'member', 0, 0);
  `)

  const e = fakeEnv({ DB: app.db })

  const sparkWithLivy = await sealSecret(
    e,
    JSON.stringify({
      url: SPARK_URL,
      platform_token: PLATFORM_TOKEN,
      app_token: APP_TOKEN,
      livy_url: LIVY_URL,
      livy_platform_token: LIVY_TOKEN,
    })
  )
  const sparkWithoutLivy = await sealSecret(
    e,
    JSON.stringify({
      url: SPARK_URL,
      platform_token: PLATFORM_TOKEN,
      app_token: APP_TOKEN,
    })
  )

  app.sqlite.exec(`
    INSERT INTO d1_databases (id, name, binding_name, cf_database_id, kind, connection_secret, is_active, created_at)
    VALUES ('db-spark-livy', 'Spark With Livy', 'spark:db-spark-livy', NULL, 'spark', '${sparkWithLivy}', 1, 0),
           ('db-spark-no-livy', 'Spark No Livy', 'spark:db-spark-no-livy', NULL, 'spark', '${sparkWithoutLivy}', 1, 0),
           ('db-sqlite', 'SQLite DB', 'cf:sqlite-1', '11111111-1111-4111-8111-111111111111', 'sqlite', NULL, 1, 0);

    INSERT INTO user_database_permissions (id, user_id, database_id, permission, granted_at)
    VALUES ('p1', 'u1', 'db-spark-livy', 'write', 0),
           ('p2', 'u1', 'db-spark-no-livy', 'write', 0),
           ('p3', 'u1', 'db-sqlite', 'read', 0),
           ('p4', 'u3', 'db-spark-livy', 'read', 0);
  `)

  return { env: e, sparkDbId: 'db-spark-livy', noLivyDbId: 'db-spark-no-livy', sqliteDbId: 'db-sqlite' }
}

describe('Livy route guards & auth', () => {
  it('rejects unauthenticated requests with 401', async () => {
    const { env, sparkDbId } = await createTestEnv()
    const res = await callWorker(env, `/api/databases/${sparkDbId}/livy/batches`, { method: 'POST' })
    expect(res.status).toBe(401)
  })

  it('rejects users without database permissions with 403', async () => {
    const { env, sparkDbId } = await createTestEnv()
    const res = await callWorker(env, `/api/databases/${sparkDbId}/livy/batches`, {
      method: 'POST',
      headers: await bearer(env, 'u2', 'member'), // u2 has no permission
    })
    expect(res.status).toBe(403)
  })

  it('rejects non-existent database with 404', async () => {
    const { env } = await createTestEnv()
    const res = await callWorker(env, '/api/databases/non-existent/livy/batches', {
      method: 'POST',
      headers: await bearer(env, 'a1', 'admin'),
    })
    expect(res.status).toBe(404)
  })

  it('rejects non-Spark database with 400', async () => {
    const { env, sqliteDbId } = await createTestEnv()
    const res = await callWorker(env, `/api/databases/${sqliteDbId}/livy/batches`, {
      method: 'POST',
      headers: await bearer(env, 'u1', 'member'),
    })
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: string }).error).toContain('only available for Spark databases')
  })

  it('rejects Spark database without Livy configured with 400', async () => {
    const { env, noLivyDbId } = await createTestEnv()
    const res = await callWorker(env, `/api/databases/${noLivyDbId}/livy/batches`, {
      method: 'POST',
      headers: await bearer(env, 'u1', 'member'),
    })
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: string }).error).toContain('not configured')
  })

  it('rejects read-only users with 403 on POST /batches (write-class)', async () => {
    const { env, sparkDbId } = await createTestEnv()
    const readerHeaders = await bearer(env, 'u3', 'member')
    const res = await callWorker(
      env,
      `/api/databases/${sparkDbId}/livy/batches`,
      postJson({ file: 'hdfs:///app.jar' }, { headers: readerHeaders })
    )
    expect(res.status).toBe(403)
    expect(((await res.json()) as { error: string }).error).toBe('Access denied')
  })

  it('allows read-only users on GET /batches (read-class)', async () => {
    const { env, sparkDbId } = await createTestEnv()
    const readerHeaders = await bearer(env, 'u3', 'member')
    const res = await callWorker(env, `/api/databases/${sparkDbId}/livy/batches`, {
      headers: readerHeaders,
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ results: [] })
  })

  it('allows admin on POST /batches without explicit user_database_permissions', async () => {
    const { env, sparkDbId } = await createTestEnv()
    const adminHeaders = await bearer(env, 'a1', 'admin')
    mockFetchHandler = (url) => {
      if (url === `${LIVY_URL}/batches`) {
        return new Response(JSON.stringify({ id: 99, state: 'starting' }), {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response('{}', { status: 404, headers: { 'Content-Type': 'application/json' } })
    }

    const res = await callWorker(
      env,
      `/api/databases/${sparkDbId}/livy/batches`,
      postJson({ file: 'hdfs:///app.jar' }, { headers: adminHeaders })
    )
    expect(res.status).toBe(201)
  })
})

describe('Livy Batches API', () => {
  it('POST /batches validates file, injects fixed conf, and records to livy_batches table', async () => {
    const { env, sparkDbId } = await createTestEnv()
    mockFetchHandler = (url) => {
      if (url === `${LIVY_URL}/batches`) {
        return new Response(JSON.stringify({ id: 42, state: 'starting', appId: 'app-batch-42', log: [] }), {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response('{}', { status: 404, headers: { 'Content-Type': 'application/json' } })
    }

    // Missing file
    const badRes = await callWorker(
      env,
      `/api/databases/${sparkDbId}/livy/batches`,
      postJson({ className: 'Main' }, { headers: await bearer(env, 'u1', 'member') })
    )
    expect(badRes.status).toBe(400)

    // Valid batch submit
    const res = await callWorker(
      env,
      `/api/databases/${sparkDbId}/livy/batches`,
      postJson(
        { file: 'hdfs:///apps/analytics.jar', className: 'org.example.Analytics', args: ['--date', '2026-11-28'] },
        { headers: await bearer(env, 'u1', 'member') }
      )
    )
    expect(res.status).toBe(201)
    const json = (await res.json()) as Record<string, unknown>
    expect(json).toMatchObject({
      batch_id: 42,
      file: 'hdfs:///apps/analytics.jar',
      class_name: 'org.example.Analytics',
      state: 'starting',
      appId: null,
    })
    expect(typeof json.id).toBe('string')
    expect(typeof json.created_at).toBe('number')

    // Verify Livy request payload had fixed hive metastore verification conf
    const call = capturedCalls[capturedCalls.length - 1]!
    expect(call.body).toEqual({
      file: 'hdfs:///apps/analytics.jar',
      className: 'org.example.Analytics',
      args: ['--date', '2026-11-28'],
      conf: {
        'spark.hadoop.hive.metastore.schema.verification': 'false',
        'spark.cores.max': '2',
      },
      driverMemory: '1024m',
      executorMemory: '1024m',
    })

    // Verify database row was inserted into livy_batches
    const rows = await env.DB.prepare('SELECT * FROM livy_batches WHERE batch_id = 42').all<Record<string, unknown>>()
    expect(rows.results).toHaveLength(1)
    expect(rows.results[0]).toMatchObject({
      batch_id: 42,
      database_id: sparkDbId,
      user_id: 'u1',
      file: 'hdfs:///apps/analytics.jar',
      class_name: 'org.example.Analytics',
      status: 'starting',
    })
  })

  it('POST /batches resolves a bare filename under the whitelist jars directory before submit', async () => {
    const { env, sparkDbId } = await createTestEnv()
    mockFetchHandler = (url) => {
      if (url === `${LIVY_URL}/batches`) {
        return new Response(JSON.stringify({ id: 43, state: 'starting' }), {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response('{}', { status: 404, headers: { 'Content-Type': 'application/json' } })
    }

    const res = await callWorker(
      env,
      `/api/databases/${sparkDbId}/livy/batches`,
      postJson({ file: 'spark-examples_2.12-3.5.3.jar' }, { headers: await bearer(env, 'u1', 'member') })
    )
    expect(res.status).toBe(201)
    expect(await res.json()).toMatchObject({
      batch_id: 43,
      file: `${DEFAULT_LIVY_JARS_DIR}/spark-examples_2.12-3.5.3.jar`,
    })

    expect(capturedCalls[capturedCalls.length - 1]!.body).toMatchObject({
      file: `${DEFAULT_LIVY_JARS_DIR}/spark-examples_2.12-3.5.3.jar`,
    })
    expect(await env.DB.prepare('SELECT file FROM livy_batches WHERE batch_id = 43').first<{ file: string }>()).toEqual(
      { file: `${DEFAULT_LIVY_JARS_DIR}/spark-examples_2.12-3.5.3.jar` }
    )
  })

  it('POST /batches rejects a bare filename that tries to escape the whitelist directory', async () => {
    const { env, sparkDbId } = await createTestEnv()
    const headers = await bearer(env, 'u1', 'member')

    for (const badFile of ['../secret.jar', 'a/../../etc/passwd', '..']) {
      const res = await callWorker(
        env,
        `/api/databases/${sparkDbId}/livy/batches`,
        postJson({ file: badFile }, { headers })
      )
      expect(res.status).toBe(400)
      expect(((await res.json()) as { error: string }).error).toContain('path traversal')
    }

    expect(capturedCalls).toHaveLength(0)
  })

  it('POST /batches coerces a string args value into a single-element array', async () => {
    const { env, sparkDbId } = await createTestEnv()
    mockFetchHandler = (url) => {
      if (url === `${LIVY_URL}/batches`) {
        return new Response(JSON.stringify({ id: 7, state: 'starting' }), {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response('{}', { status: 404, headers: { 'Content-Type': 'application/json' } })
    }

    const res = await callWorker(
      env,
      `/api/databases/${sparkDbId}/livy/batches`,
      postJson(
        { file: 'hdfs:///app.jar', className: 'Main', args: '--date=2026-11-28' },
        { headers: await bearer(env, 'u1', 'member') }
      )
    )
    expect(res.status).toBe(201)
    expect(capturedCalls[capturedCalls.length - 1]!.body).toMatchObject({
      file: 'hdfs:///app.jar',
      className: 'Main',
      args: ['--date=2026-11-28'],
    })
  })

  it('POST /batches does not write the registry when upstream rejects the submission', async () => {
    const { env, sparkDbId } = await createTestEnv()
    mockFetchHandler = () =>
      new Response(JSON.stringify({ error: 'bad jar' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      })

    const res = await callWorker(
      env,
      `/api/databases/${sparkDbId}/livy/batches`,
      postJson({ file: 'hdfs:///bad.jar' }, { headers: await bearer(env, 'u1', 'member') })
    )
    expect(res.status).toBe(400)

    const rows = await env.DB.prepare('SELECT * FROM livy_batches').all<Record<string, unknown>>()
    expect(rows.results).toHaveLength(0)
  })

  it('GET /batches lists jobs from table with live status queried from Livy', async () => {
    const { env, sparkDbId } = await createTestEnv()
    // Seed 2 batches for u1
    await env.DB.prepare(`
      INSERT INTO livy_batches (id, database_id, batch_id, user_id, file, class_name, created_at, status)
      VALUES ('b1', ?1, 101, 'u1', 'hdfs:///app1.jar', 'App1', 100, 'running'),
             ('b2', ?1, 102, 'u1', 'hdfs:///app2.jar', NULL, 200, 'success')
    `)
      .bind(sparkDbId)
      .run()

    mockFetchHandler = (url) => {
      if (url === `${LIVY_URL}/batches/102`) {
        return new Response(JSON.stringify({ id: 102, state: 'success', appId: 'app-102' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (url === `${LIVY_URL}/batches/101`) {
        // 101 was pruned by Livy
        return new Response('Batch 101 not found', { status: 404, headers: { 'Content-Type': 'text/plain' } })
      }
      return new Response('{}', { status: 404, headers: { 'Content-Type': 'application/json' } })
    }

    const res = await callWorker(env, `/api/databases/${sparkDbId}/livy/batches`, {
      headers: await bearer(env, 'u1', 'member'),
    })
    expect(res.status).toBe(200)
    const json = (await res.json()) as { results: Array<Record<string, unknown>> }
    expect(json.results).toHaveLength(2)

    // Newer job first (ORDER BY created_at DESC)
    expect(json.results[0]).toMatchObject({
      batch_id: 102,
      file: 'hdfs:///app2.jar',
      state: 'success',
      appId: null,
    })

    // Expired job gracefully degrades to 'unknown'
    expect(json.results[1]).toMatchObject({
      batch_id: 101,
      file: 'hdfs:///app1.jar',
      state: 'unknown',
      appId: null,
    })

    // The registry status was kept fresh so the single-flight gate can trust it.
    expect(
      await env.DB.prepare('SELECT status FROM livy_batches WHERE batch_id = 101').first<{ status: string }>()
    ).toEqual({
      status: 'unknown',
    })
    expect(
      await env.DB.prepare('SELECT status FROM livy_batches WHERE batch_id = 102').first<{ status: string }>()
    ).toEqual({
      status: 'success',
    })
  })

  it('GET /batches returns an empty list when no jobs have been submitted', async () => {
    const { env, sparkDbId } = await createTestEnv()
    const res = await callWorker(env, `/api/databases/${sparkDbId}/livy/batches`, {
      headers: await bearer(env, 'u1', 'member'),
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ results: [] })
    expect(capturedCalls).toHaveLength(0)
  })

  it('parses the application id from the driver log on GET /batches/:batchId/log and surfaces it from the registry', async () => {
    const { env, sparkDbId } = await createTestEnv()
    await env.DB.prepare(`
      INSERT INTO livy_batches (id, database_id, batch_id, user_id, file, class_name, created_at, status)
      VALUES ('b77', ?1, 77, 'u1', 'hdfs:///app77.jar', 'App77', 100, 'running')
    `)
      .bind(sparkDbId)
      .run()

    mockFetchHandler = (url) => {
      if (url === `${LIVY_URL}/batches/77/log`) {
        return new Response(
          JSON.stringify({
            id: 77,
            from: 0,
            size: 3,
            total: 3,
            log: [
              '17/11/29 10:00:00 INFO Utils: Starting Spark',
              '17/11/29 10:00:01 INFO StandaloneSchedulerBackend: Connected to Spark cluster with app ID app-20261129100001-0001',
              '17/11/29 10:00:02 INFO StandaloneSchedulerBackend: Application registered',
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      return new Response('{}', { status: 404, headers: { 'Content-Type': 'application/json' } })
    }

    const logRes = await callWorker(env, `/api/databases/${sparkDbId}/livy/batches/77/log`, {
      headers: await bearer(env, 'u1', 'member'),
    })
    expect(logRes.status).toBe(200)
    expect(await logRes.json()).toMatchObject({ id: 77 })

    expect(
      await env.DB.prepare('SELECT app_id FROM livy_batches WHERE id = ?1')
        .bind('b77')
        .first<{ app_id: string | null }>()
    ).toEqual({ app_id: 'app-20261129100001-0001' })

    // The list reads the registry value, never the Livy batch detail's own (untrustworthy) appId.
    mockFetchHandler = (url) => {
      if (url === `${LIVY_URL}/batches/77`) {
        return new Response(JSON.stringify({ id: 77, state: 'running', appId: 'app-from-livy' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response('{}', { status: 404, headers: { 'Content-Type': 'application/json' } })
    }
    const listRes = await callWorker(env, `/api/databases/${sparkDbId}/livy/batches`, {
      headers: await bearer(env, 'u1', 'member'),
    })
    expect(listRes.status).toBe(200)
    const listJson = (await listRes.json()) as { results: Array<Record<string, unknown>> }
    expect(listJson.results[0]).toMatchObject({ batch_id: 77, appId: 'app-20261129100001-0001' })
  })

  it('does not set app_id when the driver log lacks the fixed app ID line', async () => {
    const { env, sparkDbId } = await createTestEnv()
    await env.DB.prepare(`
      INSERT INTO livy_batches (id, database_id, batch_id, user_id, file, class_name, created_at, status)
      VALUES ('b78', ?1, 78, 'u1', 'hdfs:///app78.jar', 'App78', 100, 'running')
    `)
      .bind(sparkDbId)
      .run()

    mockFetchHandler = (url) => {
      if (url === `${LIVY_URL}/batches/78/log`) {
        return new Response(
          JSON.stringify({ id: 78, from: 0, size: 1, total: 1, log: ['17/11/29 10:00:00 INFO Utils: no app id'] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      return new Response('{}', { status: 404, headers: { 'Content-Type': 'application/json' } })
    }

    const logRes = await callWorker(env, `/api/databases/${sparkDbId}/livy/batches/78/log`, {
      headers: await bearer(env, 'u1', 'member'),
    })
    expect(logRes.status).toBe(200)
    expect(
      await env.DB.prepare('SELECT app_id FROM livy_batches WHERE id = ?1')
        .bind('b78')
        .first<{ app_id: string | null }>()
    ).toEqual({ app_id: null })
  })

  it('GET /batches/:batchId and GET /batches/:batchId/log forward to Livy', async () => {
    const { env, sparkDbId } = await createTestEnv()
    // Seed batch 42 for u1
    await env.DB.prepare(`
      INSERT INTO livy_batches (id, database_id, batch_id, user_id, file, class_name, created_at)
      VALUES ('b42', ?1, 42, 'u1', 'hdfs:///app42.jar', NULL, 100)
    `)
      .bind(sparkDbId)
      .run()

    mockFetchHandler = (url) => {
      if (url === `${LIVY_URL}/batches/42`) {
        return new Response(JSON.stringify({ id: 42, state: 'running', appId: 'app-42', log: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (url === `${LIVY_URL}/batches/42/log?from=10&size=50`) {
        return new Response(JSON.stringify({ id: 42, from: 10, size: 2, total: 100, log: ['line 10', 'line 11'] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response('{}', { status: 404, headers: { 'Content-Type': 'application/json' } })
    }

    const batchRes = await callWorker(env, `/api/databases/${sparkDbId}/livy/batches/42`, {
      headers: await bearer(env, 'u1', 'member'),
    })
    expect(batchRes.status).toBe(200)
    expect(await batchRes.json()).toMatchObject({ id: 42, state: 'running' })

    const logRes = await callWorker(env, `/api/databases/${sparkDbId}/livy/batches/42/log?from=10&size=50`, {
      headers: await bearer(env, 'u1', 'member'),
    })
    expect(logRes.status).toBe(200)
    expect(await logRes.json()).toMatchObject({ id: 42, from: 10, log: ['line 10', 'line 11'] })

    // The detail read refreshed the registry status to the live state.
    expect(
      await env.DB.prepare('SELECT status FROM livy_batches WHERE id = ?1').bind('b42').first<{ status: string }>()
    ).toEqual({
      status: 'running',
    })
  })

  it('GET /batches/:batchId returns 404 when Livy no longer knows the batch', async () => {
    const { env, sparkDbId } = await createTestEnv()
    await env.DB.prepare(`
      INSERT INTO livy_batches (id, database_id, batch_id, user_id, file, class_name, created_at)
      VALUES ('b42', ?1, 42, 'u1', 'hdfs:///app42.jar', NULL, 100)
    `)
      .bind(sparkDbId)
      .run()

    mockFetchHandler = () =>
      new Response('Batch 42 not found', { status: 404, headers: { 'Content-Type': 'text/plain' } })

    const res = await callWorker(env, `/api/databases/${sparkDbId}/livy/batches/42`, {
      headers: await bearer(env, 'u1', 'member'),
    })
    expect(res.status).toBe(404)
    expect(((await res.json()) as { error: string }).error).toBe('Batch not found')

    // A 404 from Livy is authoritative: the slot is freed by settling the row to 'unknown'.
    expect(
      await env.DB.prepare('SELECT status FROM livy_batches WHERE id = ?1').bind('b42').first<{ status: string }>()
    ).toEqual({
      status: 'unknown',
    })
  })

  it('enforces batch ownership on GET /batches/:batchId and GET /batches/:batchId/log (S1 IDOR defense)', async () => {
    const { env, sparkDbId } = await createTestEnv()
    // Batch 42 belongs to u1
    await env.DB.prepare(`
      INSERT INTO livy_batches (id, database_id, batch_id, user_id, file, class_name, created_at)
      VALUES ('b42', ?1, 42, 'u1', 'hdfs:///app42.jar', NULL, 100)
    `)
      .bind(sparkDbId)
      .run()

    // Grant u2 read permission to the database
    await env.DB.prepare(`
      INSERT INTO user_database_permissions (id, user_id, database_id, permission, granted_at)
      VALUES ('perm-u2', 'u2', ?1, 'read', 0)
    `)
      .bind(sparkDbId)
      .run()

    // u2 tries to query u1's batch details or logs -> 404, upstream never called
    const u2DetailRes = await callWorker(env, `/api/databases/${sparkDbId}/livy/batches/42`, {
      headers: await bearer(env, 'u2', 'member'),
    })
    expect(u2DetailRes.status).toBe(404)
    expect(((await u2DetailRes.json()) as { error: string }).error).toBe('Batch not found')

    const u2LogRes = await callWorker(env, `/api/databases/${sparkDbId}/livy/batches/42/log`, {
      headers: await bearer(env, 'u2', 'member'),
    })
    expect(u2LogRes.status).toBe(404)
    expect(((await u2LogRes.json()) as { error: string }).error).toBe('Batch not found')
    expect(capturedCalls).toHaveLength(0)
  })

  it('rejects non-integer batchId with 404 avoiding SQLite affinity coercion (nit-4)', async () => {
    const { env, sparkDbId } = await createTestEnv()
    // Batch 42 belongs to u1
    await env.DB.prepare(`
      INSERT INTO livy_batches (id, database_id, batch_id, user_id, file, class_name, created_at)
      VALUES ('b42', ?1, 42, 'u1', 'hdfs:///app42.jar', NULL, 100)
    `)
      .bind(sparkDbId)
      .run()

    const u1Headers = await bearer(env, 'u1', 'member')

    // '42abc' would be cast by SQLite to 42, but our validation rejects it with 404
    for (const invalidId of ['42abc', 'not-an-int', '3.14', ' ']) {
      const detailRes = await callWorker(
        env,
        `/api/databases/${sparkDbId}/livy/batches/${encodeURIComponent(invalidId)}`,
        {
          headers: u1Headers,
        }
      )
      expect(detailRes.status).toBe(404)
      expect(((await detailRes.json()) as { error: string }).error).toBe('Batch not found')

      const logRes = await callWorker(
        env,
        `/api/databases/${sparkDbId}/livy/batches/${encodeURIComponent(invalidId)}/log`,
        {
          headers: u1Headers,
        }
      )
      expect(logRes.status).toBe(404)
      expect(((await logRes.json()) as { error: string }).error).toBe('Batch not found')
    }
    expect(capturedCalls).toHaveLength(0)
  })

  it('POST /batches forwards the four dependency arrays and defaults resource memory to 1g', async () => {
    const { env, sparkDbId } = await createTestEnv()
    mockFetchHandler = (url) => {
      if (url === `${LIVY_URL}/batches`) {
        return new Response(JSON.stringify({ id: 43, state: 'starting' }), {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response('{}', { status: 404, headers: { 'Content-Type': 'application/json' } })
    }

    const res = await callWorker(
      env,
      `/api/databases/${sparkDbId}/livy/batches`,
      postJson(
        {
          file: 'hdfs:///app.jar',
          jars: ['hdfs:///lib/a.jar', 'hdfs:///lib/b.jar'],
          files: ['hdfs:///data/input.csv'],
          pyFiles: ['hdfs:///py/helper.py'],
          archives: ['hdfs:///arch/extra.zip'],
        },
        { headers: await bearer(env, 'u1', 'member') }
      )
    )
    expect(res.status).toBe(201)
    expect(capturedCalls[capturedCalls.length - 1]!.body).toMatchObject({
      file: 'hdfs:///app.jar',
      jars: ['hdfs:///lib/a.jar', 'hdfs:///lib/b.jar'],
      files: ['hdfs:///data/input.csv'],
      pyFiles: ['hdfs:///py/helper.py'],
      archives: ['hdfs:///arch/extra.zip'],
      driverMemory: '1024m',
      executorMemory: '1024m',
    })
  })

  it('POST /batches enforces the executorMemory 1.5g limit', async () => {
    const { env, sparkDbId } = await createTestEnv()
    const u1Headers = await bearer(env, 'u1', 'member')

    // Over the limit -> rejected before any upstream POST.
    for (const bad of ['1.6g', '2g', '1537m']) {
      const res = await callWorker(
        env,
        `/api/databases/${sparkDbId}/livy/batches`,
        postJson({ file: 'hdfs:///app.jar', executorMemory: bad }, { headers: u1Headers })
      )
      expect(res.status).toBe(400)
      expect(((await res.json()) as { error: string }).error).toContain('executorMemory')
    }
    expect(capturedCalls.filter((c) => c.method === 'POST' && c.url === `${LIVY_URL}/batches`)).toHaveLength(0)

    // Exactly the limit is allowed.
    mockFetchHandler = (url) => {
      if (url === `${LIVY_URL}/batches`) {
        return new Response(JSON.stringify({ id: 44, state: 'starting' }), {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response('{}', { status: 404, headers: { 'Content-Type': 'application/json' } })
    }
    const okRes = await callWorker(
      env,
      `/api/databases/${sparkDbId}/livy/batches`,
      postJson({ file: 'hdfs:///app.jar', executorMemory: '1.5g' }, { headers: u1Headers })
    )
    expect(okRes.status).toBe(201)
    expect(capturedCalls[capturedCalls.length - 1]!.body).toMatchObject({ executorMemory: '1536m' })
  })

  it('POST /batches rejects malformed driverMemory/executorMemory', async () => {
    const { env, sparkDbId } = await createTestEnv()
    const u1Headers = await bearer(env, 'u1', 'member')

    for (const bad of ['abc', '-1g', '1.5.0g', 'g']) {
      const res = await callWorker(
        env,
        `/api/databases/${sparkDbId}/livy/batches`,
        postJson({ file: 'hdfs:///app.jar', executorMemory: bad }, { headers: u1Headers })
      )
      expect(res.status).toBe(400)
      expect(((await res.json()) as { error: string }).error).toContain('executorMemory')
    }

    const driverRes = await callWorker(
      env,
      `/api/databases/${sparkDbId}/livy/batches`,
      postJson({ file: 'hdfs:///app.jar', driverMemory: 'xyz' }, { headers: u1Headers })
    )
    expect(driverRes.status).toBe(400)
    expect(((await driverRes.json()) as { error: string }).error).toContain('driverMemory')

    expect(capturedCalls).toHaveLength(0)
  })

  it('POST /batches merges non-reserved conf entries after the fixed conf', async () => {
    const { env, sparkDbId } = await createTestEnv()
    mockFetchHandler = (url) => {
      if (url === `${LIVY_URL}/batches`) {
        return new Response(JSON.stringify({ id: 45, state: 'starting' }), {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response('{}', { status: 404, headers: { 'Content-Type': 'application/json' } })
    }

    const res = await callWorker(
      env,
      `/api/databases/${sparkDbId}/livy/batches`,
      postJson(
        {
          file: 'hdfs:///app.jar',
          conf: { 'spark.sql.shuffle.partitions': '200', 'spark.ui.enabled': 'true' },
        },
        { headers: await bearer(env, 'u1', 'member') }
      )
    )
    expect(res.status).toBe(201)
    expect(capturedCalls[capturedCalls.length - 1]!.body).toMatchObject({
      conf: {
        'spark.hadoop.hive.metastore.schema.verification': 'false',
        'spark.cores.max': '2',
        'spark.sql.shuffle.partitions': '200',
        'spark.ui.enabled': 'true',
      },
    })
  })

  it('POST /batches rejects conf keys that collide with platform reserved keys', async () => {
    const { env, sparkDbId } = await createTestEnv()
    const u1Headers = await bearer(env, 'u1', 'member')

    const reserved = [
      'spark.master',
      'spark.submit.deployMode',
      'spark.cores.max',
      'spark.hadoop.hive.metastore.schema.verification',
    ]
    for (const key of reserved) {
      const res = await callWorker(
        env,
        `/api/databases/${sparkDbId}/livy/batches`,
        postJson({ file: 'hdfs:///app.jar', conf: { [key]: 'x' } }, { headers: u1Headers })
      )
      expect(res.status).toBe(400)
      expect(((await res.json()) as { error: string }).error).toContain(key)
    }

    const memDriverRes = await callWorker(
      env,
      `/api/databases/${sparkDbId}/livy/batches`,
      postJson({ file: 'hdfs:///app.jar', conf: { 'spark.driver.memory': '2g' } }, { headers: u1Headers })
    )
    expect(memDriverRes.status).toBe(400)
    expect(((await memDriverRes.json()) as { error: string }).error).toContain('driverMemory')

    const memExecutorRes = await callWorker(
      env,
      `/api/databases/${sparkDbId}/livy/batches`,
      postJson({ file: 'hdfs:///app.jar', conf: { 'spark.executor.memory': '2g' } }, { headers: u1Headers })
    )
    expect(memExecutorRes.status).toBe(400)
    expect(((await memExecutorRes.json()) as { error: string }).error).toContain('executorMemory')

    expect(capturedCalls.filter((c) => c.method === 'POST' && c.url === `${LIVY_URL}/batches`)).toHaveLength(0)
  })

  it('POST /batches rejects malformed dependency arrays and conf values', async () => {
    const { env, sparkDbId } = await createTestEnv()
    const u1Headers = await bearer(env, 'u1', 'member')

    const jarNotArray = await callWorker(
      env,
      `/api/databases/${sparkDbId}/livy/batches`,
      postJson({ file: 'hdfs:///app.jar', jars: 'hdfs:///a.jar' }, { headers: u1Headers })
    )
    expect(jarNotArray.status).toBe(400)
    expect(((await jarNotArray.json()) as { error: string }).error).toContain('jars')

    const jarBadItem = await callWorker(
      env,
      `/api/databases/${sparkDbId}/livy/batches`,
      postJson({ file: 'hdfs:///app.jar', jars: [1] }, { headers: u1Headers })
    )
    expect(jarBadItem.status).toBe(400)
    expect(((await jarBadItem.json()) as { error: string }).error).toContain('jars')

    const confBadValue = await callWorker(
      env,
      `/api/databases/${sparkDbId}/livy/batches`,
      postJson({ file: 'hdfs:///app.jar', conf: { 'spark.ui.enabled': 1 } }, { headers: u1Headers })
    )
    expect(confBadValue.status).toBe(400)
    expect(((await confBadValue.json()) as { error: string }).error).toContain('spark.ui.enabled')

    const confNotObject = await callWorker(
      env,
      `/api/databases/${sparkDbId}/livy/batches`,
      postJson({ file: 'hdfs:///app.jar', conf: 'x' }, { headers: u1Headers })
    )
    expect(confNotObject.status).toBe(400)
    expect(((await confNotObject.json()) as { error: string }).error).toContain('conf')

    expect(capturedCalls).toHaveLength(0)
  })
})

describe('Livy single-flight gate', () => {
  it('rejects a submit with 409 when a non-terminal job is still running for the database', async () => {
    const { env, sparkDbId } = await createTestEnv()
    await env.DB.prepare(`
      INSERT INTO livy_batches (id, database_id, batch_id, user_id, file, class_name, created_at, status)
      VALUES ('b1', ?1, 101, 'u1', 'hdfs:///running.jar', NULL, 100, 'starting')
    `)
      .bind(sparkDbId)
      .run()

    mockFetchHandler = (url) => {
      if (url === `${LIVY_URL}/batches/101`) {
        return new Response(JSON.stringify({ id: 101, state: 'running' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response('{}', { status: 404, headers: { 'Content-Type': 'application/json' } })
    }

    const res = await callWorker(
      env,
      `/api/databases/${sparkDbId}/livy/batches`,
      postJson({ file: 'hdfs:///new.jar' }, { headers: await bearer(env, 'u1', 'member') })
    )
    expect(res.status).toBe(409)
    expect(((await res.json()) as { error: string }).error).toContain('already running')

    // The friendly check refused before any new Livy submission was attempted.
    expect(capturedCalls.some((c) => c.url === `${LIVY_URL}/batches` && c.method === 'POST')).toBe(false)
  })

  it('refreshes a stale in-flight registration from Livy and admits a submit once terminal', async () => {
    const { env, sparkDbId } = await createTestEnv()
    await env.DB.prepare(`
      INSERT INTO livy_batches (id, database_id, batch_id, user_id, file, class_name, created_at, status)
      VALUES ('b1', ?1, 101, 'u1', 'hdfs:///old.jar', NULL, 100, 'starting')
    `)
      .bind(sparkDbId)
      .run()

    mockFetchHandler = (url) => {
      if (url === `${LIVY_URL}/batches/101`) {
        return new Response(JSON.stringify({ id: 101, state: 'success' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (url === `${LIVY_URL}/batches`) {
        return new Response(JSON.stringify({ id: 102, state: 'starting' }), {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response('{}', { status: 404, headers: { 'Content-Type': 'application/json' } })
    }

    const res = await callWorker(
      env,
      `/api/databases/${sparkDbId}/livy/batches`,
      postJson({ file: 'hdfs:///new.jar' }, { headers: await bearer(env, 'u1', 'member') })
    )
    expect(res.status).toBe(201)

    // The stale row was settled to terminal before the new submission was accepted.
    expect(
      await env.DB.prepare('SELECT status FROM livy_batches WHERE batch_id = 101').first<{ status: string }>()
    ).toEqual({
      status: 'success',
    })
  })

  it('lets only one of two concurrent submissions register (the partial unique index is the gate)', async () => {
    const { env, sparkDbId } = await createTestEnv()
    let submitted = 0
    mockFetchHandler = (url, init) => {
      if (url === `${LIVY_URL}/batches`) {
        submitted += 1
        return new Response(JSON.stringify({ id: submitted, state: 'starting' }), {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (/\/batches\/\d+$/.test(url) && init?.method !== 'DELETE') {
        return new Response(JSON.stringify({ id: 1, state: 'running' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response('{}', { status: 404, headers: { 'Content-Type': 'application/json' } })
    }

    const headers = await bearer(env, 'u1', 'member')
    const [r1, r2] = await Promise.all([
      callWorker(env, `/api/databases/${sparkDbId}/livy/batches`, postJson({ file: 'hdfs:///a.jar' }, { headers })),
      callWorker(env, `/api/databases/${sparkDbId}/livy/batches`, postJson({ file: 'hdfs:///b.jar' }, { headers })),
    ])

    expect([r1.status, r2.status].sort()).toEqual([201, 409])
    const rows = await env.DB.prepare('SELECT COUNT(*) AS n FROM livy_batches').all<{ n: number }>()
    expect(rows.results[0]!.n).toBe(1)

    // The rejected party must never leave an orphan in Livy: either only the winner POSTed, or
    // every extra POST was compensated by a best-effort DELETE of its own batch id.
    const posts = capturedCalls.filter((c) => c.url === `${LIVY_URL}/batches` && c.method === 'POST')
    const deletes = capturedCalls.filter((c) => /\/batches\/\d+$/.test(c.url) && c.method === 'DELETE')
    expect(posts.length === 1 || deletes.length === posts.length - 1).toBe(true)
  })
})

describe('Livy batch termination', () => {
  it('terminates an owned job, forwards the DELETE, and settles the registry to killed', async () => {
    const { env, sparkDbId } = await createTestEnv()
    await env.DB.prepare(`
      INSERT INTO livy_batches (id, database_id, batch_id, user_id, file, class_name, created_at, status)
      VALUES ('b42', ?1, 42, 'u1', 'hdfs:///app.jar', NULL, 100, 'running')
    `)
      .bind(sparkDbId)
      .run()

    mockFetchHandler = (url, init) => {
      if (url === `${LIVY_URL}/batches/42` && init?.method === 'DELETE') {
        return new Response(JSON.stringify({ msg: 'deleted' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response('{}', { status: 404, headers: { 'Content-Type': 'application/json' } })
    }

    const res = await callWorker(env, `/api/databases/${sparkDbId}/livy/batches/42`, {
      method: 'DELETE',
      headers: await bearer(env, 'u1', 'member'),
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ status: 'killed' })

    const forwarded = capturedCalls.find((c) => c.url === `${LIVY_URL}/batches/42` && c.method === 'DELETE')
    expect(forwarded).toBeDefined()

    expect(
      await env.DB.prepare('SELECT status FROM livy_batches WHERE id = ?1').bind('b42').first<{ status: string }>()
    ).toEqual({
      status: 'killed',
    })
  })

  it('settles the registry to killed even when Livy no longer knows the batch (idempotent release)', async () => {
    const { env, sparkDbId } = await createTestEnv()
    await env.DB.prepare(`
      INSERT INTO livy_batches (id, database_id, batch_id, user_id, file, class_name, created_at, status)
      VALUES ('b42', ?1, 42, 'u1', 'hdfs:///stuck.jar', NULL, 100, 'running')
    `)
      .bind(sparkDbId)
      .run()

    mockFetchHandler = (url, init) => {
      if (url === `${LIVY_URL}/batches/42` && init?.method === 'DELETE') {
        return new Response('Batch 42 not found', { status: 404, headers: { 'Content-Type': 'text/plain' } })
      }
      return new Response('{}', { status: 404, headers: { 'Content-Type': 'application/json' } })
    }

    const res = await callWorker(env, `/api/databases/${sparkDbId}/livy/batches/42`, {
      method: 'DELETE',
      headers: await bearer(env, 'u1', 'member'),
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ status: 'killed' })
    expect(
      await env.DB.prepare('SELECT status FROM livy_batches WHERE id = ?1').bind('b42').first<{ status: string }>()
    ).toEqual({
      status: 'killed',
    })
  })

  it('keeps the killed state sticky when the list re-polls after termination (Livy 404)', async () => {
    const { env, sparkDbId } = await createTestEnv()
    await env.DB.prepare(`
      INSERT INTO livy_batches (id, database_id, batch_id, user_id, file, class_name, created_at, status)
      VALUES ('b42', ?1, 42, 'u1', 'hdfs:///app.jar', NULL, 100, 'running')
    `)
      .bind(sparkDbId)
      .run()

    // Terminate the job: Livy confirms the DELETE, the registry settles to the terminal `killed`.
    mockFetchHandler = (url, init) => {
      if (url === `${LIVY_URL}/batches/42` && init?.method === 'DELETE') {
        return new Response(JSON.stringify({ msg: 'deleted' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response('{}', { status: 404, headers: { 'Content-Type': 'application/json' } })
    }

    const killRes = await callWorker(env, `/api/databases/${sparkDbId}/livy/batches/42`, {
      method: 'DELETE',
      headers: await bearer(env, 'u1', 'member'),
    })
    expect(killRes.status).toBe(200)
    expect(
      await env.DB.prepare('SELECT status FROM livy_batches WHERE id = ?1').bind('b42').first<{ status: string }>()
    ).toEqual({ status: 'killed' })

    // The batch is now gone from Livy, so the next list poll gets a 404. The terminal `killed`
    // state must stick rather than being overwritten with `unknown`.
    mockFetchHandler = () =>
      new Response('Batch 42 not found', { status: 404, headers: { 'Content-Type': 'text/plain' } })

    const listRes = await callWorker(env, `/api/databases/${sparkDbId}/livy/batches`, {
      headers: await bearer(env, 'u1', 'member'),
    })
    expect(listRes.status).toBe(200)
    const listJson = (await listRes.json()) as { results: Array<Record<string, unknown>> }
    expect(listJson.results[0]).toMatchObject({ batch_id: 42, state: 'killed' })

    expect(
      await env.DB.prepare('SELECT status FROM livy_batches WHERE id = ?1').bind('b42').first<{ status: string }>()
    ).toEqual({
      status: 'killed',
    })
  })

  it('allows an admin to terminate another user’s job, but hides it from a non-owner with 404', async () => {
    const { env, sparkDbId } = await createTestEnv()
    await env.DB.prepare(`
      INSERT INTO livy_batches (id, database_id, batch_id, user_id, file, class_name, created_at, status)
      VALUES ('b42', ?1, 42, 'u1', 'hdfs:///app.jar', NULL, 100, 'running')
    `)
      .bind(sparkDbId)
      .run()
    await env.DB.prepare(`
      INSERT INTO user_database_permissions (id, user_id, database_id, permission, granted_at)
      VALUES ('perm-u2', 'u2', ?1, 'write', 0)
    `)
      .bind(sparkDbId)
      .run()

    mockFetchHandler = (url, init) => {
      if (url === `${LIVY_URL}/batches/42` && init?.method === 'DELETE') {
        return new Response(JSON.stringify({ msg: 'deleted' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response('{}', { status: 404, headers: { 'Content-Type': 'application/json' } })
    }

    const nonOwner = await callWorker(env, `/api/databases/${sparkDbId}/livy/batches/42`, {
      method: 'DELETE',
      headers: await bearer(env, 'u2', 'member'),
    })
    expect(nonOwner.status).toBe(404)
    expect(await nonOwner.json()).toEqual({ error: 'Batch not found' })

    const admin = await callWorker(env, `/api/databases/${sparkDbId}/livy/batches/42`, {
      method: 'DELETE',
      headers: await bearer(env, 'a1', 'admin'),
    })
    expect(admin.status).toBe(200)
    expect(await admin.json()).toEqual({ status: 'killed' })
  })

  it('fails closed on a Livy error: returns 502 and keeps the slot when the kill is not confirmed', async () => {
    const { env, sparkDbId } = await createTestEnv()
    await env.DB.prepare(`
      INSERT INTO livy_batches (id, database_id, batch_id, user_id, file, class_name, created_at, status)
      VALUES ('b42', ?1, 42, 'u1', 'hdfs:///stuck.jar', NULL, 100, 'running')
    `)
      .bind(sparkDbId)
      .run()

    mockFetchHandler = (url, init) => {
      if (url === `${LIVY_URL}/batches/42` && init?.method === 'DELETE') {
        return new Response(JSON.stringify({ error: 'Livy exploded' }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response('{}', { status: 404, headers: { 'Content-Type': 'application/json' } })
    }

    const res = await callWorker(env, `/api/databases/${sparkDbId}/livy/batches/42`, {
      method: 'DELETE',
      headers: await bearer(env, 'u1', 'member'),
    })
    expect(res.status).toBe(502)
    expect(((await res.json()) as { error: string }).error).toContain('Livy')

    // The slot stays held: the row remains non-terminal, so a new submit is still refused.
    expect(
      await env.DB.prepare('SELECT status FROM livy_batches WHERE id = ?1').bind('b42').first<{ status: string }>()
    ).toEqual({
      status: 'running',
    })
  })

  it('rejects a read-only user with 403 (termination is write-class)', async () => {
    const { env, sparkDbId } = await createTestEnv()
    await env.DB.prepare(`
      INSERT INTO livy_batches (id, database_id, batch_id, user_id, file, class_name, created_at, status)
      VALUES ('b42', ?1, 42, 'u1', 'hdfs:///app.jar', NULL, 100, 'running')
    `)
      .bind(sparkDbId)
      .run()

    const res = await callWorker(env, `/api/databases/${sparkDbId}/livy/batches/42`, {
      method: 'DELETE',
      headers: await bearer(env, 'u3', 'member'),
    })
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ error: 'Access denied' })
  })

  it('rejects invalid or unknown batch ids with 404 without forwarding', async () => {
    const { env, sparkDbId } = await createTestEnv()
    const headers = await bearer(env, 'u1', 'member')

    for (const invalidId of ['42abc', 'not-an-int', '3.14', ' ']) {
      const res = await callWorker(env, `/api/databases/${sparkDbId}/livy/batches/${encodeURIComponent(invalidId)}`, {
        method: 'DELETE',
        headers,
      })
      expect(res.status).toBe(404)
      expect(((await res.json()) as { error: string }).error).toBe('Batch not found')
    }

    const missing = await callWorker(env, `/api/databases/${sparkDbId}/livy/batches/999`, {
      method: 'DELETE',
      headers,
    })
    expect(missing.status).toBe(404)
    expect(((await missing.json()) as { error: string }).error).toBe('Batch not found')
    expect(capturedCalls).toHaveLength(0)
  })
})

describe('Livy error handling and credential safety', () => {
  it('returns 502 when Livy service is unreachable without leaking credentials or internal URL', async () => {
    const { env, sparkDbId } = await createTestEnv()
    mockFetchHandler = () => {
      throw new TypeError('fetch failed: connect ECONNREFUSED')
    }

    const res = await callWorker(
      env,
      `/api/databases/${sparkDbId}/livy/batches`,
      postJson({ file: 'hdfs:///app.jar' }, { headers: await bearer(env, 'u1', 'member') })
    )
    expect(res.status).toBe(502)
    const text = await res.text()
    expect(text).not.toContain(LIVY_TOKEN)
    expect(text).not.toContain(LIVY_URL)
    expect(text).toContain('The Livy service could not be reached.')
  })

  it('sanitizes and whitelists Livy non-2xx error responses without leaking credentials (nit-5)', async () => {
    const { env, sparkDbId } = await createTestEnv()
    const u1Headers = await bearer(env, 'u1', 'member')

    // Case 1: 500 JSON error leaking internal URL and token
    mockFetchHandler = () =>
      new Response(JSON.stringify({ error: `Connection failed at ${LIVY_URL} with authorization ${LIVY_TOKEN}` }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      })

    const res500 = await callWorker(
      env,
      `/api/databases/${sparkDbId}/livy/batches`,
      postJson({ file: 'hdfs:///app.jar' }, { headers: u1Headers })
    )
    expect(res500.status).toBe(500)
    const json500 = (await res500.json()) as { error: string }
    expect(json500.error).not.toContain(LIVY_URL)
    expect(json500.error).not.toContain(LIVY_TOKEN)
    expect(json500.error).toContain('[redacted]')

    // Case 2: 400 plain text error leaking internal URL and token
    mockFetchHandler = () =>
      new Response(`Exception: Livy refused job from ${LIVY_URL} using token ${LIVY_TOKEN}`, {
        status: 400,
        headers: { 'Content-Type': 'text/plain' },
      })

    const res400 = await callWorker(
      env,
      `/api/databases/${sparkDbId}/livy/batches`,
      postJson({ file: 'hdfs:///app.jar' }, { headers: u1Headers })
    )
    expect(res400.status).toBe(400)
    const json400 = (await res400.json()) as { error: string }
    expect(json400.error).not.toContain(LIVY_URL)
    expect(json400.error).not.toContain(LIVY_TOKEN)
    expect(json400.error).toContain('[redacted]')
  })
})

describe('extractAppIdFromDriverLog', () => {
  it('parses the fixed "Connected to Spark cluster with app ID" line and ignores everything else', () => {
    expect(
      extractAppIdFromDriverLog([
        '17/11/29 10:00:00 INFO Utils: Starting Spark',
        '17/11/29 10:00:01 INFO StandaloneSchedulerBackend: Connected to Spark cluster with app ID app-20261129-0001',
        '17/11/29 10:00:02 INFO StandaloneSchedulerBackend: Application registered',
      ])
    ).toBe('app-20261129-0001')
  })

  it('returns null when the line is absent, the input is malformed, or not a string array', () => {
    expect(extractAppIdFromDriverLog(['no app id here', 42])).toBeNull()
    expect(extractAppIdFromDriverLog([])).toBeNull()
    expect(extractAppIdFromDriverLog(null)).toBeNull()
    expect(extractAppIdFromDriverLog(undefined)).toBeNull()
    expect(extractAppIdFromDriverLog({ log: [] })).toBeNull()
  })

  it('tolerates variable spacing and stops at the next whitespace or quote', () => {
    expect(
      extractAppIdFromDriverLog([
        'StandaloneSchedulerBackend:   Connected to Spark cluster with app ID app-abc-123 "extra"',
      ])
    ).toBe('app-abc-123')
  })
})

describe('resolveSparkFile / livyJarsDir', () => {
  it('resolves a bare filename under the whitelist directory', () => {
    expect(resolveSparkFile('spark-examples_2.12-3.5.3.jar', '/data/jars')).toEqual({
      ok: true,
      file: '/data/jars/spark-examples_2.12-3.5.3.jar',
    })
    expect(resolveSparkFile('  app.jar  ', '/data/jars')).toEqual({ ok: true, file: '/data/jars/app.jar' })
  })

  it('canonicalises a single slash between the directory and the filename', () => {
    expect(resolveSparkFile('app.jar', '/data/jars/')).toEqual({ ok: true, file: '/data/jars/app.jar' })
    expect(resolveSparkFile('app.jar', '/')).toEqual({ ok: true, file: '/app.jar' })
  })

  it('passes through URLs and absolute paths unchanged', () => {
    expect(resolveSparkFile('hdfs:///apps/app.jar', '/data/jars')).toEqual({
      ok: true,
      file: 'hdfs:///apps/app.jar',
    })
    expect(resolveSparkFile('s3a://bucket/key.jar', '/data/jars')).toEqual({
      ok: true,
      file: 's3a://bucket/key.jar',
    })
    expect(resolveSparkFile('/opt/jars/app.jar', '/data/jars')).toEqual({
      ok: true,
      file: '/opt/jars/app.jar',
    })
  })

  it('rejects path traversal in a bare filename', () => {
    expect(resolveSparkFile('../secret.jar', '/data/jars').ok).toBe(false)
    expect(resolveSparkFile('a/../../secret.jar', '/data/jars').ok).toBe(false)
    expect(resolveSparkFile('..', '/data/jars').ok).toBe(false)
  })

  it('defaults the whitelist directory to /data/jars when the var is unset or blank', () => {
    expect(livyJarsDir({} as Env)).toBe(DEFAULT_LIVY_JARS_DIR)
    expect(livyJarsDir({ LIVY_JARS_DIR: '' } as Env)).toBe(DEFAULT_LIVY_JARS_DIR)
    expect(livyJarsDir({ LIVY_JARS_DIR: '   ' } as Env)).toBe(DEFAULT_LIVY_JARS_DIR)
    expect(livyJarsDir({ LIVY_JARS_DIR: '/team/jars' } as Env)).toBe('/team/jars')
  })
})

describe('normalizeMemory', () => {
  it('scales decimal sizes down to a whole integer unit', () => {
    expect(normalizeMemory('1.5g')).toBe('1536m')
    expect(normalizeMemory('1.5gb')).toBe('1536m')
    expect(normalizeMemory('0.5g')).toBe('512m')
  })

  it('normalises whole values to integer MB', () => {
    expect(normalizeMemory('1g')).toBe('1024m')
    expect(normalizeMemory('1536m')).toBe('1536m')
    expect(normalizeMemory('512m')).toBe('512m')
    expect(normalizeMemory('1t')).toBe('1048576m')
  })

  it('preserves sub-megabyte sizes as integer KB or bytes', () => {
    expect(normalizeMemory('512k')).toBe('512k')
    expect(normalizeMemory('1kb')).toBe('1k')
    expect(normalizeMemory('1024b')).toBe('1k')
    expect(normalizeMemory('1b')).toBe('1b')
  })
})

describe('Driver-log archive', () => {
  it('archives the terminal batch log verbatim and serves it from the archive without hitting Livy', async () => {
    const { env, sparkDbId } = await createTestEnv()
    await env.DB.prepare(`
      INSERT INTO livy_batches (id, database_id, batch_id, user_id, file, class_name, created_at, status)
      VALUES ('b1', ?1, 200, 'u1', 'hdfs:///app.jar', NULL, 100, 'running')
    `)
      .bind(sparkDbId)
      .run()

    const logLines = ['line-1', 'line-2', 'line-3']
    mockFetchHandler = (url) => {
      if (url === `${LIVY_URL}/batches/200`) {
        return new Response(JSON.stringify({ id: 200, state: 'success' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (url === `${LIVY_URL}/batches/200/log?from=0&size=${MAX_LOG_LINES}`) {
        return new Response(JSON.stringify({ id: 200, from: 0, size: 3, total: 3, log: logLines }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response('{}', { status: 404, headers: { 'Content-Type': 'application/json' } })
    }

    const listRes = await callWorker(env, `/api/databases/${sparkDbId}/livy/batches`, {
      headers: await bearer(env, 'u1', 'member'),
    })
    expect(listRes.status).toBe(200)

    const row = await env.DB.prepare(
      'SELECT status, log_body, log_truncated, log_archived_at FROM livy_batches WHERE id = ?1'
    )
      .bind('b1')
      .first<{ status: string; log_body: string | null; log_truncated: number; log_archived_at: number | null }>()
    expect(row?.status).toBe('success')
    expect(row?.log_body).toBe(logLines.join('\n'))
    expect(row?.log_truncated).toBe(0)
    expect(row?.log_archived_at).toEqual(expect.any(Number))

    // A later log read must come from the archive: no Livy log call, and the body is verbatim.
    let livyLogCalls = 0
    mockFetchHandler = (url) => {
      if (url.includes('/log')) livyLogCalls++
      return new Response('{}', { status: 404, headers: { 'Content-Type': 'application/json' } })
    }
    const logRes = await callWorker(env, `/api/databases/${sparkDbId}/livy/batches/200/log`, {
      headers: await bearer(env, 'u1', 'member'),
    })
    expect(logRes.status).toBe(200)
    expect(await logRes.json()).toEqual({
      id: 200,
      from: 0,
      size: 3,
      total: 3,
      log: logLines,
      truncated: false,
      archived: true,
    })
    expect(livyLogCalls).toBe(0)
  })

  it('backfills app_id from the driver log at archive time for a batch that never read its log while running', async () => {
    const { env, sparkDbId } = await createTestEnv()
    await env.DB.prepare(`
      INSERT INTO livy_batches (id, database_id, batch_id, user_id, file, class_name, created_at, status)
      VALUES ('b1', ?1, 202, 'u1', 'hdfs:///app.jar', NULL, 100, 'running')
    `)
      .bind(sparkDbId)
      .run()

    const logLines = [
      '17/11/29 10:00:00 INFO Utils: Starting Spark',
      '17/11/29 10:00:01 INFO StandaloneSchedulerBackend: Connected to Spark cluster with app ID app-20261129-0202',
      '17/11/29 10:00:02 INFO StandaloneSchedulerBackend: Application registered',
    ]
    mockFetchHandler = (url) => {
      if (url === `${LIVY_URL}/batches/202`) {
        return new Response(JSON.stringify({ id: 202, state: 'success' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (url === `${LIVY_URL}/batches/202/log?from=0&size=${MAX_LOG_LINES}`) {
        return new Response(JSON.stringify({ id: 202, from: 0, size: 3, total: 3, log: logLines }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response('{}', { status: 404, headers: { 'Content-Type': 'application/json' } })
    }

    const listRes = await callWorker(env, `/api/databases/${sparkDbId}/livy/batches`, {
      headers: await bearer(env, 'u1', 'member'),
    })
    expect(listRes.status).toBe(200)

    const row = await env.DB.prepare('SELECT status, app_id, log_body FROM livy_batches WHERE id = ?1')
      .bind('b1')
      .first<{ status: string; app_id: string | null; log_body: string | null }>()
    expect(row?.status).toBe('success')
    expect(row?.app_id).toBe('app-20261129-0202')
    expect(row?.log_body).toBe(logLines.join('\n'))
  })

  it('backfills app_id from an already-archived body when the log is read from the archive', async () => {
    const { env, sparkDbId } = await createTestEnv()
    const logLines = [
      '17/11/29 10:00:00 INFO Utils: Starting Spark',
      '17/11/29 10:00:01 INFO StandaloneSchedulerBackend: Connected to Spark cluster with app ID app-20261129-0203',
    ]
    await env.DB.prepare(`
      INSERT INTO livy_batches (id, database_id, batch_id, user_id, file, class_name, created_at, status, log_body, log_truncated, log_archived_at)
      VALUES ('b1', ?1, 203, 'u1', 'hdfs:///app.jar', NULL, 100, 'success', ?2, 0, 100)
    `)
      .bind(sparkDbId, logLines.join('\n'))
      .run()

    // The archived branch must not hit Livy: it serves from Zeta's copy and only backfills app_id.
    mockFetchHandler = () => new Response('{}', { status: 404, headers: { 'Content-Type': 'application/json' } })

    const logRes = await callWorker(env, `/api/databases/${sparkDbId}/livy/batches/203/log`, {
      headers: await bearer(env, 'u1', 'member'),
    })
    expect(logRes.status).toBe(200)
    expect(await logRes.json()).toMatchObject({ id: 203, archived: true })

    const row = await env.DB.prepare('SELECT app_id FROM livy_batches WHERE id = ?1')
      .bind('b1')
      .first<{ app_id: string | null }>()
    expect(row?.app_id).toBe('app-20261129-0203')
  })

  it('keeps reading live from Livy for a non-terminal batch', async () => {
    const { env, sparkDbId } = await createTestEnv()
    await env.DB.prepare(`
      INSERT INTO livy_batches (id, database_id, batch_id, user_id, file, class_name, created_at, status)
      VALUES ('b1', ?1, 201, 'u1', 'hdfs:///app.jar', NULL, 100, 'running')
    `)
      .bind(sparkDbId)
      .run()

    mockFetchHandler = (url) => {
      if (url === `${LIVY_URL}/batches/201/log`) {
        return new Response(JSON.stringify({ id: 201, from: 0, size: 1, total: 1, log: ['live'] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response('{}', { status: 404, headers: { 'Content-Type': 'application/json' } })
    }

    const logRes = await callWorker(env, `/api/databases/${sparkDbId}/livy/batches/201/log`, {
      headers: await bearer(env, 'u1', 'member'),
    })
    expect(logRes.status).toBe(200)
    expect(await logRes.json()).toMatchObject({ id: 201, log: ['live'], archived: false, truncated: false })
  })

  it('truncates the tail by line and byte caps, keeping whole lines', () => {
    const lines = Array.from({ length: 20 }, (_, i) => `line-${i}`)
    const lineCapped = truncateLogTail(lines, MAX_LOG_BYTES, 5)
    expect(lineCapped.lines).toEqual(['line-15', 'line-16', 'line-17', 'line-18', 'line-19'])
    expect(lineCapped.truncated).toBe(true)

    const big = Array.from({ length: 10 }, () => 'x'.repeat(100))
    const byteCapped = truncateLogTail(big, 350, 10)
    // joined with \n: 3 lines are 302 bytes, 4 lines are 403 bytes — the byte cap keeps 3.
    expect(byteCapped.lines).toHaveLength(3)
    expect(byteCapped.truncated).toBe(true)

    expect(truncateLogTail(['only'], 10, 10)).toEqual({ lines: ['only'], truncated: false })
    expect(truncateLogTail([], 10, 10)).toEqual({ lines: [], truncated: false })
  })

  it('pruneArchivedLogs clears only expired bodies, keeping rows and their status/app_id', async () => {
    const { env, sparkDbId } = await createTestEnv()
    const nowSec = Math.floor(Date.now() / 1000)
    const old = nowSec - 8 * 24 * 60 * 60
    await env.DB.prepare(`
      INSERT INTO livy_batches (id, database_id, batch_id, user_id, file, class_name, created_at, status, app_id, log_body, log_truncated, log_archived_at)
      VALUES ('old', ?1, 300, 'u1', 'f', NULL, 100, 'success', 'app-old', 'body-old', 0, ?2),
             ('fresh', ?1, 301, 'u1', 'f', NULL, 100, 'success', 'app-fresh', 'body-fresh', 0, ?3)
    `)
      .bind(sparkDbId, old, nowSec)
      .run()

    await pruneArchivedLogs(env)

    const rows = await env.DB.prepare(
      'SELECT id, status, app_id, log_body, log_truncated FROM livy_batches ORDER BY id'
    ).all<{
      id: string
      status: string
      app_id: string | null
      log_body: string | null
      log_truncated: number
    }>()
    expect(rows.results).toEqual([
      { id: 'fresh', status: 'success', app_id: 'app-fresh', log_body: 'body-fresh', log_truncated: 0 },
      { id: 'old', status: 'success', app_id: 'app-old', log_body: null, log_truncated: 0 },
    ])
  })
})
