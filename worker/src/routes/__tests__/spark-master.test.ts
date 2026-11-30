import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getMigrations } from '../../lib/migrations'
import { sealSecret } from '../../lib/secrets'
import type { Env } from '../../types'
import { rewriteMasterLocation, rewriteMasterUrl } from '../spark-master'
import { bearer, callWorker, fakeEnv, postJson } from './fakes'
import { sqliteD1 } from './sqlite-d1'

const MASTER_URL = 'https://master-8081.publish.example.dev'
const MASTER_TOKEN = 'master-platform-token-secret'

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
  opts: { id?: string; withMaster?: boolean; kind?: string } = {}
): Promise<string> {
  const id = opts.id ?? 'sp1'
  const kind = opts.kind ?? 'spark'
  const payload: Record<string, unknown> = {
    url: 'https://spark-8080.publish.example.dev',
    platform_token: 'p-token',
    app_token: 'a-token',
  }
  if (opts.withMaster !== false) {
    payload.master_url = MASTER_URL
    payload.master_platform_token = MASTER_TOKEN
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

describe('/spark-master access control', () => {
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
    const res = await callWorker(e, '/spark-master/')
    expect(res.status).toBe(401)
    expect(await res.json()).toEqual({ error: 'Unauthorized' })
  })

  it('rejects /spark-master/?db=missing with 404', async () => {
    const e = env()
    const headers = await bearer(e, 'a1', 'admin')
    const res = await callWorker(e, '/spark-master/?db=nonexistent', { headers })
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: 'Database not found' })
  })

  it('rejects non-spark databases with 404', async () => {
    const e = env()
    await seedSparkDatabase(e, { id: 'pg1', kind: 'postgres' })
    const headers = await bearer(e, 'a1', 'admin')
    const res = await callWorker(e, '/spark-master/?db=pg1', { headers })
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: 'Database is not a Spark database' })
  })

  it('rejects spark databases without Master UI configured with 404', async () => {
    const e = env()
    await seedSparkDatabase(e, { id: 'sp_no_master', withMaster: false })
    const headers = await bearer(e, 'a1', 'admin')
    const res = await callWorker(e, '/spark-master/?db=sp_no_master', { headers })
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: 'Master UI not configured' })
  })

  it('rejects users without permission with 403', async () => {
    const e = env()
    await seedSparkDatabase(e, { id: 'sp1' })
    const headers = await bearer(e, 'u2', 'member')
    const res = await callWorker(e, '/spark-master/?db=sp1', { headers })
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ error: 'Forbidden' })
  })

  it('first hit (?db=<id>) sets a signed HttpOnly cookie and 302 redirects to the same path without db', async () => {
    const e = env()
    await seedSparkDatabase(e, { id: 'sp1' })
    await grantPermission(e, 'u1', 'sp1', 'read')

    const headers = await bearer(e, 'u1', 'member')
    const res = await callWorker(e, '/spark-master/app/?db=sp1', { headers })
    expect(res.status).toBe(302)
    expect(res.headers.get('Location')).toBe('/spark-master/app/')

    const setCookie = res.headers.get('Set-Cookie') ?? ''
    expect(setCookie).toContain('spark_master_session=')
    expect(setCookie).toContain('HttpOnly')
    expect(setCookie).toContain('Path=/spark-master')
    expect(setCookie).toContain('SameSite=Lax')
  })

  it('serves /spark-master with the relaxed inline-script CSP', async () => {
    const e = env()
    const res = await callWorker(e, '/spark-master/')
    expect(res.status).toBe(401)
    const csp = res.headers.get('Content-Security-Policy') ?? ''
    expect(csp).toContain("script-src 'self' 'unsafe-inline' 'unsafe-eval'")
  })
})

describe('POST /api/spark-master/session', () => {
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
    const res = await callWorker(e, '/api/spark-master/session', postJson({ db: 'sp1' }, { headers }))
    expect(res.status).toBe(204)
    expect(await res.text()).toBe('')

    const setCookie = res.headers.get('Set-Cookie') ?? ''
    expect(setCookie).toContain('spark_master_session=')
    expect(setCookie).toContain('HttpOnly')
    expect(setCookie).toContain('Path=/spark-master')
    expect(setCookie).toContain('Max-Age=86400')
    expect(setCookie).toContain('spark_worker_session=')
  })

  it('allows member with read permission to create session with 204', async () => {
    const e = env()
    await seedSparkDatabase(e, { id: 'sp1' })
    await grantPermission(e, 'u1', 'sp1', 'read')

    const headers = await bearer(e, 'u1', 'member')
    const res = await callWorker(e, '/api/spark-master/session', postJson({ db: 'sp1' }, { headers }))
    expect(res.status).toBe(204)
    expect(res.headers.get('Set-Cookie')).toContain('spark_master_session=')
  })
})

describe('/spark-master proxying with signed cookie', () => {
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
    const res = await callWorker(e, '/spark-master/?db=sp1', { headers })
    const cookieHeader = res.headers.get('Set-Cookie') ?? ''
    const match = cookieHeader.match(/spark_master_session=([^;]+)/)
    expect(match).not.toBeNull()
    return match![1]!
  }

  it('proxies /spark-master/ to upstream root with the Master UI platform token', async () => {
    const e = env()
    const cookie = await setupSession(e)

    fetchMock.mockResolvedValueOnce(
      new Response('<html>Master Home</html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      })
    )

    const res = await callWorker(e, '/spark-master/', {
      headers: { Cookie: `spark_master_session=${cookie}` },
    })
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('<html>Master Home</html>')

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [calledUrl, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(calledUrl).toBe(`${MASTER_URL}/`)
    const headers = new Headers(init.headers)
    expect(headers.get('Authorization')).toBe(`Bearer ${MASTER_TOKEN}`)
  })

  it('forwards /spark-master/app/?appId=… to upstream /app/?appId=…', async () => {
    const e = env()
    const cookie = await setupSession(e)

    fetchMock.mockResolvedValueOnce(
      new Response('<html>App page</html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      })
    )

    const res = await callWorker(e, '/spark-master/app/?appId=app-1', {
      headers: { Cookie: `spark_master_session=${cookie}` },
    })
    expect(res.status).toBe(200)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [calledUrl] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(calledUrl).toBe(`${MASTER_URL}/app/?appId=app-1`)
  })

  it('rewrites relative and absolute Location headers back into /spark-master prefix', async () => {
    const e = env()
    const cookie = await setupSession(e)

    fetchMock.mockResolvedValueOnce(new Response(null, { status: 302, headers: { Location: '/app/?appId=app-1' } }))
    const res1 = await callWorker(e, '/spark-master/', {
      headers: { Cookie: `spark_master_session=${cookie}` },
    })
    expect(res1.status).toBe(302)
    expect(res1.headers.get('Location')).toBe('/spark-master/app/?appId=app-1')

    fetchMock.mockResolvedValueOnce(
      new Response(null, { status: 302, headers: { Location: `${MASTER_URL}/app/?appId=app-2` } })
    )
    const res2 = await callWorker(e, '/spark-master/app/', {
      headers: { Cookie: `spark_master_session=${cookie}` },
    })
    expect(res2.status).toBe(302)
    expect(res2.headers.get('Location')).toBe('/spark-master/app/?appId=app-2')
    expect(res2.headers.get('Location')).not.toContain(MASTER_URL)
  })

  it('rewrites HTML resource paths into /spark-master prefix and fixed spark hosts into their mounts', async () => {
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
          <a href="/app/?appId=app-1">app</a>
          <a href="spark:8081/">master</a>
          <a href="http://spark:8082/logPage/?appId=app-1&executorId=0&logType=stdout">stdout</a>
        </body>
      </html>
    `
    fetchMock.mockResolvedValueOnce(
      new Response(upstreamHtml, {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      })
    )

    const res = await callWorker(e, '/spark-master/', {
      headers: { Cookie: `spark_master_session=${cookie}` },
    })
    expect(res.status).toBe(200)
    const body = await res.text()
    expect(body).toContain('href="/spark-master/static/bootstrap.min.css"')
    expect(body).toContain('src="/spark-master/static/webui.js"')
    expect(body).toContain('href="/spark-master/app/?appId=app-1"')
    expect(body).toContain('href="/spark-master/"')
    expect(body).toContain('href="/spark-worker/logPage/?appId=app-1&executorId=0&logType=stdout"')
    expect(body).not.toContain('spark:8081')
    expect(body).not.toContain('spark:8082')
    expect(body).not.toContain('/spark-master/spark-master')
  })

  it('sanitizes upstream Master UI URL in JSON responses and rewrites fixed hosts', async () => {
    const e = env()
    const cookie = await setupSession(e)

    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          app_link: `${MASTER_URL}/app/?appId=app-1`,
          master: 'spark:8081/',
          worker: 'http://spark:8082/logPage/',
        }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }
      )
    )

    const res = await callWorker(e, '/spark-master/json/', {
      headers: { Cookie: `spark_master_session=${cookie}` },
    })
    expect(res.status).toBe(200)
    const json = (await res.json()) as Record<string, string>
    expect(json.app_link).toBe('/spark-master/app/?appId=app-1')
    expect(json.master).toBe('/spark-master/')
    expect(json.worker).toBe('/spark-worker/logPage/')
    expect(JSON.stringify(json)).not.toContain(MASTER_URL)
    expect(JSON.stringify(json)).not.toContain('spark:8081')
    expect(JSON.stringify(json)).not.toContain('spark:8082')
  })

  it('returns 502 when upstream Master UI is unreachable, without leaking tokens', async () => {
    const e = env()
    const cookie = await setupSession(e)

    fetchMock.mockRejectedValueOnce(new Error('Connection refused'))

    const res = await callWorker(e, '/spark-master/app/', {
      headers: { Cookie: `spark_master_session=${cookie}` },
    })
    expect(res.status).toBe(502)
    const json = (await res.json()) as { error: string }
    expect(json.error).toBe('Master UI service unreachable')
    expect(JSON.stringify(json)).not.toContain(MASTER_URL)
    expect(JSON.stringify(json)).not.toContain(MASTER_TOKEN)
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

    const res = await callWorker(e, '/spark-master/app/', {
      headers: { Cookie: `spark_master_session=${cookie}` },
    })
    expect(res.status).toBe(200)
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    const headers = new Headers(init.headers)
    expect(headers.get('X-Forwarded-Context')).toBe('/spark-master')
    expect(headers.get('X-Forwarded-Prefix')).toBe('/spark-master')
  })
})

describe('rewriteMasterUrl', () => {
  it('leaves external absolute URLs, anchors, data and javascript URIs intact', () => {
    expect(rewriteMasterUrl('https://spark.apache.org/docs', MASTER_URL)).toBe('https://spark.apache.org/docs')
    expect(rewriteMasterUrl('//cdn.example.com/lib.css', MASTER_URL)).toBe('//cdn.example.com/lib.css')
    expect(rewriteMasterUrl('#section', MASTER_URL)).toBe('#section')
    expect(rewriteMasterUrl('javascript:void(0)', MASTER_URL)).toBe('javascript:void(0)')
    expect(rewriteMasterUrl('data:image/png;base64,...', MASTER_URL)).toBe('data:image/png;base64,...')
  })

  it('rewrites root-relative, relative, and upstream-origin URLs into /spark-master', () => {
    expect(rewriteMasterUrl('/static/webui.css', MASTER_URL)).toBe('/spark-master/static/webui.css')
    expect(rewriteMasterUrl('/app/?appId=app-1', MASTER_URL)).toBe('/spark-master/app/?appId=app-1')
    expect(rewriteMasterUrl('static/webui.css', MASTER_URL)).toBe('/spark-master/static/webui.css')
    expect(rewriteMasterUrl('../app/?appId=app-1', MASTER_URL)).toBe('/spark-master/app/?appId=app-1')
    expect(rewriteMasterUrl(`${MASTER_URL}/app/?appId=app-1`, MASTER_URL)).toBe('/spark-master/app/?appId=app-1')
  })

  it('rewrites fixed spark hosts into their mounts', () => {
    expect(rewriteMasterUrl('spark:8081/', MASTER_URL)).toBe('/spark-master/')
    expect(rewriteMasterUrl('http://spark:8082/logPage/?appId=app-1', MASTER_URL)).toBe(
      '/spark-worker/logPage/?appId=app-1'
    )
  })
})

describe('rewriteMasterLocation', () => {
  it('keeps external hosts untouched and rewrites upstream/relative Locations into /spark-master', () => {
    expect(rewriteMasterLocation('https://spark.apache.org/docs', MASTER_URL)).toBe('https://spark.apache.org/docs')
    expect(rewriteMasterLocation('/app/?appId=app-1', MASTER_URL)).toBe('/spark-master/app/?appId=app-1')
    expect(rewriteMasterLocation('/', MASTER_URL)).toBe('/spark-master/')
  })
})
