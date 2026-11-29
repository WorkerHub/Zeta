import { describe, expect, it } from 'vitest'
import { getMigrations } from '../../lib/migrations'
import { buildSignaturePayload, CALLBACK_SIGNATURE_PREFIX, WAKER_CLEANUP_JOB_NAME } from '../../lib/waker'
import type { Env } from '../../types'
import { callWorker, fakeEnv } from './fakes'
import { sqliteD1 } from './sqlite-d1'

const SECRET = 'waker-test-signing-key'

async function signedRequest(
  secret: string,
  body: Record<string, unknown>
): Promise<{ headers: Record<string, string>; body: string }> {
  const rawBody = JSON.stringify(body)
  const timestamp = String(Math.floor(Date.now() / 1000))
  const executionId = typeof body.executionId === 'string' ? body.executionId : 'exec-1'
  const jobId = typeof body.jobId === 'string' ? body.jobId : 'job-1'
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  )
  const sig = await crypto.subtle.sign(
    'HMAC',
    key,
    new TextEncoder().encode(buildSignaturePayload({ timestamp, executionId, jobId, body: rawBody }))
  )
  const hex = Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
  return {
    headers: {
      'Content-Type': 'application/json',
      'X-Waker-Timestamp': timestamp,
      'X-Waker-Execution-Id': executionId,
      'X-Waker-Job-Id': jobId,
      'X-Waker-Signature': `${CALLBACK_SIGNATURE_PREFIX}${hex}`,
    },
    body: rawBody,
  }
}

async function createEnv(key?: string): Promise<{ env: Env; sqlite: ReturnType<typeof sqliteD1>['sqlite'] }> {
  const { db, sqlite } = sqliteD1()
  for (const migration of getMigrations({ TABLE_PREFIX: '' })) sqlite.exec(migration.sql)
  const env = fakeEnv({ DB: db, ...(key === undefined ? {} : { WAKER_SIGNING_KEY: key }) })
  return { env, sqlite }
}

describe('waker callback POST /_waker/execute', () => {
  it('fail-closed 500 signing_key_missing when no key is configured', async () => {
    const { env } = await createEnv()
    const req = await signedRequest(SECRET, {
      protocolVersion: 2,
      executionId: 'exec-1',
      jobId: 'job-1',
      jobName: WAKER_CLEANUP_JOB_NAME,
      scheduledFor: Date.now(),
    })
    const res = await callWorker(env, '/_waker/execute', { method: 'POST', headers: req.headers, body: req.body })
    expect(res.status).toBe(500)
    expect(await res.json()).toMatchObject({ ok: false, error: { code: 'signing_key_missing' } })
  })

  it('runs the cleanup once and answers duplicate on a retry with the same executionId', async () => {
    const { env, sqlite } = await createEnv(SECRET)
    const old = Math.floor(Date.now() / 1000) - 8 * 24 * 60 * 60
    sqlite.exec(`
      INSERT INTO users (id, email, name, role, created_at, updated_at)
      VALUES ('u1', 'u1@example.com', 'U1', 'member', 0, 0);
      INSERT INTO d1_databases (id, name, binding_name, created_at)
      VALUES ('db1', 'one', 'spark:db1', 0);
      INSERT INTO livy_batches (id, database_id, batch_id, user_id, file, class_name, created_at, status, log_body, log_truncated, log_archived_at)
      VALUES ('b1', 'db1', 1, 'u1', 'f', NULL, 0, 'success', 'old-body', 0, ${old});
    `)

    const body = {
      protocolVersion: 2,
      executionId: 'exec-1',
      jobId: 'job-1',
      jobName: WAKER_CLEANUP_JOB_NAME,
      scheduledFor: Date.now(),
    }
    const req = await signedRequest(SECRET, body)

    const first = await callWorker(env, '/_waker/execute', { method: 'POST', headers: req.headers, body: req.body })
    expect(first.status).toBe(200)
    expect(await first.json()).toMatchObject({ ok: true })

    const rows = sqlite.prepare('SELECT log_body FROM livy_batches WHERE id = ?').all('b1') as Array<{
      log_body: string | null
    }>
    expect(rows[0]?.log_body).toBeNull()

    const second = await callWorker(env, '/_waker/execute', { method: 'POST', headers: req.headers, body: req.body })
    expect(second.status).toBe(200)
    expect(await second.json()).toMatchObject({ ok: true, duplicate: true })
  })

  it('answers 404 unknown_job for an unregistered job name', async () => {
    const { env } = await createEnv(SECRET)
    const body = {
      protocolVersion: 2,
      executionId: 'exec-2',
      jobId: 'job-2',
      jobName: 'some-other-job',
      scheduledFor: Date.now(),
    }
    const req = await signedRequest(SECRET, body)
    const res = await callWorker(env, '/_waker/execute', { method: 'POST', headers: req.headers, body: req.body })
    expect(res.status).toBe(404)
    expect(await res.json()).toMatchObject({ ok: false, error: { code: 'unknown_job' } })
  })
})
