import { afterEach, describe, expect, it, vi } from 'vitest'
import { getMigrations } from '../../lib/migrations'
import { openSecret, sealSecret } from '../../lib/secrets'
import { sparkSessionKey } from '../../lib/spark-profile'
import type { Env } from '../../types'
import { bearer, callWorker, fakeEnv, postJson } from './fakes'
import { sqliteD1 } from './sqlite-d1'

// Registering SparkSQL targets in the admin panel: the query service is proven against the published
// port before anything is stored, the sealed payload carries the split address and tokens, and no
// token ever comes back out.

const spark = vi.hoisted(() => ({
  queue: [] as Array<{ kind: 'ok' | 'fail'; version?: string; message?: string; code?: string; errorKind?: string }>,
  calls: [] as Array<{ url: string; platform: string; app: string; session?: string }>,
}))

vi.mock('../../lib/spark-executor', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/spark-executor')>()
  return {
    ...actual,
    testSparkConnection: async (
      access: { url: string; platform_token: string; app_token: string },
      session?: string
    ) => {
      spark.calls.push({ url: access.url, platform: access.platform_token, app: access.app_token, session })
      const next = spark.queue.shift()
      if (!next || next.kind === 'ok') return { server_version: next?.version ?? '3.5.3' }
      throw new actual.SparkQueryError(
        next.message ?? 'The Spark machine is stopped.',
        (next.errorKind ?? 'stopped') as never,
        (next.code ?? 'spark_stopped') as never
      )
    },
  }
})

const HOST = 'spark-3f9a.publish.example.dev'
const URL = `https://${HOST}`
const PLATFORM = '{{SECRET_ijee567b}}'
const APP = '{{SECRET_8x2jkw2z}}'

const body = (over: Record<string, unknown> = {}) => ({
  kind: 'spark',
  connection_url: `${URL}/?_token=${PLATFORM}`,
  app_token: APP,
  ...over,
})

afterEach(() => {
  spark.queue.length = 0
  spark.calls.length = 0
})

function env(): Env {
  const app = sqliteD1()
  for (const migration of getMigrations({ TABLE_PREFIX: '' })) app.sqlite.exec(migration.sql)
  app.sqlite.exec(
    `INSERT INTO users (id, email, name, role, created_at, updated_at)
       VALUES ('a1', 'admin@example.com', 'Admin', 'admin', 0, 0), ('u1', 'member@example.com', 'Member', 'member', 0, 0)`
  )
  return fakeEnv({ DB: app.db })
}

const adminHeaders = (e: Env) => bearer(e, 'a1', 'admin')

async function listRows(e: Env) {
  const res = await e.DB.prepare(`SELECT * FROM d1_databases`).all<Record<string, unknown>>()
  return res.results
}

describe('POST /api/admin/databases/test-connection (kind=spark)', () => {
  it('proves the registration and reports the engine and version', async () => {
    const e = env()
    spark.queue.push({ kind: 'ok', version: '3.5.3' })
    const res = await callWorker(
      e,
      '/api/admin/databases/test-connection',
      postJson(body(), { headers: await adminHeaders(e) })
    )
    expect(res.status).toBe(200)
    const json = (await res.json()) as { ok: boolean; kind: string; server_version: string; latency_ms: number }
    expect(json).toMatchObject({ ok: true, kind: 'spark', server_version: '3.5.3' })
    expect(typeof json.latency_ms).toBe('number')
    // The address is normalised before the executor sees it: no trailing slash, no query string, and
    // the admin's own default-config session rides along
    expect(spark.calls).toEqual([
      { url: URL, platform: PLATFORM, app: APP, session: await sparkSessionKey('a1', null) },
    ])
  })

  it('requires the app token, an https publish link carrying the platform token, without calling the executor', async () => {
    const e = env()
    for (const over of [
      { app_token: undefined },
      { connection_url: 'http://spark-3f9a.publish.example.dev/?_token=abc' },
      { connection_url: `https://user:pw@${HOST}?_token=abc` },
      { connection_url: URL },
    ]) {
      const res = await callWorker(
        e,
        '/api/admin/databases/test-connection',
        postJson(body(over), { headers: await adminHeaders(e) })
      )
      expect(res.status, JSON.stringify(over)).toBe(400)
      expect(((await res.json()) as { error: string }).error).not.toContain(PLATFORM)
    }
    expect(spark.calls).toEqual([])
  })

  it('reports a failed test with the Spark code, so the form can render it', async () => {
    const e = env()
    spark.queue.push({
      kind: 'fail',
      message: 'The Spark machine is starting or temporarily unreachable.',
      code: 'spark_not_ready',
      errorKind: 'starting',
    })
    const res = await callWorker(
      e,
      '/api/admin/databases/test-connection',
      postJson(body(), { headers: await adminHeaders(e) })
    )
    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({ code: 'spark_not_ready' })
  })
})

describe('POST /api/admin/databases (kind=spark)', () => {
  it('stores the target only after a successful test, with all three fields sealed', async () => {
    const e = env()
    spark.queue.push({ kind: 'ok' })
    const res = await callWorker(e, '/api/admin/databases', postJson(body(), { headers: await adminHeaders(e) }))
    expect(res.status).toBe(201)
    const { id } = (await res.json()) as { id: string }

    const rows = await listRows(e)
    expect(rows).toHaveLength(1)
    const row = rows[0]!
    expect(row).toMatchObject({
      id,
      name: HOST, // default display name from the publish host
      kind: 'spark',
      cf_database_id: null,
      binding_name: `spark:${id}`,
      is_active: 1,
    })
    const sealed = row.connection_secret as string
    expect(sealed.startsWith('enc:v1:')).toBe(true)
    // Neither token is stored in the clear anywhere in the row
    expect(JSON.stringify(row)).not.toContain(PLATFORM)
    expect(JSON.stringify(row)).not.toContain(APP)
    expect(JSON.parse(await openSecret(e, sealed))).toEqual({ url: URL, platform_token: PLATFORM, app_token: APP })
  })

  it('keeps the admin-chosen name when one is sent', async () => {
    const e = env()
    spark.queue.push({ kind: 'ok' })
    await callWorker(
      e,
      '/api/admin/databases',
      postJson(body({ name: 'Practice' }), { headers: await adminHeaders(e) })
    )
    expect((await listRows(e))[0]!.name).toBe('Practice')
  })

  it('does not store a target whose connection test failed', async () => {
    const e = env()
    spark.queue.push({
      kind: 'fail',
      message: 'The Spark machine is stopped.',
      code: 'spark_stopped',
      errorKind: 'stopped',
    })
    const res = await callWorker(e, '/api/admin/databases', postJson(body(), { headers: await adminHeaders(e) }))
    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({ code: 'spark_stopped' })
    expect(await listRows(e)).toEqual([])
  })

  it('does not store a target whose publish link carries no token', async () => {
    const e = env()
    const res = await callWorker(
      e,
      '/api/admin/databases',
      postJson(body({ connection_url: URL }), { headers: await adminHeaders(e) })
    )
    expect(res.status).toBe(400)
    expect(await listRows(e)).toEqual([])
    expect(spark.calls).toEqual([])
  })

  it('stores the Worker UI publish link as a clean address plus a separate platform token', async () => {
    const e = env()
    spark.queue.push({ kind: 'ok' })
    const workerUrl = 'https://worker-8082.publish.example.dev'
    const workerToken = 'worker-token-secret'
    const res = await callWorker(
      e,
      '/api/admin/databases',
      postJson(body({ worker_ui_url: `${workerUrl}/worker/?_token=${workerToken}` }), {
        headers: await adminHeaders(e),
      })
    )
    expect(res.status).toBe(201)

    const row = (await listRows(e))[0]!
    const sealed = row.connection_secret as string
    expect(JSON.parse(await openSecret(e, sealed))).toMatchObject({
      url: URL,
      platform_token: PLATFORM,
      app_token: APP,
      worker_url: `${workerUrl}/worker`,
      worker_platform_token: workerToken,
    })
    // The pasted link with its token never lands verbatim in the stored payload.
    expect(JSON.stringify(row)).not.toContain(workerToken)
    expect(JSON.stringify(row)).not.toContain('_token')
  })

  it('stores the Master UI publish link as a clean address plus a separate platform token', async () => {
    const e = env()
    spark.queue.push({ kind: 'ok' })
    const masterUrl = 'https://master-8081.publish.example.dev'
    const masterToken = 'master-token-secret'
    const res = await callWorker(
      e,
      '/api/admin/databases',
      postJson(body({ master_ui_url: `${masterUrl}/?_token=${masterToken}` }), {
        headers: await adminHeaders(e),
      })
    )
    expect(res.status).toBe(201)

    const row = (await listRows(e))[0]!
    const sealed = row.connection_secret as string
    expect(JSON.parse(await openSecret(e, sealed))).toMatchObject({
      url: URL,
      platform_token: PLATFORM,
      app_token: APP,
      master_url: masterUrl,
      master_platform_token: masterToken,
    })
    expect(JSON.stringify(row)).not.toContain(masterToken)
    expect(JSON.stringify(row)).not.toContain('_token')
  })
})

describe('GET /api/admin/databases (kind=spark)', () => {
  it('never returns the sealed payload for a spark row', async () => {
    const e = env()
    spark.queue.push({ kind: 'ok' })
    await callWorker(e, '/api/admin/databases', postJson(body(), { headers: await adminHeaders(e) }))

    const res = await callWorker(e, '/api/admin/databases', { headers: await adminHeaders(e) })
    expect(res.status).toBe(200)
    const text = await res.text()
    expect(text).not.toContain('connection_secret')
    expect(text).not.toContain('enc:v1:')
    expect(text).not.toContain(PLATFORM)
    expect(text).not.toContain(APP)
    const json = JSON.parse(text) as { results: Array<Record<string, unknown>> }
    expect(json.results[0]).toMatchObject({
      kind: 'spark',
      has_connection: true,
      has_spark_ui: false,
      has_livy: false,
      is_app_db: false,
    })
  })

  it('reports has_spark_ui: true when registered with a Spark UI publish link, without echoing it', async () => {
    const e = env()
    spark.queue.push({ kind: 'ok' })
    const uiUrl = 'https://spark-ui-4040.publish.example.dev'
    const uiToken = 'spark-ui-token-secret'
    const createRes = await callWorker(
      e,
      '/api/admin/databases',
      postJson(body({ ui_url: `${uiUrl}/?_token=${uiToken}` }), { headers: await adminHeaders(e) })
    )
    expect(createRes.status).toBe(201)

    const res = await callWorker(e, '/api/admin/databases', { headers: await adminHeaders(e) })
    expect(res.status).toBe(200)
    const text = await res.text()
    expect(text).not.toContain(uiUrl)
    expect(text).not.toContain(uiToken)
    const json = JSON.parse(text) as { results: Array<Record<string, unknown>> }
    expect(json.results[0]).toMatchObject({ kind: 'spark', has_connection: true, has_spark_ui: true })
  })

  it('reports has_livy: true when a Livy publish link is configured, and never returns it in clear', async () => {
    const e = env()
    spark.queue.push({ kind: 'ok' })
    const livyUrl = 'https://livy-dev.example.com'
    const livyToken = 'livy-secret-token'
    await callWorker(
      e,
      '/api/admin/databases',
      postJson(body({ livy_url: `${livyUrl}/?_token=${livyToken}` }), { headers: await adminHeaders(e) })
    )

    const adminRes = await callWorker(e, '/api/admin/databases', { headers: await adminHeaders(e) })
    expect(adminRes.status).toBe(200)
    const adminJson = (await adminRes.json()) as { results: Array<Record<string, unknown>> }
    expect(adminJson.results[0]).toMatchObject({ kind: 'spark', has_connection: true, has_livy: true })
    expect(JSON.stringify(adminJson)).not.toContain(livyToken)
    expect(JSON.stringify(adminJson)).not.toContain(livyUrl)

    // Member endpoint also has has_livy: true and no clear credentials
    await e.DB.prepare(
      `INSERT INTO user_database_permissions (id, user_id, database_id, permission, granted_at)
       VALUES ('p1', 'u1', ?1, 'read', 0)`
    )
      .bind(adminJson.results[0]!.id)
      .run()

    const memberRes = await callWorker(e, '/api/databases', { headers: await bearer(e, 'u1', 'member') })
    expect(memberRes.status).toBe(200)
    const memberJson = (await memberRes.json()) as Array<Record<string, unknown>>
    expect(memberJson[0]).toMatchObject({ kind: 'spark', has_livy: true })
    expect(JSON.stringify(memberJson)).not.toContain(livyToken)
    expect(JSON.stringify(memberJson)).not.toContain(livyUrl)
  })

  it('reports has_history_server: true when a History Server publish link is configured, without echoing it', async () => {
    const e = env()
    spark.queue.push({ kind: 'ok' })
    const historyUrl = 'https://history-18080.publish.example.dev'
    const historyToken = 'history-server-token-secret'
    await callWorker(
      e,
      '/api/admin/databases',
      postJson(body({ history_url: `${historyUrl}/?_token=${historyToken}` }), {
        headers: await adminHeaders(e),
      })
    )

    const res = await callWorker(e, '/api/admin/databases', { headers: await adminHeaders(e) })
    expect(res.status).toBe(200)
    const text = await res.text()
    expect(text).not.toContain(historyUrl)
    expect(text).not.toContain(historyToken)
    const json = JSON.parse(text) as { results: Array<Record<string, unknown>> }
    expect(json.results[0]).toMatchObject({
      kind: 'spark',
      has_connection: true,
      has_history_server: true,
    })
  })

  it('reports has_master_ui: true when a Master UI publish link is configured, without echoing it', async () => {
    const e = env()
    spark.queue.push({ kind: 'ok' })
    const masterUrl = 'https://master-8081.publish.example.dev'
    const masterToken = 'master-server-token-secret'
    await callWorker(
      e,
      '/api/admin/databases',
      postJson(body({ master_ui_url: `${masterUrl}/?_token=${masterToken}` }), {
        headers: await adminHeaders(e),
      })
    )

    const res = await callWorker(e, '/api/admin/databases', { headers: await adminHeaders(e) })
    expect(res.status).toBe(200)
    const text = await res.text()
    expect(text).not.toContain(masterUrl)
    expect(text).not.toContain(masterToken)
    const json = JSON.parse(text) as { results: Array<Record<string, unknown>> }
    expect(json.results[0]).toMatchObject({
      kind: 'spark',
      has_connection: true,
      has_master_ui: true,
    })
  })
})

describe('PATCH /api/admin/databases/:id (kind=spark)', () => {
  async function seed(e: Env): Promise<string> {
    const sealed = await sealSecret(e, JSON.stringify({ url: URL, platform_token: PLATFORM, app_token: APP }))
    await e.DB.prepare(
      `INSERT INTO d1_databases (id, name, binding_name, cf_database_id, kind, connection_secret, is_active, created_at)
       VALUES ('sp1', 'spark', 'spark:sp1', NULL, 'spark', ?1, 1, 0)`
    )
      .bind(sealed)
      .run()
    return 'sp1'
  }

  it('re-tests every field before replacing the sealed payload', async () => {
    const e = env()
    const id = await seed(e)
    spark.queue.push({ kind: 'ok' })
    const res = await callWorker(e, `/api/admin/databases/${id}`, {
      ...postJson(
        { connection_url: `https://${HOST}/spark/?_token=new-platform`, app_token: 'new-app' },
        { headers: await adminHeaders(e) }
      ),
      method: 'PATCH',
    })
    expect(res.status).toBe(200)
    // Re-saving re-proves the connection in the admin's own session, and the session stays out of the
    // sealed payload (it belongs to the request, not to the registration)
    expect(spark.calls).toEqual([
      { url: `${URL}/spark`, platform: 'new-platform', app: 'new-app', session: await sparkSessionKey('a1', null) },
    ])
    const sealed = (await listRows(e))[0]!.connection_secret as string
    expect(JSON.parse(await openSecret(e, sealed))).toEqual({
      url: `${URL}/spark`,
      platform_token: 'new-platform',
      app_token: 'new-app',
    })
  })

  it('keeps the stored payload when the new registration fails its test', async () => {
    const e = env()
    const id = await seed(e)
    const before = (await listRows(e))[0]!.connection_secret
    spark.queue.push({ kind: 'fail', message: 'Access denied', code: 'spark_publish_token', errorKind: 'auth' })
    const res = await callWorker(e, `/api/admin/databases/${id}`, {
      ...postJson(body({ app_token: 'other' }), { headers: await adminHeaders(e) }),
      method: 'PATCH',
    })
    expect(res.status).toBe(400)
    expect((await listRows(e))[0]!.connection_secret).toBe(before)
  })

  it('renames a spark row without asking for the tokens again', async () => {
    const e = env()
    const id = await seed(e)
    const res = await callWorker(e, `/api/admin/databases/${id}`, {
      ...postJson({ name: 'Renamed' }, { headers: await adminHeaders(e) }),
      method: 'PATCH',
    })
    expect(res.status).toBe(200)
    expect((await listRows(e))[0]!.name).toBe('Renamed')
    expect(spark.calls).toEqual([])
  })

  it('refuses a Cloudflare link on a spark row', async () => {
    const e = env()
    const id = await seed(e)
    const res = await callWorker(e, `/api/admin/databases/${id}`, {
      ...postJson({ cf_database_id: '22222222-2222-4222-8222-222222222222' }, { headers: await adminHeaders(e) }),
      method: 'PATCH',
    })
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: string }).error).toContain('A SparkSQL database')
  })

  it('allows updating the Spark UI publish link via PATCH on a spark row and reflects in has_spark_ui', async () => {
    const e = env()
    const id = await seed(e)
    const uiUrl = 'https://spark-ui-4040.publish.example.dev'
    const uiToken = 'spark-ui-token-secret'

    // Add the Spark UI publish link
    const patchRes = await callWorker(e, `/api/admin/databases/${id}`, {
      ...postJson({ ui_url: `${uiUrl}/?_token=${uiToken}` }, { headers: await adminHeaders(e) }),
      method: 'PATCH',
    })
    expect(patchRes.status).toBe(200)
    const patchJson = (await patchRes.json()) as { database: Record<string, unknown> }
    expect(patchJson.database).toMatchObject({ has_spark_ui: true })

    // Stored secret includes the split UI fields
    const row = (await listRows(e))[0]!
    const unsealed = JSON.parse(await openSecret(e, row.connection_secret as string)) as Record<string, unknown>
    expect(unsealed.ui_url).toBe(uiUrl)
    expect(unsealed.ui_platform_token).toBe(uiToken)

    // Re-clearing the Spark UI publish link
    const clearRes = await callWorker(e, `/api/admin/databases/${id}`, {
      ...postJson({ ui_url: '' }, { headers: await adminHeaders(e) }),
      method: 'PATCH',
    })
    expect(clearRes.status).toBe(200)
    const clearJson = (await clearRes.json()) as { database: Record<string, unknown> }
    expect(clearJson.database).toMatchObject({ has_spark_ui: false })
  })

  it('refuses a Spark UI publish link without a token on PATCH', async () => {
    const e = env()
    const id = await seed(e)
    const res = await callWorker(e, `/api/admin/databases/${id}`, {
      ...postJson({ ui_url: 'https://spark-ui.dev' }, { headers: await adminHeaders(e) }),
      method: 'PATCH',
    })
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: string }).error).toContain('_token')
  })

  it('still accepts the legacy two-field Spark UI shape on PATCH during the migration', async () => {
    const e = env()
    const id = await seed(e)
    const uiUrl = 'https://spark-ui-4040.publish.example.dev'
    const uiToken = 'spark-ui-token-secret'
    const res = await callWorker(e, `/api/admin/databases/${id}`, {
      ...postJson({ ui_url: uiUrl, ui_platform_token: uiToken }, { headers: await adminHeaders(e) }),
      method: 'PATCH',
    })
    expect(res.status).toBe(200)
    const json = (await res.json()) as { database: Record<string, unknown> }
    expect(json.database).toMatchObject({ has_spark_ui: true })

    const unsealed = JSON.parse(await openSecret(e, (await listRows(e))[0]!.connection_secret as string))
    expect(unsealed.ui_url).toBe(uiUrl)
    expect(unsealed.ui_platform_token).toBe(uiToken)
  })

  it('replaces the Spark UI publish link when connection_url and ui_url arrive in the same PATCH', async () => {
    const e = env()
    // Seed with an existing Spark UI pair so the connection_url branch would backfill the old token
    // if it treated ui_url as the legacy two-field shape.
    const sealed = await sealSecret(
      e,
      JSON.stringify({
        url: URL,
        platform_token: PLATFORM,
        app_token: APP,
        ui_url: 'https://old-ui.publish.example.dev',
        ui_platform_token: 'old-ui-token',
      })
    )
    await e.DB.prepare(
      `INSERT INTO d1_databases (id, name, binding_name, cf_database_id, kind, connection_secret, is_active, created_at)
       VALUES ('sp_ui', 'spark', 'spark:sp_ui', NULL, 'spark', ?1, 1, 0)`
    )
      .bind(sealed)
      .run()

    spark.queue.push({ kind: 'ok' })
    const newUiUrl = 'https://new-ui.publish.example.dev'
    const newUiToken = 'new-ui-token'
    const res = await callWorker(e, '/api/admin/databases/sp_ui', {
      ...postJson(
        {
          connection_url: `https://${HOST}/spark/?_token=new-platform`,
          app_token: 'new-app',
          ui_url: `${newUiUrl}/?_token=${newUiToken}`,
        },
        { headers: await adminHeaders(e) }
      ),
      method: 'PATCH',
    })
    expect(res.status).toBe(200)

    const unsealed = JSON.parse(await openSecret(e, (await listRows(e))[0]!.connection_secret as string))
    expect(unsealed).toMatchObject({
      url: `${URL}/spark`,
      platform_token: 'new-platform',
      app_token: 'new-app',
      ui_url: newUiUrl,
      ui_platform_token: newUiToken,
    })
    expect(unsealed.ui_platform_token).not.toBe('old-ui-token')
  })

  it('updates the Livy publish link on an existing spark row without re-testing or re-entering connection_url', async () => {
    const e = env()
    const id = await seed(e)
    const res = await callWorker(e, `/api/admin/databases/${id}`, {
      ...postJson(
        { livy_url: 'https://livy-target.example.dev?_token=livy-tok-123' },
        { headers: await adminHeaders(e) }
      ),
      method: 'PATCH',
    })
    expect(res.status).toBe(200)
    const json = (await res.json()) as { database: Record<string, unknown> }
    expect(json.database).toMatchObject({ has_livy: true })
    expect(spark.calls).toEqual([]) // Did not invoke Spark health check

    const sealed = (await listRows(e))[0]!.connection_secret as string
    expect(JSON.parse(await openSecret(e, sealed))).toMatchObject({
      url: URL,
      platform_token: PLATFORM,
      app_token: APP,
      livy_url: 'https://livy-target.example.dev',
      livy_platform_token: 'livy-tok-123',
    })
  })

  it('clears the Livy publish link when set to empty string', async () => {
    const e = env()
    const sealed = await sealSecret(
      e,
      JSON.stringify({
        url: URL,
        platform_token: PLATFORM,
        app_token: APP,
        livy_url: 'https://livy.example.dev',
        livy_platform_token: 'tok',
      })
    )
    await e.DB.prepare(
      `INSERT INTO d1_databases (id, name, binding_name, cf_database_id, kind, connection_secret, is_active, created_at)
       VALUES ('sp2', 'spark2', 'spark:sp2', NULL, 'spark', ?1, 1, 0)`
    )
      .bind(sealed)
      .run()

    const res = await callWorker(e, '/api/admin/databases/sp2', {
      ...postJson({ livy_url: '' }, { headers: await adminHeaders(e) }),
      method: 'PATCH',
    })
    expect(res.status).toBe(200)
    const json = (await res.json()) as { database: Record<string, unknown> }
    expect(json.database).toMatchObject({ has_livy: false })

    const unsealed = JSON.parse(await openSecret(e, (await listRows(e))[0]!.connection_secret as string))
    expect(unsealed.livy_url).toBeUndefined()
    expect(unsealed.livy_platform_token).toBeUndefined()
  })

  it('updates the History Server publish link on an existing spark row without re-testing or re-entering connection_url', async () => {
    const e = env()
    const id = await seed(e)
    const res = await callWorker(e, `/api/admin/databases/${id}`, {
      ...postJson(
        {
          history_url: 'https://history-18080.publish.example.dev?_token=history-tok-123',
        },
        { headers: await adminHeaders(e) }
      ),
      method: 'PATCH',
    })
    expect(res.status).toBe(200)
    const json = (await res.json()) as { database: Record<string, unknown> }
    expect(json.database).toMatchObject({ has_history_server: true })
    expect(spark.calls).toEqual([]) // Did not invoke Spark health check

    const sealed = (await listRows(e))[0]!.connection_secret as string
    expect(JSON.parse(await openSecret(e, sealed))).toMatchObject({
      url: URL,
      platform_token: PLATFORM,
      app_token: APP,
      history_url: 'https://history-18080.publish.example.dev',
      history_platform_token: 'history-tok-123',
    })
  })

  it('clears the History Server publish link when set to empty string', async () => {
    const e = env()
    const sealed = await sealSecret(
      e,
      JSON.stringify({
        url: URL,
        platform_token: PLATFORM,
        app_token: APP,
        history_url: 'https://history.example.dev',
        history_platform_token: 'tok',
      })
    )
    await e.DB.prepare(
      `INSERT INTO d1_databases (id, name, binding_name, cf_database_id, kind, connection_secret, is_active, created_at)
       VALUES ('sp3', 'spark3', 'spark:sp3', NULL, 'spark', ?1, 1, 0)`
    )
      .bind(sealed)
      .run()

    const res = await callWorker(e, '/api/admin/databases/sp3', {
      ...postJson({ history_url: '' }, { headers: await adminHeaders(e) }),
      method: 'PATCH',
    })
    expect(res.status).toBe(200)
    const json = (await res.json()) as { database: Record<string, unknown> }
    expect(json.database).toMatchObject({ has_history_server: false })

    const unsealed = JSON.parse(await openSecret(e, (await listRows(e))[0]!.connection_secret as string))
    expect(unsealed.history_url).toBeUndefined()
    expect(unsealed.history_platform_token).toBeUndefined()
  })

  it('rejects a History Server publish link without a token in PATCH with 400', async () => {
    const e = env()
    const id = await seed(e)
    const res = await callWorker(e, `/api/admin/databases/${id}`, {
      ...postJson({ history_url: 'https://history.example.dev' }, { headers: await adminHeaders(e) }),
      method: 'PATCH',
    })
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: string }).error).toContain('_token')
  })

  it('rejects a Livy publish link without a token in PATCH with 400', async () => {
    const e = env()
    const id = await seed(e)
    const res = await callWorker(e, `/api/admin/databases/${id}`, {
      ...postJson({ livy_url: 'https://livy.example.dev' }, { headers: await adminHeaders(e) }),
      method: 'PATCH',
    })
    expect(res.status).toBe(400)
  })

  it('rejects Livy fields on POST for non-spark targets with 400', async () => {
    const e = env()
    const res = await callWorker(
      e,
      '/api/admin/databases',
      postJson(
        {
          kind: 'postgres',
          name: 'pg-test',
          connection_url: 'postgres://u:p@localhost:5432/db',
          livy_url: 'https://livy.example.dev',
          livy_platform_token: 'tok',
        },
        { headers: await adminHeaders(e) }
      )
    )
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: string }).error).toContain(
      'Livy configuration is only available for Spark databases'
    )
  })

  it('rejects Livy fields on PATCH for non-spark targets with 400', async () => {
    const e = env()
    await e.DB.prepare(
      `INSERT INTO d1_databases (id, name, binding_name, cf_database_id, kind, connection_secret, is_active, created_at)
       VALUES ('pg1', 'pg-test', 'pg:pg1', NULL, 'postgres', NULL, 1, 0)`
    ).run()
    const res = await callWorker(e, '/api/admin/databases/pg1', {
      ...postJson(
        { livy_url: 'https://livy.example.dev', livy_platform_token: 'tok' },
        { headers: await adminHeaders(e) }
      ),
      method: 'PATCH',
    })
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: string }).error).toContain(
      'Livy configuration is only available for Spark databases'
    )
  })

  it('rejects History Server fields on POST for non-spark targets with 400', async () => {
    const e = env()
    const res = await callWorker(
      e,
      '/api/admin/databases',
      postJson(
        {
          kind: 'postgres',
          name: 'pg-test',
          connection_url: 'postgres://u:p@localhost:5432/db',
          history_url: 'https://history.example.dev',
          history_platform_token: 'tok',
        },
        { headers: await adminHeaders(e) }
      )
    )
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: string }).error).toContain(
      'History Server is only available for Spark databases'
    )
  })

  it('rejects History Server fields on PATCH for non-spark targets with 400', async () => {
    const e = env()
    await e.DB.prepare(
      `INSERT INTO d1_databases (id, name, binding_name, cf_database_id, kind, connection_secret, is_active, created_at)
       VALUES ('pg2', 'pg-test', 'pg:pg2', NULL, 'postgres', NULL, 1, 0)`
    ).run()
    const res = await callWorker(e, '/api/admin/databases/pg2', {
      ...postJson(
        { history_url: 'https://history.example.dev', history_platform_token: 'tok' },
        { headers: await adminHeaders(e) }
      ),
      method: 'PATCH',
    })
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: string }).error).toContain(
      'History Server is only available for Spark databases'
    )
  })

  it('updates Worker UI fields on an existing spark row without re-testing or re-entering connection_url', async () => {
    const e = env()
    const id = await seed(e)
    const workerUrl = 'https://worker-8082.publish.example.dev'
    const workerToken = 'worker-tok-123'
    const res = await callWorker(e, `/api/admin/databases/${id}`, {
      ...postJson({ worker_ui_url: `${workerUrl}/?_token=${workerToken}` }, { headers: await adminHeaders(e) }),
      method: 'PATCH',
    })
    expect(res.status).toBe(200)
    const json = (await res.json()) as { database: Record<string, unknown> }
    expect(json.database).toMatchObject({ has_worker_ui: true })
    expect(spark.calls).toEqual([]) // Did not invoke Spark health check

    const sealed = (await listRows(e))[0]!.connection_secret as string
    expect(JSON.parse(await openSecret(e, sealed))).toMatchObject({
      url: URL,
      platform_token: PLATFORM,
      app_token: APP,
      worker_url: workerUrl,
      worker_platform_token: workerToken,
    })
  })

  it('clears Worker UI fields when worker_ui_url is set to empty string', async () => {
    const e = env()
    const sealed = await sealSecret(
      e,
      JSON.stringify({
        url: URL,
        platform_token: PLATFORM,
        app_token: APP,
        worker_url: 'https://worker-8082.publish.example.dev',
        worker_platform_token: 'tok',
      })
    )
    await e.DB.prepare(
      `INSERT INTO d1_databases (id, name, binding_name, cf_database_id, kind, connection_secret, is_active, created_at)
       VALUES ('sp4', 'spark4', 'spark:sp4', NULL, 'spark', ?1, 1, 0)`
    )
      .bind(sealed)
      .run()

    const res = await callWorker(e, '/api/admin/databases/sp4', {
      ...postJson({ worker_ui_url: '' }, { headers: await adminHeaders(e) }),
      method: 'PATCH',
    })
    expect(res.status).toBe(200)
    const json = (await res.json()) as { database: Record<string, unknown> }
    expect(json.database).toMatchObject({ has_worker_ui: false })

    const unsealed = JSON.parse(await openSecret(e, (await listRows(e))[0]!.connection_secret as string))
    expect(unsealed.worker_url).toBeUndefined()
    expect(unsealed.worker_platform_token).toBeUndefined()
  })

  it('rejects Worker UI fields on PATCH for non-spark targets with 400', async () => {
    const e = env()
    await e.DB.prepare(
      `INSERT INTO d1_databases (id, name, binding_name, cf_database_id, kind, connection_secret, is_active, created_at)
       VALUES ('pg3', 'pg-test', 'pg:pg3', NULL, 'postgres', NULL, 1, 0)`
    ).run()
    const res = await callWorker(e, '/api/admin/databases/pg3', {
      ...postJson({ worker_ui_url: 'https://worker.example.dev?_token=tok' }, { headers: await adminHeaders(e) }),
      method: 'PATCH',
    })
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: string }).error).toContain('Worker UI is only available for Spark databases')
  })

  it('updates the Master UI publish link on an existing spark row without re-testing or re-entering connection_url', async () => {
    const e = env()
    const id = await seed(e)
    const masterUrl = 'https://master-8081.publish.example.dev'
    const masterToken = 'master-tok-123'
    const res = await callWorker(e, `/api/admin/databases/${id}`, {
      ...postJson({ master_ui_url: `${masterUrl}/?_token=${masterToken}` }, { headers: await adminHeaders(e) }),
      method: 'PATCH',
    })
    expect(res.status).toBe(200)
    const json = (await res.json()) as { database: Record<string, unknown> }
    expect(json.database).toMatchObject({ has_master_ui: true })
    expect(spark.calls).toEqual([]) // Did not invoke Spark health check

    const sealed = (await listRows(e))[0]!.connection_secret as string
    expect(JSON.parse(await openSecret(e, sealed))).toMatchObject({
      url: URL,
      platform_token: PLATFORM,
      app_token: APP,
      master_url: masterUrl,
      master_platform_token: masterToken,
    })
  })

  it('clears the Master UI publish link when master_ui_url is set to empty string', async () => {
    const e = env()
    const sealed = await sealSecret(
      e,
      JSON.stringify({
        url: URL,
        platform_token: PLATFORM,
        app_token: APP,
        master_url: 'https://master-8081.publish.example.dev',
        master_platform_token: 'tok',
      })
    )
    await e.DB.prepare(
      `INSERT INTO d1_databases (id, name, binding_name, cf_database_id, kind, connection_secret, is_active, created_at)
       VALUES ('sp5', 'spark5', 'spark:sp5', NULL, 'spark', ?1, 1, 0)`
    )
      .bind(sealed)
      .run()

    const res = await callWorker(e, '/api/admin/databases/sp5', {
      ...postJson({ master_ui_url: '' }, { headers: await adminHeaders(e) }),
      method: 'PATCH',
    })
    expect(res.status).toBe(200)
    const json = (await res.json()) as { database: Record<string, unknown> }
    expect(json.database).toMatchObject({ has_master_ui: false })

    const unsealed = JSON.parse(await openSecret(e, (await listRows(e))[0]!.connection_secret as string))
    expect(unsealed.master_url).toBeUndefined()
    expect(unsealed.master_platform_token).toBeUndefined()
  })

  it('rejects Master UI fields on PATCH for non-spark targets with 400', async () => {
    const e = env()
    await e.DB.prepare(
      `INSERT INTO d1_databases (id, name, binding_name, cf_database_id, kind, connection_secret, is_active, created_at)
       VALUES ('pg4', 'pg-test', 'pg:pg4', NULL, 'postgres', NULL, 1, 0)`
    ).run()
    const res = await callWorker(e, '/api/admin/databases/pg4', {
      ...postJson({ master_ui_url: 'https://master.example.dev?_token=tok' }, { headers: await adminHeaders(e) }),
      method: 'PATCH',
    })
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: string }).error).toContain('Master UI is only available for Spark databases')
  })
})

describe('DELETE /api/admin/databases/:id', () => {
  it('cleans up livy_batches rows when a database is deleted', async () => {
    const e = env()
    await e.DB.prepare(
      `INSERT INTO d1_databases (id, name, binding_name, cf_database_id, kind, connection_secret, is_active, created_at)
       VALUES ('sp1', 'Spark 1', 'spark:sp1', NULL, 'spark', NULL, 1, 0),
              ('sp2', 'Spark 2', 'spark:sp2', NULL, 'spark', NULL, 1, 0)`
    ).run()

    await e.DB.prepare(
      `INSERT INTO livy_batches (id, database_id, batch_id, user_id, file, class_name, created_at, status)
       VALUES ('b1', 'sp1', 1, 'u1', 'hdfs:///app1.jar', NULL, 1000, 'running'),
              ('b2', 'sp1', 2, 'u1', 'hdfs:///app2.jar', NULL, 2000, 'success'),
              ('b3', 'sp2', 1, 'u1', 'hdfs:///app3.jar', NULL, 3000, 'running')`
    ).run()

    const res = await callWorker(e, '/api/admin/databases/sp1', {
      method: 'DELETE',
      headers: await adminHeaders(e),
    })
    expect(res.status).toBe(200)

    const sp1Batches = await e.DB.prepare('SELECT * FROM livy_batches WHERE database_id = ?1').bind('sp1').all()
    expect(sp1Batches.results).toHaveLength(0)

    const sp2Batches = await e.DB.prepare('SELECT * FROM livy_batches WHERE database_id = ?1').bind('sp2').all()
    expect(sp2Batches.results).toHaveLength(1)
  })
})
