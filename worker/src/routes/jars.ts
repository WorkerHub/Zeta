import { type Context, Hono } from 'hono'
import { checkRateLimit } from '../lib/auth'
import { now, tables } from '../lib/db'
import {
  DOWNLOAD_URL_TTL_SECONDS,
  MAX_JAR_BYTES,
  UPLOAD_URL_TTL_SECONDS,
  deleteJarObject,
  findReusableUpload,
  headJarObject,
  insertJarUpload,
  isSafeJarFilename,
  isValidJarKey,
  makeJarKey,
  signJarUrl,
  validateSha256,
} from '../lib/jar-uploads'
import { r2Configured } from '../lib/r2-presign'
import { requireAuth } from '../middleware/auth'
import type { Env, SparkJarUploadRow, Variables } from '../types'

// ── Spark 作业 jar 本地上传（#58 + 最近上传列表补漏） ─────────────────────────────────────────
// 挂 /api/jars，账号级（不绑定具体 Spark 数据库）。浏览器直传 R2（预签名 PUT，不经 Worker 中转），
// 登记后提交时现签短效下载链接。所有读写按 user_id 过滤，他人不可见。
//
// 冻结契约（#59 前端唯一依据）：
//   POST /api/jars/uploads           签发预签名 PUT URL；返回 { reused, upload_url?, key, record? }
//   POST /api/jars/uploads/complete  对象上传完成后登记（201）；返回 { id, filename, size_bytes, sha256, expires_at }
//   POST /api/jars/uploads/:id/sign  现签短效下载 URL；返回 { download_url, expires_at }
//   GET  /api/jars/uploads           最近上传列表：只含本人 expires_at > now() 的记录，按 created_at DESC；
//                                    返回 { results: [{ id, filename, size_bytes, expires_at, created_at }] }

const jars = new Hono<{ Bindings: Env; Variables: Variables }>()
jars.use('*', requireAuth)

type Ctx = Context<{ Bindings: Env; Variables: Variables }>

const recordDto = (row: SparkJarUploadRow) => ({
  id: row.id,
  filename: row.filename,
  size_bytes: row.size_bytes,
  sha256: row.sha256,
  expires_at: row.expires_at,
})

const OVER_LIMIT_ERROR = '文件超过 100MB 上限，请改走 Cbox 或白名单目录。'
const MAX_ACTIVE_UPLOADS_PER_USER = 50
const MAX_ACTIVE_BYTES_PER_USER = 500 * 1024 * 1024

function r2Unconfigured(c: Ctx) {
  return c.json({ error: 'jar upload is not configured' }, 503)
}

jars.get('/uploads', async (c) => {
  const T = tables(c.env)
  const rows = await c.env.DB.prepare(
    `SELECT id, filename, size_bytes, expires_at, created_at FROM ${T.spark_jar_uploads}
     WHERE user_id = ?1 AND expires_at > ?2
     ORDER BY created_at DESC
     LIMIT 100`
  )
    .bind(c.get('userId'), now())
    .all<{ id: string; filename: string; size_bytes: number; expires_at: number; created_at: number }>()
  return c.json({ results: rows.results })
})

jars.post('/uploads', async (c) => {
  if (!r2Configured(c.env)) return r2Unconfigured(c)

  const userId = c.get('userId')
  if (!(await checkRateLimit(c.env, `jar-upload:${userId}`, 30, 3600))) {
    return c.json({ error: 'Too many upload requests. Try again later.' }, 429)
  }

  const body = await c.req.json<{ filename?: unknown; size?: unknown; sha256?: unknown }>().catch(() => null)
  if (!body) return c.json({ error: 'Invalid body' }, 400)

  const filename = typeof body.filename === 'string' ? body.filename.trim() : ''
  if (!isSafeJarFilename(filename)) return c.json({ error: 'filename is invalid' }, 400)

  if (typeof body.size !== 'number' || !Number.isInteger(body.size) || body.size <= 0) {
    return c.json({ error: 'size must be a positive integer' }, 400)
  }
  if (body.size > MAX_JAR_BYTES) return c.json({ error: OVER_LIMIT_ERROR }, 413)
  if (!validateSha256(body.sha256)) {
    return c.json({ error: 'sha256 must be a 64-char lowercase hex string' }, 400)
  }

  // 同账号同哈希未过期且对象仍存在 → 复用，跳过传输。
  const reusable = await findReusableUpload(c.env, userId, body.sha256)
  if (reusable) {
    const head = await headJarObject(c.env, reusable.key)
    if (head.exists && head.size <= MAX_JAR_BYTES) return c.json({ reused: true, record: recordDto(reusable) })
  }

  // Per-user active upload count and storage quota
  const T = tables(c.env)
  const usage = await c.env.DB.prepare(
    `SELECT COUNT(*) AS count, COALESCE(SUM(size_bytes), 0) AS bytes FROM ${T.spark_jar_uploads}
     WHERE user_id = ?1 AND expires_at > ?2`
  )
    .bind(userId, now())
    .first<{ count: number; bytes: number }>()
  if (
    (usage?.count ?? 0) >= MAX_ACTIVE_UPLOADS_PER_USER ||
    (usage?.bytes ?? 0) + body.size > MAX_ACTIVE_BYTES_PER_USER
  ) {
    return c.json({ error: 'Upload quota exceeded' }, 429)
  }

  const key = makeJarKey(filename, userId)
  const uploadUrl = await signJarUrl(c.env, 'PUT', key, UPLOAD_URL_TTL_SECONDS, body.size)
  if (!uploadUrl) return r2Unconfigured(c)
  return c.json({ reused: false, upload_url: uploadUrl, key })
})

jars.post('/uploads/complete', async (c) => {
  if (!r2Configured(c.env)) return r2Unconfigured(c)

  const userId = c.get('userId')
  const body = await c.req
    .json<{ key?: unknown; filename?: unknown; size?: unknown; sha256?: unknown }>()
    .catch(() => null)
  if (!body) return c.json({ error: 'Invalid body' }, 400)

  if (typeof body.key !== 'string' || !isValidJarKey(body.key, userId)) {
    return c.json({ error: 'key is invalid' }, 400)
  }
  const filename = typeof body.filename === 'string' ? body.filename.trim() : ''
  if (!isSafeJarFilename(filename)) return c.json({ error: 'filename is invalid' }, 400)
  if (!validateSha256(body.sha256)) {
    return c.json({ error: 'sha256 must be a 64-char lowercase hex string' }, 400)
  }

  const head = await headJarObject(c.env, body.key)
  if (!head.exists) return c.json({ error: 'object not found' }, 404)
  if (head.size > MAX_JAR_BYTES) {
    await deleteJarObject(c.env, body.key)
    return c.json({ error: OVER_LIMIT_ERROR }, 413)
  }

  const row = await insertJarUpload(c.env, {
    userId,
    key: body.key,
    filename,
    sizeBytes: head.size,
    sha256: body.sha256,
  })
  if (!row) return c.json({ error: 'Upload key already registered' }, 409)
  return c.json(recordDto(row), 201)
})

jars.post('/uploads/:id/sign', async (c) => {
  if (!r2Configured(c.env)) return r2Unconfigured(c)

  const T = tables(c.env)
  const row = await c.env.DB.prepare(`SELECT * FROM ${T.spark_jar_uploads} WHERE id = ?1 AND user_id = ?2`)
    .bind(c.req.param('id'), c.get('userId'))
    .first<SparkJarUploadRow>()
  if (!row) return c.json({ error: 'Not found' }, 404)

  if (row.expires_at <= now()) return c.json({ error: 'expired' }, 410)
  const head = await headJarObject(c.env, row.key)
  if (!head.exists) return c.json({ error: 'expired' }, 410)
  if (head.size > MAX_JAR_BYTES) {
    await deleteJarObject(c.env, row.key)
    return c.json({ error: OVER_LIMIT_ERROR }, 413)
  }

  const downloadUrl = await signJarUrl(c.env, 'GET', row.key, DOWNLOAD_URL_TTL_SECONDS)
  if (!downloadUrl) return r2Unconfigured(c)
  return c.json({ download_url: downloadUrl, expires_at: row.expires_at })
})

export default jars
