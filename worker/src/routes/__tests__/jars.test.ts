import { describe, expect, it } from 'vitest'
import { getMigrations } from '../../lib/migrations'
import {
  MAX_JAR_BYTES,
  UPLOAD_URL_TTL_SECONDS,
  isSafeJarFilename,
  makeJarKey,
  pruneExpiredJarUploads,
  validateSha256,
} from '../../lib/jar-uploads'
import { DEFAULT_R2_BUCKET, presignR2Url, r2BucketName, r2Configured } from '../../lib/r2-presign'
import type { Env } from '../../types'
import { bearer, callWorker, fakeEnv, fakeR2Bucket, postJson } from './fakes'
import { sqliteD1 } from './sqlite-d1'

const SHA = 'a'.repeat(64)

async function createEnv(overrides: Partial<Env> = {}) {
  const { db, sqlite } = sqliteD1()
  for (const migration of getMigrations({ TABLE_PREFIX: '' })) sqlite.exec(migration.sql)
  sqlite.exec(`
    INSERT INTO users (id, email, name, role, created_at, updated_at)
    VALUES ('u1', 'u1@example.com', 'U1', 'member', 0, 0),
           ('u2', 'u2@example.com', 'U2', 'member', 0, 0);
  `)
  const r2 = fakeR2Bucket()
  const env = fakeEnv({ DB: db, SPARK_JARS: r2.bucket, ...overrides })
  return { env, sqlite, r2 }
}

describe('r2-presign', () => {
  it('fails closed on credentials/account and defaults the bucket name to zeta', () => {
    const base = {
      R2_ACCESS_KEY_ID: 'access',
      R2_SECRET_ACCESS_KEY: 'secret',
      CF_ACCOUNT_ID: 'account',
    }
    expect(r2Configured(base)).toBe(true)
    expect(r2Configured({ ...base, R2_ACCESS_KEY_ID: 'x_PLACEHOLDER' })).toBe(false)
    expect(r2Configured({ ...base, R2_SECRET_ACCESS_KEY: '' })).toBe(false)
    expect(r2Configured({ ...base, CF_ACCOUNT_ID: '' })).toBe(false)
    expect(r2BucketName({})).toBe(DEFAULT_R2_BUCKET)
    expect(r2BucketName({ R2_JAR_BUCKET: 'custom' })).toBe('custom')
    expect(r2BucketName({ R2_JAR_BUCKET: 'x_PLACEHOLDER' })).toBe(DEFAULT_R2_BUCKET)
  })

  it('produces a deterministic S3 SigV4 presigned URL with the expected structure', async () => {
    const now = new Date('2026-01-02T03:04:05Z')
    const make = () =>
      presignR2Url({
        method: 'PUT',
        bucket: 'test-jar-bucket',
        key: 'uploads/abc-app.jar',
        host: 'test-account-id.r2.cloudflarestorage.com',
        accessKeyId: 'access-key',
        secretAccessKey: 'secret-key',
        expiresInSeconds: UPLOAD_URL_TTL_SECONDS,
        now,
      })
    const url = await make()
    expect(url).toBe(await make())
    expect(url).toContain('https://test-account-id.r2.cloudflarestorage.com/test-jar-bucket/uploads/abc-app.jar?')
    expect(url).toContain('X-Amz-Algorithm=AWS4-HMAC-SHA256')
    expect(url).toContain('X-Amz-SignedHeaders=host')
    expect(url).toContain(`X-Amz-Expires=${UPLOAD_URL_TTL_SECONDS}`)
    expect(url).toMatch(/X-Amz-Signature=[0-9a-f]{64}$/)
  })
})

describe('jar upload endpoints POST /api/jars/uploads', () => {
  it('presigns an upload URL, completes registration, reuses by hash, and signs a download URL', async () => {
    const { env, r2 } = await createEnv()
    const headers = await bearer(env, 'u1')

    const upload = await callWorker(
      env,
      '/api/jars/uploads',
      postJson({ filename: 'app.jar', size: 10, sha256: SHA }, { headers })
    )
    expect(upload.status).toBe(200)
    const uploadBody = (await upload.json()) as { reused: boolean; upload_url: string; key: string }
    expect(uploadBody.reused).toBe(false)
    expect(uploadBody.upload_url).toContain('test-account-id.r2.cloudflarestorage.com/test-jar-bucket/')
    expect(uploadBody.key.startsWith('uploads/')).toBe(true)

    // 对象尚不存在 → complete 拒绝。
    const missing = await callWorker(
      env,
      '/api/jars/uploads/complete',
      postJson({ key: uploadBody.key, filename: 'app.jar', size: 10, sha256: SHA }, { headers })
    )
    expect(missing.status).toBe(404)

    // 模拟浏览器直传完成后对象存在（size 以 HEAD 为准）。
    r2.objects.set(uploadBody.key, { size: 10 })
    const complete = await callWorker(
      env,
      '/api/jars/uploads/complete',
      postJson({ key: uploadBody.key, filename: 'app.jar', size: 10, sha256: SHA }, { headers })
    )
    expect(complete.status).toBe(201)
    const record = (await complete.json()) as { id: string; size_bytes: number; expires_at: number }
    expect(record.size_bytes).toBe(10)

    // 同 key 重放幂等。
    const replay = await callWorker(
      env,
      '/api/jars/uploads/complete',
      postJson({ key: uploadBody.key, filename: 'app.jar', size: 10, sha256: SHA }, { headers })
    )
    expect(replay.status).toBe(201)
    expect(((await replay.json()) as { id: string }).id).toBe(record.id)

    // 同哈希重选 → 复用，不再签发新上传位。
    const reuse = await callWorker(
      env,
      '/api/jars/uploads',
      postJson({ filename: 'app.jar', size: 10, sha256: SHA }, { headers })
    )
    expect(reuse.status).toBe(200)
    expect(((await reuse.json()) as { reused: boolean }).reused).toBe(true)

    // 提交时现签下载链接。
    const sign = await callWorker(env, `/api/jars/uploads/${record.id}/sign`, postJson({}, { headers }))
    expect(sign.status).toBe(200)
    const signBody = (await sign.json()) as { download_url: string }
    expect(signBody.download_url).toContain('test-account-id.r2.cloudflarestorage.com/test-jar-bucket/')

    // 他人不可见。
    const other = await callWorker(
      env,
      `/api/jars/uploads/${record.id}/sign`,
      postJson({}, { headers: await bearer(env, 'u2') })
    )
    expect(other.status).toBe(404)
  })

  it('rejects oversized uploads with 413 and unconfigured R2 with 503', async () => {
    const { env } = await createEnv()
    const headers = await bearer(env, 'u1')
    const over = await callWorker(
      env,
      '/api/jars/uploads',
      postJson({ filename: 'big.jar', size: MAX_JAR_BYTES + 1, sha256: SHA }, { headers })
    )
    expect(over.status).toBe(413)

    const unconfigured = await createEnv({ R2_ACCESS_KEY_ID: '' })
    const noR2 = await callWorker(
      unconfigured.env,
      '/api/jars/uploads',
      postJson({ filename: 'app.jar', size: 10, sha256: SHA }, { headers: await bearer(unconfigured.env, 'u1') })
    )
    expect(noR2.status).toBe(503)
  })

  it('returns 410 for expired records and prunes expired objects together with their rows', async () => {
    const { env, sqlite, r2 } = await createEnv()
    const headers = await bearer(env, 'u1')
    const upload = await callWorker(
      env,
      '/api/jars/uploads',
      postJson({ filename: 'app.jar', size: 5, sha256: SHA }, { headers })
    )
    const { key } = (await upload.json()) as { key: string }
    r2.objects.set(key, { size: 5 })
    await callWorker(
      env,
      '/api/jars/uploads/complete',
      postJson({ key, filename: 'app.jar', size: 5, sha256: SHA }, { headers })
    )

    // 把该行改为已过期，对象仍在 → sign 410，清理应同删对象与行。
    sqlite.exec(`UPDATE spark_jar_uploads SET expires_at = 1`)
    const rows = sqlite.prepare('SELECT id FROM spark_jar_uploads').all() as Array<{ id: string }>
    const sign = await callWorker(env, `/api/jars/uploads/${rows[0]!.id}/sign`, postJson({}, { headers }))
    expect(sign.status).toBe(410)

    await pruneExpiredJarUploads(env)
    expect(r2.objects.has(key)).toBe(false)
    expect((sqlite.prepare('SELECT COUNT(*) AS n FROM spark_jar_uploads').all() as Array<{ n: number }>)[0]!.n).toBe(0)
  })

  it('scopes keys per user, signs content-length, and deletes oversized objects on 413', async () => {
    const { env, r2 } = await createEnv()
    const u1Headers = await bearer(env, 'u1')
    const u2Headers = await bearer(env, 'u2')

    const upload = await callWorker(
      env,
      '/api/jars/uploads',
      postJson({ filename: 'app.jar', size: 123, sha256: SHA }, { headers: u1Headers })
    )
    expect(upload.status).toBe(200)
    const { key, upload_url } = (await upload.json()) as { key: string; upload_url: string }
    expect(key.startsWith('uploads/u1/')).toBe(true)
    expect(upload_url).toContain('X-Amz-SignedHeaders=content-length%3Bhost')

    // u2 cannot claim u1's key
    r2.objects.set(key, { size: 123 })
    const steal = await callWorker(
      env,
      '/api/jars/uploads/complete',
      postJson({ key, filename: 'app.jar', size: 123, sha256: SHA }, { headers: u2Headers })
    )
    expect(steal.status).toBe(400)

    // Oversized R2 object is deleted on complete 413
    r2.objects.set(key, { size: MAX_JAR_BYTES + 1 })
    const tooBig = await callWorker(
      env,
      '/api/jars/uploads/complete',
      postJson({ key, filename: 'app.jar', size: 123, sha256: SHA }, { headers: u1Headers })
    )
    expect(tooBig.status).toBe(413)
    expect(r2.objects.has(key)).toBe(false)
  })
})

describe('jar upload endpoint GET /api/jars/uploads', () => {
  it("lists only the caller's unexpired records, newest first, with the frozen-contract fields", async () => {
    const { env, sqlite } = await createEnv()
    sqlite.exec(`
      INSERT INTO spark_jar_uploads (id, user_id, key, filename, size_bytes, sha256, expires_at, created_at)
      VALUES
        ('r1', 'u1', 'uploads/r1.jar', 'a.jar', 10, '${SHA}', 9999999999, 100),
        ('r2', 'u1', 'uploads/r2.jar', 'b.jar', 20, '${SHA}', 9999999999, 200),
        ('r3', 'u1', 'uploads/r3.jar', 'expired.jar', 30, '${SHA}', 1, 300),
        ('r4', 'u2', 'uploads/r4.jar', 'other.jar', 40, '${SHA}', 9999999999, 400);
    `)

    const res = await callWorker(env, '/api/jars/uploads', { headers: await bearer(env, 'u1') })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { results: Array<Record<string, unknown>> }
    expect(body.results).toHaveLength(2)
    expect(body.results[0]).toEqual({
      id: 'r2',
      filename: 'b.jar',
      size_bytes: 20,
      expires_at: 9999999999,
      created_at: 200,
    })
    expect(body.results[1]).toEqual({
      id: 'r1',
      filename: 'a.jar',
      size_bytes: 10,
      expires_at: 9999999999,
      created_at: 100,
    })
    // 契约字段恰好这五个，不泄漏 sha256 / key / user_id。
    expect(Object.keys(body.results[0]!).sort()).toEqual(['created_at', 'expires_at', 'filename', 'id', 'size_bytes'])

    // 他人记录不可见：u2 只看到自己的记录。
    const other = await callWorker(env, '/api/jars/uploads', { headers: await bearer(env, 'u2') })
    const otherBody = (await other.json()) as { results: Array<{ id: string }> }
    expect(otherBody.results).toHaveLength(1)
    expect(otherBody.results[0]!.id).toBe('r4')
  })
})

describe('jar upload helpers', () => {
  it('validates filenames and sha256', () => {
    expect(isSafeJarFilename('app.jar')).toBe(true)
    expect(isSafeJarFilename('a/../b.jar')).toBe(false)
    expect(isSafeJarFilename('..\\evil.jar')).toBe(false)
    expect(isSafeJarFilename('')).toBe(false)
    expect(validateSha256(SHA)).toBe(true)
    expect(validateSha256('not-hex')).toBe(false)
    expect(makeJarKey('app.jar')).toMatch(/^uploads\/[0-9a-f-]+-app\.jar$/)
  })
})
