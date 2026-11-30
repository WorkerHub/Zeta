import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getMigrations } from '../../lib/migrations'
import { sealSecret } from '../../lib/secrets'
import type { Env } from '../../types'
import { rewriteHistoryLocation, rewriteHistoryUrl } from '../spark-history'
import { bearer, callWorker, fakeEnv, postJson } from './fakes'
import { sqliteD1 } from './sqlite-d1'

const HISTORY_URL = 'https://history-18080.publish.example.dev'
const HISTORY_TOKEN = 'history-platform-token-secret'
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
  opts: { id?: string; withHistory?: boolean; withMaster?: boolean; kind?: string } = {}
): Promise<string> {
  const id = opts.id ?? 'sp1'
  const kind = opts.kind ?? 'spark'
  const payload: Record<string, unknown> = {
    url: 'https://spark-8080.publish.example.dev',
    platform_token: 'p-token',
    app_token: 'a-token',
  }
  if (opts.withHistory !== false) {
    payload.history_url = HISTORY_URL
    payload.history_platform_token = HISTORY_TOKEN
  }
  if (opts.withMaster === true) {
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

describe('/spark-history access control', () => {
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
    const res = await callWorker(e, '/spark-history/')
    expect(res.status).toBe(401)
    expect(await res.json()).toEqual({ error: 'Unauthorized' })
  })

  it('rejects /spark-history/?db=missing with 404', async () => {
    const e = env()
    const headers = await bearer(e, 'a1', 'admin')
    const res = await callWorker(e, '/spark-history/?db=nonexistent', { headers })
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: 'Database not found' })
  })

  it('rejects non-spark databases with 404', async () => {
    const e = env()
    await seedSparkDatabase(e, { id: 'pg1', kind: 'postgres' })
    const headers = await bearer(e, 'a1', 'admin')
    const res = await callWorker(e, '/spark-history/?db=pg1', { headers })
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: 'Database is not a Spark database' })
  })

  it('rejects spark databases without History Server configured with 404', async () => {
    const e = env()
    await seedSparkDatabase(e, { id: 'sp_no_history', withHistory: false })
    const headers = await bearer(e, 'a1', 'admin')
    const res = await callWorker(e, '/spark-history/?db=sp_no_history', { headers })
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: 'History Server not configured' })
  })

  it('rejects users without permission with 403', async () => {
    const e = env()
    await seedSparkDatabase(e, { id: 'sp1' })
    const headers = await bearer(e, 'u2', 'member')
    const res = await callWorker(e, '/spark-history/?db=sp1', { headers })
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ error: 'Forbidden' })
  })

  it('first hit (?db=<id>) sets a signed HttpOnly cookie and 302 redirects to /spark-history/', async () => {
    const e = env()
    await seedSparkDatabase(e, { id: 'sp1' })
    await grantPermission(e, 'u1', 'sp1', 'read')

    const headers = await bearer(e, 'u1', 'member')
    const res = await callWorker(e, '/spark-history/?db=sp1', { headers })
    expect(res.status).toBe(302)
    expect(res.headers.get('Location')).toBe('/spark-history/')

    const setCookie = res.headers.get('Set-Cookie') ?? ''
    expect(setCookie).toContain('spark_history_session=')
    expect(setCookie).toContain('spark_worker_session=')
    expect(setCookie).toContain('spark_master_session=')
    expect(setCookie).toContain('HttpOnly')
    expect(setCookie).toContain('Path=/spark-history')
    expect(setCookie).toContain('SameSite=Lax')
  })

  it('serves /spark-history with the relaxed inline-script CSP', async () => {
    const e = env()
    const res = await callWorker(e, '/spark-history/')
    expect(res.status).toBe(401)
    const csp = res.headers.get('Content-Security-Policy') ?? ''
    expect(csp).toContain("script-src 'self' 'unsafe-inline' 'unsafe-eval'")
  })

  it('POST /api/auth/logout clears the spark_history_session cookie', async () => {
    const e = env()
    const res = await callWorker(e, '/api/auth/logout', { method: 'POST' })
    expect(res.status).toBe(200)
    const setCookie = res.headers.get('Set-Cookie') ?? ''
    expect(setCookie).toContain('spark_history_session=;')
    expect(setCookie).toContain('Max-Age=0')
    expect(setCookie).toContain('Path=/spark-history')
  })
})

describe('POST /api/spark-history/session', () => {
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
    const res = await callWorker(e, '/api/spark-history/session', postJson({ db: 'sp1' }, { headers }))
    expect(res.status).toBe(204)
    expect(await res.text()).toBe('')

    const setCookie = res.headers.get('Set-Cookie') ?? ''
    expect(setCookie).toContain('spark_history_session=')
    expect(setCookie).toContain('spark_master_session=')
    expect(setCookie).toContain('HttpOnly')
    expect(setCookie).toContain('Path=/spark-history')
    expect(setCookie).toContain('Max-Age=86400')
  })

  it('allows member with read permission to create session with 204', async () => {
    const e = env()
    await seedSparkDatabase(e, { id: 'sp1' })
    await grantPermission(e, 'u1', 'sp1', 'read')

    const headers = await bearer(e, 'u1', 'member')
    const res = await callWorker(e, '/api/spark-history/session', postJson({ db: 'sp1' }, { headers }))
    expect(res.status).toBe(204)
    expect(res.headers.get('Set-Cookie')).toContain('spark_history_session=')
  })

  it('mints a spark_master_session cookie that authenticates a later /spark-master visit', async () => {
    const e = env()
    await seedSparkDatabase(e, { id: 'sp1', withMaster: true })
    await grantPermission(e, 'u1', 'sp1', 'read')

    const headers = await bearer(e, 'u1', 'member')
    const sessionRes = await callWorker(e, '/api/spark-history/session', postJson({ db: 'sp1' }, { headers }))
    expect(sessionRes.status).toBe(204)
    const cookieHeader = sessionRes.headers.get('Set-Cookie') ?? ''
    const match = cookieHeader.match(/spark_master_session=([^;]+)/)
    expect(match).not.toBeNull()
    const masterCookie = match![1]!

    fetchMock.mockResolvedValueOnce(
      new Response('<html>Master via History Server</html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      })
    )

    const masterRes = await callWorker(e, '/spark-master/', {
      headers: { Cookie: `spark_master_session=${masterCookie}` },
    })
    expect(masterRes.status).toBe(200)
    expect(await masterRes.text()).toBe('<html>Master via History Server</html>')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [calledUrl, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(calledUrl).toBe(`${MASTER_URL}/`)
    expect((init.headers as Headers).get('Authorization')).toBe(`Bearer ${MASTER_TOKEN}`)
  })
})

describe('/spark-history proxying with signed cookie', () => {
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
    const res = await callWorker(e, '/spark-history/?db=sp1', { headers })
    const cookieHeader = res.headers.get('Set-Cookie') ?? ''
    const match = cookieHeader.match(/spark_history_session=([^;]+)/)
    expect(match).not.toBeNull()
    return match![1]!
  }

  it('proxies /spark-history/ to upstream root with the History Server platform token', async () => {
    const e = env()
    const cookie = await setupSession(e)

    fetchMock.mockResolvedValueOnce(
      new Response('<html>History Server Home</html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      })
    )

    const res = await callWorker(e, '/spark-history/', {
      headers: { Cookie: `spark_history_session=${cookie}` },
    })
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('<html>History Server Home</html>')

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [calledUrl, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(calledUrl).toBe(`${HISTORY_URL}/`)
    const headers = new Headers(init.headers)
    expect(headers.get('Authorization')).toBe(`Bearer ${HISTORY_TOKEN}`)
  })

  it('forwards /spark-history/history/<app-id>/jobs/ to upstream /history/<app-id>/jobs/', async () => {
    const e = env()
    const cookie = await setupSession(e)

    fetchMock.mockResolvedValueOnce(
      new Response('<html>Application jobs</html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      })
    )

    const res = await callWorker(e, '/spark-history/history/app-20261129-0001/jobs/?x=1', {
      headers: { Cookie: `spark_history_session=${cookie}` },
    })
    expect(res.status).toBe(200)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [calledUrl] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(calledUrl).toBe(`${HISTORY_URL}/history/app-20261129-0001/jobs/?x=1`)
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

    const res = await callWorker(e, '/spark-history/static/spark-logo.png', {
      headers: { Cookie: `spark_history_session=${cookie}` },
    })
    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Type')).toBe('image/png')
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4]))
  })

  it('rewrites relative and absolute Location headers back into /spark-history prefix', async () => {
    const e = env()
    const cookie = await setupSession(e)

    fetchMock.mockResolvedValueOnce(new Response(null, { status: 302, headers: { Location: '/history/app-1/jobs/' } }))
    const res1 = await callWorker(e, '/spark-history/', {
      headers: { Cookie: `spark_history_session=${cookie}` },
    })
    expect(res1.status).toBe(302)
    expect(res1.headers.get('Location')).toBe('/spark-history/history/app-1/jobs/')

    fetchMock.mockResolvedValueOnce(
      new Response(null, { status: 302, headers: { Location: `${HISTORY_URL}/history/app-2/stages/?x=1` } })
    )
    const res2 = await callWorker(e, '/spark-history/history/app-2/', {
      headers: { Cookie: `spark_history_session=${cookie}` },
    })
    expect(res2.status).toBe(302)
    expect(res2.headers.get('Location')).toBe('/spark-history/history/app-2/stages/?x=1')
    expect(res2.headers.get('Location')).not.toContain(HISTORY_URL)

    fetchMock.mockResolvedValueOnce(new Response(null, { status: 302, headers: { Location: '/' } }))
    const res3 = await callWorker(e, '/spark-history/something', {
      headers: { Cookie: `spark_history_session=${cookie}` },
    })
    expect(res3.status).toBe(302)
    expect(res3.headers.get('Location')).toBe('/spark-history/')
  })

  it('rewrites HTML resource paths, base href, and uiRoot into /spark-history prefix', async () => {
    const e = env()
    const cookie = await setupSession(e)

    const upstreamHtml = `
      <!DOCTYPE html>
      <html>
        <head>
          <base href="/history/app-1/">
          <link rel="stylesheet" href="/static/bootstrap.min.css">
          <script src="/static/webui.js"></script>
          <script>setUIRoot('/history/app-1'); var uiRoot = "/history/app-1";</script>
          <script>$.getJSON('/api/v1/applications/app-1/jobs', function(){});</script>
        </head>
        <body>
          <a href="/history/app-1/jobs/">Jobs</a>
          <a href="stages/">Stages</a>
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

    const res = await callWorker(e, '/spark-history/history/app-1/jobs/', {
      headers: { Cookie: `spark_history_session=${cookie}` },
    })
    expect(res.status).toBe(200)
    const body = await res.text()
    expect(body).toContain('href="/spark-history/static/bootstrap.min.css"')
    expect(body).toContain('src="/spark-history/static/webui.js"')
    expect(body).toContain("setUIRoot('/spark-history/history/app-1')")
    expect(body).toContain('var uiRoot = "/spark-history/history/app-1"')
    expect(body).toContain('/spark-history/api/v1/applications/app-1/jobs')
    expect(body).toContain('href="/spark-history/history/app-1/jobs/"')
    expect(body).toContain('href="/spark-history/history/app-1/stages/"')
    expect(body).toContain('src="/spark-history/static/spark-logo.svg"')
    expect(body).toContain('<base href="/spark-history/history/app-1/">')
    expect(body).not.toContain('/spark-history/spark-history')
  })

  it('sanitizes upstream History Server URL in JSON responses to prevent leak', async () => {
    const e = env()
    const cookie = await setupSession(e)

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ history_link: `${HISTORY_URL}/history/app-1/jobs/` }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    )

    const res = await callWorker(e, '/spark-history/api/v1/applications', {
      headers: { Cookie: `spark_history_session=${cookie}` },
    })
    expect(res.status).toBe(200)
    const json = await res.json()
    expect(json).toEqual({ history_link: '/spark-history/history/app-1/jobs/' })
    expect(JSON.stringify(json)).not.toContain(HISTORY_URL)
  })

  it('rewrites spark:8082 executor log links inside the real allexecutors JSON response', async () => {
    const e = env()
    const cookie = await setupSession(e)

    // Spark 3.5.x /api/v1/applications/<appId>/allexecutors: an array of executor summaries whose
    // executorLogs map carries the stdout/stderr links the frontend turns into <a href> cells.
    const allexecutors = [
      {
        id: '0',
        hostPort: 'worker-0.internal:8082',
        isActive: true,
        totalCores: 2,
        executorLogs: {
          stdout: 'http://spark:8082/logPage/?appId=app-20261129-0001&executorId=0&logType=stdout',
          stderr: 'http://spark:8082/logPage/?appId=app-20261129-0001&executorId=0&logType=stderr',
        },
      },
    ]

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify(allexecutors), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    )

    const res = await callWorker(e, '/spark-history/api/v1/applications/app-20261129-0001/allexecutors', {
      headers: { Cookie: `spark_history_session=${cookie}` },
    })
    expect(res.status).toBe(200)
    const json = (await res.json()) as typeof allexecutors
    expect(json[0]!.executorLogs.stdout).toBe(
      '/spark-worker/logPage/?appId=app-20261129-0001&executorId=0&logType=stdout'
    )
    expect(json[0]!.executorLogs.stderr).toBe(
      '/spark-worker/logPage/?appId=app-20261129-0001&executorId=0&logType=stderr'
    )
    expect(JSON.stringify(json)).not.toContain('spark:8082')
  })

  it('returns 502 when upstream History Server is unreachable, without leaking tokens', async () => {
    const e = env()
    const cookie = await setupSession(e)

    fetchMock.mockRejectedValueOnce(new Error('Connection refused'))

    const res = await callWorker(e, '/spark-history/history/app-1/jobs/', {
      headers: { Cookie: `spark_history_session=${cookie}` },
    })
    expect(res.status).toBe(502)
    const json = (await res.json()) as { error: string }
    expect(json.error).toBe('History Server service unreachable')
    expect(JSON.stringify(json)).not.toContain(HISTORY_URL)
    expect(JSON.stringify(json)).not.toContain(HISTORY_TOKEN)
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

    const res = await callWorker(e, '/spark-history/history/app-1/jobs/', {
      headers: { Cookie: `spark_history_session=${cookie}` },
    })
    expect(res.status).toBe(200)
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    const headers = new Headers(init.headers)
    expect(headers.get('X-Forwarded-Context')).toBe('/spark-history')
    expect(headers.get('X-Forwarded-Prefix')).toBe('/spark-history')
  })
})

describe('rewriteHistoryUrl', () => {
  it('leaves external absolute URLs, anchors, data and javascript URIs intact', () => {
    expect(rewriteHistoryUrl('https://spark.apache.org/docs', HISTORY_URL)).toBe('https://spark.apache.org/docs')
    expect(rewriteHistoryUrl('//cdn.example.com/lib.css', HISTORY_URL)).toBe('//cdn.example.com/lib.css')
    expect(rewriteHistoryUrl('#section', HISTORY_URL)).toBe('#section')
    expect(rewriteHistoryUrl('javascript:void(0)', HISTORY_URL)).toBe('javascript:void(0)')
    expect(rewriteHistoryUrl('data:image/png;base64,...', HISTORY_URL)).toBe('data:image/png;base64,...')
  })

  it('does not double prefix paths that already start with /spark-history', () => {
    expect(rewriteHistoryUrl('/spark-history/static/webui.css', HISTORY_URL)).toBe('/spark-history/static/webui.css')
    expect(rewriteHistoryUrl('/spark-history/history/app-1/jobs/', HISTORY_URL)).toBe(
      '/spark-history/history/app-1/jobs/'
    )
  })

  it('rewrites root-relative, relative, and upstream-origin URLs into /spark-history', () => {
    expect(rewriteHistoryUrl('/static/webui.css', HISTORY_URL)).toBe('/spark-history/static/webui.css')
    expect(rewriteHistoryUrl('/history/app-1/jobs/', HISTORY_URL)).toBe('/spark-history/history/app-1/jobs/')
    expect(rewriteHistoryUrl('static/webui.css', HISTORY_URL)).toBe('/spark-history/static/webui.css')
    expect(rewriteHistoryUrl('../history/app-1', HISTORY_URL)).toBe('/spark-history/history/app-1')
    expect(rewriteHistoryUrl(`${HISTORY_URL}/history/app-1/jobs/`, HISTORY_URL)).toBe(
      '/spark-history/history/app-1/jobs/'
    )
  })

  it('resolves bare relative paths against the original base href when provided', () => {
    expect(rewriteHistoryUrl('jobs/', HISTORY_URL, undefined, `${HISTORY_URL}/history/app-1/`)).toBe(
      '/spark-history/history/app-1/jobs/'
    )
    expect(rewriteHistoryUrl('jobs/', HISTORY_URL)).toBe('/spark-history/jobs/')
  })

  it('rewrites spark:8082 worker log links into the /spark-worker mount', () => {
    expect(rewriteHistoryUrl('spark:8082/logPage/?appId=app-1&executorId=0&logType=stdout', HISTORY_URL)).toBe(
      '/spark-worker/logPage/?appId=app-1&executorId=0&logType=stdout'
    )
    expect(rewriteHistoryUrl('http://spark:8082/logPage/?appId=app-1', HISTORY_URL)).toBe(
      '/spark-worker/logPage/?appId=app-1'
    )
  })

  it('rewrites spark:8081 master links into the /spark-master mount', () => {
    expect(rewriteHistoryUrl('spark:8081/', HISTORY_URL)).toBe('/spark-master/')
    expect(rewriteHistoryUrl('http://spark:8081/app/', HISTORY_URL)).toBe('/spark-master/app/')
  })
})

describe('rewriteHistoryLocation', () => {
  it('keeps external hosts untouched and rewrites upstream/relative Locations into /spark-history', () => {
    expect(rewriteHistoryLocation('https://spark.apache.org/docs', HISTORY_URL)).toBe('https://spark.apache.org/docs')
    expect(rewriteHistoryLocation('/history/app-1/jobs/', HISTORY_URL)).toBe('/spark-history/history/app-1/jobs/')
    expect(rewriteHistoryLocation('/', HISTORY_URL)).toBe('/spark-history/')
  })

  it('resolves a relative Location against the request URL without double-prefixing', () => {
    expect(
      rewriteHistoryLocation('../jobs', HISTORY_URL, 'http://localhost:8787/spark-history/history/app-1/stages/detail')
    ).toBe('/spark-history/history/app-1/jobs')
  })
})
