import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getMigrations } from '../../lib/migrations'
import { sealSecret } from '../../lib/secrets'
import type { Env } from '../../types'
import { rewriteWorkerLocation, rewriteWorkerUrl } from '../spark-worker'
import { bearer, callWorker, fakeEnv, postJson } from './fakes'
import { sqliteD1 } from './sqlite-d1'

const WORKER_URL = 'https://worker-8082.publish.example.dev'
const WORKER_TOKEN = 'worker-platform-token-secret'

function env(): Env {
  const app = sqliteD1()
  for (const migration of getMigrations({ TABLE_PREFIX: '' })) app.sqlite.exec(migration.sql)
  app.sqlite.exec(
    `INSERT INTO users (id, email, name, role, created_at, updated_at)
       VALUES ('a1', 'admin@example.com', 'Admin', 'admin', 0, 0),
              ('u1', 'member@example.com', 'Member', 'member', 0, 0),
              ('u2', 'stranger@example.com', 'Stranger', 'member', 0, 0)`
  )
  return fakeEnv({ DB: app.db })
}

async function seedSparkDatabase(
  e: Env,
  opts: { id?: string; withWorker?: boolean; kind?: string } = {}
): Promise<string> {
  const id = opts.id ?? 'sp1'
  const kind = opts.kind ?? 'spark'
  const payload: Record<string, unknown> = {
    url: 'https://spark-8080.publish.example.dev',
    platform_token: 'p-token',
    app_token: 'a-token',
  }
  if (opts.withWorker !== false) {
    payload.worker_url = WORKER_URL
    payload.worker_platform_token = WORKER_TOKEN
  }
  const sealed = await sealSecret(e, JSON.stringify(payload))
  await e.DB.prepare(
    `INSERT INTO d1_databases (id, name, binding_name, cf_database_id, kind, connection_secret, is_active, created_at)
     VALUES (?1, ?2, ?3, NULL, ?4, ?5, 1, 0)`
  )
    .bind(id, `db-${id}`, `spark:${id}`, kind, sealed)
    .run()
  return id
}

async function grantPermission(e: Env, userId: string, databaseId: string, permission = 'read'): Promise<void> {
  await e.DB.prepare(
    `INSERT INTO user_database_permissions (id, user_id, database_id, permission, granted_at)
     VALUES (?1, ?2, ?3, ?4, 0)`
  )
    .bind(`p-${userId}-${databaseId}`, userId, databaseId, permission)
    .run()
}

describe('/spark-worker access control', () => {
  let fetchMock: ReturnType<typeof vi.fn>
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    fetchMock = vi.fn()
    globalThis.fetch = fetchMock as unknown as typeof fetch
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  it('blocks unauthenticated visits with 401', async () => {
    const e = env()
    const res = await callWorker(e, '/spark-worker/')
    expect(res.status).toBe(401)
    expect(await res.json()).toEqual({ error: 'Unauthorized' })
  })

  it('rejects /spark-worker/?db=missing with 404', async () => {
    const e = env()
    const headers = await bearer(e, 'a1', 'admin')
    const res = await callWorker(e, '/spark-worker/?db=nonexistent', { headers })
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: 'Database not found' })
  })

  it('rejects non-spark databases with 404', async () => {
    const e = env()
    await seedSparkDatabase(e, { id: 'pg1', kind: 'postgres' })
    const headers = await bearer(e, 'a1', 'admin')
    const res = await callWorker(e, '/spark-worker/?db=pg1', { headers })
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: 'Database is not a Spark database' })
  })

  it('rejects spark databases without Worker UI configured with 404', async () => {
    const e = env()
    await seedSparkDatabase(e, { id: 'sp_no_worker', withWorker: false })
    const headers = await bearer(e, 'a1', 'admin')
    const res = await callWorker(e, '/spark-worker/?db=sp_no_worker', { headers })
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: 'Worker UI not configured' })
  })

  it('rejects users without permission with 403', async () => {
    const e = env()
    await seedSparkDatabase(e, { id: 'sp1' })
    const headers = await bearer(e, 'u2', 'member')
    const res = await callWorker(e, '/spark-worker/?db=sp1', { headers })
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ error: 'Forbidden' })
  })

  it('first hit (?db=<id>) sets a signed HttpOnly cookie and 302 redirects to the same path without db', async () => {
    const e = env()
    await seedSparkDatabase(e, { id: 'sp1' })
    await grantPermission(e, 'u1', 'sp1', 'read')

    const headers = await bearer(e, 'u1', 'member')
    const res = await callWorker(e, '/spark-worker/logPage/?db=sp1&appId=app-1&logType=stdout', { headers })
    expect(res.status).toBe(302)
    expect(res.headers.get('Location')).toBe('/spark-worker/logPage/?appId=app-1&logType=stdout')

    const setCookie = res.headers.get('Set-Cookie') ?? ''
    expect(setCookie).toContain('spark_worker_session=')
    expect(setCookie).toContain('HttpOnly')
    expect(setCookie).toContain('Path=/spark-worker')
    expect(setCookie).toContain('SameSite=Lax')
  })

  it('serves /spark-worker with the relaxed inline-script CSP', async () => {
    const e = env()
    const res = await callWorker(e, '/spark-worker/')
    expect(res.status).toBe(401)
    const csp = res.headers.get('Content-Security-Policy') ?? ''
    expect(csp).toContain("script-src 'self' 'unsafe-inline' 'unsafe-eval'")
  })

  it('POST /api/auth/logout clears the spark_worker_session cookie', async () => {
    const e = env()
    const res = await callWorker(e, '/api/auth/logout', { method: 'POST' })
    expect(res.status).toBe(200)
    const setCookie = res.headers.get('Set-Cookie') ?? ''
    expect(setCookie).toContain('spark_worker_session=;')
    expect(setCookie).toContain('Max-Age=0')
    expect(setCookie).toContain('Path=/spark-worker')
  })
})

describe('POST /api/spark-worker/session', () => {
  let fetchMock: ReturnType<typeof vi.fn>
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    fetchMock = vi.fn()
    globalThis.fetch = fetchMock as unknown as typeof fetch
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  it('allows admin to create session and sets signed HttpOnly cookie with 204', async () => {
    const e = env()
    await seedSparkDatabase(e, { id: 'sp1' })
    const headers = await bearer(e, 'a1', 'admin')
    const res = await callWorker(e, '/api/spark-worker/session', postJson({ db: 'sp1' }, { headers }))
    expect(res.status).toBe(204)
    expect(await res.text()).toBe('')

    const setCookie = res.headers.get('Set-Cookie') ?? ''
    expect(setCookie).toContain('spark_worker_session=')
    expect(setCookie).toContain('HttpOnly')
    expect(setCookie).toContain('Path=/spark-worker')
    expect(setCookie).toContain('Max-Age=86400')
    expect(setCookie).toContain('spark_master_session=')
  })

  it('allows member with read permission to create session with 204', async () => {
    const e = env()
    await seedSparkDatabase(e, { id: 'sp1' })
    await grantPermission(e, 'u1', 'sp1', 'read')

    const headers = await bearer(e, 'u1', 'member')
    const res = await callWorker(e, '/api/spark-worker/session', postJson({ db: 'sp1' }, { headers }))
    expect(res.status).toBe(204)
    expect(res.headers.get('Set-Cookie')).toContain('spark_worker_session=')
  })
})

describe('/spark-worker proxying with signed cookie', () => {
  let fetchMock: ReturnType<typeof vi.fn>
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    fetchMock = vi.fn()
    globalThis.fetch = fetchMock as unknown as typeof fetch
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  async function setupSession(e: Env, userId = 'u1', role: 'admin' | 'member' = 'member'): Promise<string> {
    await seedSparkDatabase(e, { id: 'sp1' })
    if (role !== 'admin') await grantPermission(e, userId, 'sp1', 'read')
    const headers = await bearer(e, userId, role)
    const res = await callWorker(e, '/spark-worker/?db=sp1', { headers })
    const cookieHeader = res.headers.get('Set-Cookie') ?? ''
    const match = cookieHeader.match(/spark_worker_session=([^;]+)/)
    expect(match).not.toBeNull()
    return match![1]!
  }

  it('proxies /spark-worker/ to upstream root with the Worker UI platform token', async () => {
    const e = env()
    const cookie = await setupSession(e)

    fetchMock.mockResolvedValueOnce(
      new Response('<html>Worker Home</html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      })
    )

    const res = await callWorker(e, '/spark-worker/', {
      headers: { Cookie: `spark_worker_session=${cookie}` },
    })
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('<html>Worker Home</html>')

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [calledUrl, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(calledUrl).toBe(`${WORKER_URL}/`)
    const headers = new Headers(init.headers)
    expect(headers.get('Authorization')).toBe(`Bearer ${WORKER_TOKEN}`)
  })

  it('forwards /spark-worker/logPage/?appId=… to upstream /logPage/?appId=…', async () => {
    const e = env()
    const cookie = await setupSession(e)

    fetchMock.mockResolvedValueOnce(
      new Response('<html>Log page</html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      })
    )

    const res = await callWorker(e, '/spark-worker/logPage/?appId=app-1&executorId=0&logType=stdout', {
      headers: { Cookie: `spark_worker_session=${cookie}` },
    })
    expect(res.status).toBe(200)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [calledUrl] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(calledUrl).toBe(`${WORKER_URL}/logPage/?appId=app-1&executorId=0&logType=stdout`)
  })

  it('proxies static assets and passes through Content-Type', async () => {
    const e = env()
    const cookie = await setupSession(e)

    fetchMock.mockResolvedValueOnce(
      new Response(new Uint8Array([1, 2, 3, 4]), {
        status: 200,
        headers: { 'Content-Type': 'image/png' },
      })
    )

    const res = await callWorker(e, '/spark-worker/static/spark-logo.png', {
      headers: { Cookie: `spark_worker_session=${cookie}` },
    })
    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Type')).toBe('image/png')
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4]))
  })

  it('rewrites relative and absolute Location headers back into /spark-worker prefix', async () => {
    const e = env()
    const cookie = await setupSession(e)

    fetchMock.mockResolvedValueOnce(new Response(null, { status: 302, headers: { Location: '/logPage/?appId=app-1' } }))
    const res1 = await callWorker(e, '/spark-worker/', {
      headers: { Cookie: `spark_worker_session=${cookie}` },
    })
    expect(res1.status).toBe(302)
    expect(res1.headers.get('Location')).toBe('/spark-worker/logPage/?appId=app-1')

    fetchMock.mockResolvedValueOnce(
      new Response(null, { status: 302, headers: { Location: `${WORKER_URL}/logPage/?appId=app-2` } })
    )
    const res2 = await callWorker(e, '/spark-worker/logPage/', {
      headers: { Cookie: `spark_worker_session=${cookie}` },
    })
    expect(res2.status).toBe(302)
    expect(res2.headers.get('Location')).toBe('/spark-worker/logPage/?appId=app-2')
    expect(res2.headers.get('Location')).not.toContain(WORKER_URL)
  })

  it('rewrites HTML resource paths into /spark-worker prefix', async () => {
    const e = env()
    const cookie = await setupSession(e)

    const upstreamHtml = `
      <!DOCTYPE html>
      <html>
        <head>
          <link rel="stylesheet" href="/static/bootstrap.min.css">
          <script src="/static/webui.js"></script>
        </head>
        <body>
          <a href="/logPage/?appId=app-1&logType=stdout">stdout</a>
          <img src="/static/spark-logo.svg">
        </body>
      </html>
    `
    fetchMock.mockResolvedValueOnce(
      new Response(upstreamHtml, {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      })
    )

    const res = await callWorker(e, '/spark-worker/', {
      headers: { Cookie: `spark_worker_session=${cookie}` },
    })
    expect(res.status).toBe(200)
    const body = await res.text()
    expect(body).toContain('href="/spark-worker/static/bootstrap.min.css"')
    expect(body).toContain('src="/spark-worker/static/webui.js"')
    expect(body).toContain('href="/spark-worker/logPage/?appId=app-1&logType=stdout"')
    expect(body).toContain('src="/spark-worker/static/spark-logo.svg"')
    expect(body).not.toContain('/spark-worker/spark-worker')
  })

  it('sanitizes upstream Worker UI URL in JSON responses to prevent leak', async () => {
    const e = env()
    const cookie = await setupSession(e)

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ log_link: `${WORKER_URL}/logPage/?appId=app-1` }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    )

    const res = await callWorker(e, '/spark-worker/json/', {
      headers: { Cookie: `spark_worker_session=${cookie}` },
    })
    expect(res.status).toBe(200)
    const json = await res.json()
    expect(json).toEqual({ log_link: '/spark-worker/logPage/?appId=app-1' })
    expect(JSON.stringify(json)).not.toContain(WORKER_URL)
  })

  it('returns 502 when upstream Worker UI is unreachable, without leaking tokens', async () => {
    const e = env()
    const cookie = await setupSession(e)

    fetchMock.mockRejectedValueOnce(new Error('Connection refused'))

    const res = await callWorker(e, '/spark-worker/logPage/', {
      headers: { Cookie: `spark_worker_session=${cookie}` },
    })
    expect(res.status).toBe(502)
    const json = (await res.json()) as { error: string }
    expect(json.error).toBe('Worker UI service unreachable')
    expect(JSON.stringify(json)).not.toContain(WORKER_URL)
    expect(JSON.stringify(json)).not.toContain(WORKER_TOKEN)
  })

  it('forwards X-Forwarded-Context and X-Forwarded-Prefix to upstream', async () => {
    const e = env()
    const cookie = await setupSession(e)

    fetchMock.mockResolvedValueOnce(
      new Response('<div>Content</div>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      })
    )

    const res = await callWorker(e, '/spark-worker/logPage/', {
      headers: { Cookie: `spark_worker_session=${cookie}` },
    })
    expect(res.status).toBe(200)
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    const headers = new Headers(init.headers)
    expect(headers.get('X-Forwarded-Context')).toBe('/spark-worker')
    expect(headers.get('X-Forwarded-Prefix')).toBe('/spark-worker')
  })

  it('a Spark UI session bootstrap also establishes the Worker UI session cookie, so a bare executor-log link is authenticated', async () => {
    const e = env()
    const sealed = await sealSecret(
      e,
      JSON.stringify({
        url: 'https://spark-8080.publish.example.dev',
        platform_token: 'p-token',
        app_token: 'a-token',
        ui_url: 'https://spark-ui-4040.publish.example.dev',
        ui_platform_token: 'ui-token',
        worker_url: WORKER_URL,
        worker_platform_token: WORKER_TOKEN,
      })
    )
    await e.DB.prepare(
      `INSERT INTO d1_databases (id, name, binding_name, cf_database_id, kind, connection_secret, is_active, created_at)
       VALUES ('sp1', 'spark', 'spark:sp1', NULL, 'spark', ?1, 1, 0)`
    )
      .bind(sealed)
      .run()
    await grantPermission(e, 'u1', 'sp1', 'read')

    // The Spark UI menu link bootstraps the Spark UI session; the same response must also mint the
    // Worker UI session cookie so a later <a href="/spark-worker/logPage/..."> click carries a
    // credential on that bare navigation (no ?db=, no Authorization header).
    const headers = await bearer(e, 'u1', 'member')
    const sessionRes = await callWorker(e, '/api/spark-ui/session', postJson({ db: 'sp1' }, { headers }))
    expect(sessionRes.status).toBe(204)
    const setCookie = sessionRes.headers.get('Set-Cookie') ?? ''
    expect(setCookie).toContain('spark_ui_session=')
    expect(setCookie).toContain('spark_worker_session=')
    const match = setCookie.match(/spark_worker_session=([^;]+)/)
    expect(match).not.toBeNull()
    const workerCookie = match![1]!

    fetchMock.mockResolvedValueOnce(
      new Response('<html>Log page</html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      })
    )

    const res = await callWorker(e, '/spark-worker/logPage/?appId=app-1&executorId=0&logType=stdout', {
      headers: { Cookie: `spark_worker_session=${workerCookie}` },
    })
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('<html>Log page</html>')
    const [calledUrl, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(calledUrl).toBe(`${WORKER_URL}/logPage/?appId=app-1&executorId=0&logType=stdout`)
    const forwardedHeaders = new Headers(init.headers)
    expect(forwardedHeaders.get('Authorization')).toBe(`Bearer ${WORKER_TOKEN}`)
  })
})

describe('rewriteWorkerUrl', () => {
  it('leaves external absolute URLs, anchors, data and javascript URIs intact', () => {
    expect(rewriteWorkerUrl('https://spark.apache.org/docs', WORKER_URL)).toBe('https://spark.apache.org/docs')
    expect(rewriteWorkerUrl('//cdn.example.com/lib.css', WORKER_URL)).toBe('//cdn.example.com/lib.css')
    expect(rewriteWorkerUrl('#section', WORKER_URL)).toBe('#section')
    expect(rewriteWorkerUrl('javascript:void(0)', WORKER_URL)).toBe('javascript:void(0)')
    expect(rewriteWorkerUrl('data:image/png;base64,...', WORKER_URL)).toBe('data:image/png;base64,...')
  })

  it('rewrites root-relative, relative, and upstream-origin URLs into /spark-worker', () => {
    expect(rewriteWorkerUrl('/static/webui.css', WORKER_URL)).toBe('/spark-worker/static/webui.css')
    expect(rewriteWorkerUrl('/logPage/?appId=app-1', WORKER_URL)).toBe('/spark-worker/logPage/?appId=app-1')
    expect(rewriteWorkerUrl('static/webui.css', WORKER_URL)).toBe('/spark-worker/static/webui.css')
    expect(rewriteWorkerUrl('../logPage/?appId=app-1', WORKER_URL)).toBe('/spark-worker/logPage/?appId=app-1')
    expect(rewriteWorkerUrl(`${WORKER_URL}/logPage/?appId=app-1`, WORKER_URL)).toBe(
      '/spark-worker/logPage/?appId=app-1'
    )
  })

  it('rewrites fixed spark hosts into their mounts (bidirectional master/worker links)', () => {
    expect(rewriteWorkerUrl('spark:8082/logPage/?appId=app-1', WORKER_URL)).toBe('/spark-worker/logPage/?appId=app-1')
    expect(rewriteWorkerUrl('http://spark:8081/', WORKER_URL)).toBe('/spark-master/')
  })
})

describe('rewriteWorkerLocation', () => {
  it('keeps external hosts untouched and rewrites upstream/relative Locations into /spark-worker', () => {
    expect(rewriteWorkerLocation('https://spark.apache.org/docs', WORKER_URL)).toBe('https://spark.apache.org/docs')
    expect(rewriteWorkerLocation('/logPage/?appId=app-1', WORKER_URL)).toBe('/spark-worker/logPage/?appId=app-1')
    expect(rewriteWorkerLocation('/', WORKER_URL)).toBe('/spark-worker/')
  })
})
