import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Env } from '../../types'
import { batchBody, bearer, callWorkerStream, fakeD1, fakeEnv, parseNdjson, postJson } from './fakes'

// POST /api/query/batch streams its statements as NDJSON events, one line per event, and stops at
// the first failure: a statement rejected before it runs (MySQL translation error, permission check,
// application-database guardrail) or one that fails while running ends the batch with its own result
// kept. `done.halted` is true for those, false when every statement ran.

const APP_DB = '11111111-1111-4111-8111-111111111111'
const DB_1 = '22222222-2222-4222-8222-222222222222'

afterEach(() => vi.unstubAllGlobals())

// db1 is registered and linked, reached over the D1 HTTP API; every statement sent to D1 is a call
// of the fetch stub, so a statement that never ran is one call that never happened.
function batchEnv(opts: { permission?: string; appDb?: boolean } = {}) {
  const target = opts.appDb ? APP_DB : DB_1
  const { db } = fakeD1((sql) => {
    if (sql.startsWith('SELECT * FROM d1_databases'))
      return {
        id: 'db1',
        name: 'n',
        description: null,
        binding_name: `cf:${target}`,
        cf_database_id: target,
        is_active: 1,
      }
    if (sql.startsWith('SELECT permission FROM')) return { permission: opts.permission ?? 'read' }
    return null
  })
  return fakeEnv({
    DB: db,
    CF_ACCOUNT_ID: 'acct',
    CLOUDFLARE_API_TOKEN: 'tok',
    ZETA_APP_DB_ID: APP_DB,
    ...(opts.appDb ? { ALLOW_APP_DB_AS_TARGET: 'true' } : {}),
  })
}

const jsonResponse = (payload: unknown) =>
  new Response(JSON.stringify(payload), { status: 200, headers: { 'Content-Type': 'application/json' } })

// A statement the D1 HTTP API reports as run, with `n` as its only value
const d1Ok = (n: number) => ({ success: true, result: [{ success: true, results: [{ n }], meta: {} }] })
// A statement the API rejects: HTTP 200 with the error in the top-level array (see lib/d1-http.ts)
const d1Error = (message: string) => ({ success: true, result: [{ success: false, meta: {} }], errors: [{ message }] })

// The stub answers one queued D1 response per call, so an extra answer that was never asked for
// proves the batch stopped early.
function fetchScript(...answers: unknown[]) {
  const mock = vi.fn()
  for (const answer of answers) mock.mockResolvedValueOnce(jsonResponse(answer))
  return mock
}

async function batch(
  env: Env,
  statements: string[],
  userId = 'u1',
  role: 'admin' | 'member' = 'member'
): Promise<{
  status: number
  body: ReturnType<typeof batchBody>
  events: Array<Record<string, unknown>>
}> {
  const res = await callWorkerStream(
    env,
    '/api/query/batch',
    postJson({ databaseId: 'db1', statements }, { headers: await bearer(env, userId, role) })
  )
  const text = await res.text()
  return { status: res.status, body: batchBody(text), events: parseNdjson(text) }
}

describe('batch execution stops at the first failure', () => {
  it('stops at a statement that fails while running, keeping its result', async () => {
    const env = batchEnv()
    const fetchMock = fetchScript(d1Ok(1), d1Error('no such table: t'), d1Ok(3))
    vi.stubGlobal('fetch', fetchMock)

    const { status, body } = await batch(env, ['SELECT 1', 'SELECT * FROM t', 'SELECT 3'])

    expect(status).toBe(200)
    expect(body.results).toHaveLength(2)
    expect(body.results[0]).toMatchObject({ sql: 'SELECT 1' })
    expect(body.results[0]!.error).toBeUndefined()
    expect(body.results[1]).toMatchObject({ sql: 'SELECT * FROM t', error: 'no such table: t' })
    expect(body.halted).toBe(true)
    // The third statement was never sent to the database
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('stops at a statement the permission check rejects before it runs', async () => {
    const env = batchEnv({ permission: 'read' })
    const fetchMock = fetchScript(d1Ok(1), d1Ok(2), d1Ok(3))
    vi.stubGlobal('fetch', fetchMock)

    const { status, body } = await batch(env, ['DELETE FROM t', 'SELECT 1', 'SELECT 2'])

    expect(status).toBe(200)
    expect(body.results).toHaveLength(1)
    expect(body.results[0]!.error).toMatch(/read access/)
    expect(body.halted).toBe(true)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('stops at a statement the MySQL compatibility rewrite rejects', async () => {
    const env = batchEnv()
    const fetchMock = fetchScript(d1Ok(1), d1Ok(3))
    vi.stubGlobal('fetch', fetchMock)

    // SHOW DATABASES is recognised but has no SQLite equivalent (see lib/mysql-compat.ts)
    const { body } = await batch(env, ['SELECT 1', 'SHOW DATABASES', 'SELECT 3'])

    expect(body.results).toHaveLength(2)
    expect(body.results[1]!.error).toBeTruthy()
    expect(body.halted).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('stops at a write the application-database guardrail rejects', async () => {
    const env = batchEnv({ appDb: true })
    const fetchMock = fetchScript(d1Ok(1), d1Ok(3))
    vi.stubGlobal('fetch', fetchMock)

    const { body } = await batch(env, ['SELECT 1', 'INSERT INTO users (email) VALUES (1)', 'SELECT 3'], 'a1', 'admin')

    expect(body.results).toHaveLength(2)
    expect(body.results[1]!.error).toMatch(/application internal table/i)
    expect(body.halted).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

describe('batch execution that runs to the end', () => {
  it('runs every statement and answers halted: false', async () => {
    const env = batchEnv()
    const fetchMock = fetchScript(d1Ok(1), d1Ok(2), d1Ok(3))
    vi.stubGlobal('fetch', fetchMock)

    const { status, body } = await batch(env, ['SELECT 1', 'SELECT 2', 'SELECT 3'])

    expect(status).toBe(200)
    expect(body.results).toHaveLength(3)
    // The field is always present, never omitted, so a client can read it as a boolean
    expect(body).toHaveProperty('halted', false)
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('skips blank statements without halting', async () => {
    const env = batchEnv()
    const fetchMock = fetchScript(d1Ok(1), d1Ok(2))
    vi.stubGlobal('fetch', fetchMock)

    const { body } = await batch(env, ['SELECT 1', '   ', 'SELECT 2'])

    expect(body.results.map((r) => r.sql)).toEqual(['SELECT 1', 'SELECT 2'])
    expect(body.halted).toBe(false)
  })
})

describe('batch NDJSON event sequence', () => {
  it('answers with the application/x-ndjson content type', async () => {
    const env = batchEnv()
    const fetchMock = fetchScript(d1Ok(1))
    vi.stubGlobal('fetch', fetchMock)

    const res = await callWorkerStream(
      env,
      '/api/query/batch',
      postJson({ databaseId: 'db1', statements: ['SELECT 1'] }, { headers: await bearer(env, 'u1') })
    )

    expect(res.headers.get('content-type')).toBe('application/x-ndjson')
  })

  it('emits started → two statements → done, and never starts the third statement on failure', async () => {
    const env = batchEnv()
    const fetchMock = fetchScript(d1Ok(1), d1Error('no such table: t'), d1Ok(3))
    vi.stubGlobal('fetch', fetchMock)

    const { events } = await batch(env, ['SELECT 1', 'SELECT * FROM t', 'SELECT 3'])

    expect(events.map((e) => e.type)).toEqual([
      'started',
      'statement_started',
      'statement_done',
      'statement_started',
      'statement_done',
      'done',
    ])
    expect(events[0]).toMatchObject({
      type: 'started',
      statementCount: 3,
      run_id: null,
      seq: null,
      executed_at: expect.any(Number),
    })
    expect(events[1]).toEqual({ type: 'statement_started', index: 0 })
    expect(events[2]).toMatchObject({
      type: 'statement_done',
      index: 0,
      result: { sql: 'SELECT 1' },
    })
    expect((events[2]!.result as { error?: string }).error).toBeUndefined()
    expect(events[3]).toEqual({ type: 'statement_started', index: 1 })
    expect(events[4]).toMatchObject({
      type: 'statement_done',
      index: 1,
      result: { sql: 'SELECT * FROM t', error: 'no such table: t' },
    })
    expect(events[5]).toEqual({ type: 'done', halted: true, cancelled: false })
    // The third statement never started or finished
    expect(events.some((e) => e.type === 'statement_started' && e.index === 2)).toBe(false)
    expect(events.some((e) => e.type === 'statement_done' && e.index === 2)).toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
})
