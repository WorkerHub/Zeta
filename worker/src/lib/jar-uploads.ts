import type { Env, SparkJarUploadRow } from '../types'
import { now, tables } from './db'
import { uuid } from './id'
import { r2Configured, signR2Url } from './r2-presign'

// ── Spark 作业 jar 本地上传：域逻辑 + 7 天清理 ────────────────────────────────────────────────
// 上传记录表 spark_jar_uploads（schema_v13）与 R2 对象是同一份存储事实：登记只在对象确实存在
// 之后发生（POST /uploads/complete 先 HEAD），清理同时删对象与登记行。7 天保留与作业日志归档
// 同口径，挂在 #56 已落地的同一 scheduled handler / waker 回调里（见 worker/src/index.ts）。

export const MAX_JAR_BYTES = 100 * 1024 * 1024
export const JAR_RETENTION_SECONDS = 7 * 24 * 60 * 60
export const UPLOAD_URL_TTL_SECONDS = 15 * 60
export const DOWNLOAD_URL_TTL_SECONDS = 60 * 60

const UPLOAD_KEY_PREFIX = 'uploads/'

export const SHA256_RE = /^[0-9a-f]{64}$/

export function isSafeJarFilename(filename: string): boolean {
  if (filename.length === 0 || filename.length > 255) return false
  if (filename.includes('/') || filename.includes('\\')) return false
  if (filename.includes('..')) return false
  return true
}

// 生成一个不可猜的 R2 对象键：uploads/<userId>/<uuid>-<safe-basename>（未传 userId 时保持 uploads/<uuid>-<safe-basename>）。
// 调用方保证 filename 已通过校验。
export function makeJarKey(filename: string, userId?: string): string {
  const scope = userId ? `${userId}/` : ''
  return `${UPLOAD_KEY_PREFIX}${scope}${uuid()}-${filename}`
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

export function isValidJarKey(key: string, userId?: string): boolean {
  if (key.includes('..') || key.includes('\\') || hasControlChar(key)) return false
  const prefix = userId ? `${UPLOAD_KEY_PREFIX}${userId}/` : UPLOAD_KEY_PREFIX
  return key.startsWith(prefix) && key.length > prefix.length
}

export function validateSha256(value: unknown): value is string {
  return typeof value === 'string' && SHA256_RE.test(value)
}

// 对象是否存在与真实大小。R2 读取失败一律视为不存在（fail closed，不落坏记录）。
export async function headJarObject(
  env: Env,
  key: string
): Promise<{ exists: true; size: number } | { exists: false }> {
  try {
    const object = await env.SPARK_JARS.head(key)
    if (!object) return { exists: false }
    return { exists: true, size: object.size }
  } catch (err) {
    console.error(`R2 head failed: ${err instanceof Error ? err.message : String(err)}`)
    return { exists: false }
  }
}

export async function deleteJarObject(env: Env, key: string): Promise<void> {
  try {
    await env.SPARK_JARS.delete(key)
  } catch (err) {
    console.error(`R2 delete failed: ${err instanceof Error ? err.message : String(err)}`)
  }
}

// 查找同账号同哈希的未过期记录（复用判定）。对象存在性由路由层复核。
export async function findReusableUpload(env: Env, userId: string, sha256: string): Promise<SparkJarUploadRow | null> {
  const T = tables(env)
  const row = await env.DB.prepare(
    `SELECT * FROM ${T.spark_jar_uploads} WHERE user_id = ?1 AND sha256 = ?2 AND expires_at > ?3`
  )
    .bind(userId, sha256, now())
    .first<SparkJarUploadRow>()
  return row ?? null
}

// 登记上传（POST /uploads/complete 用）。`key` 唯一，冲突时读回已有行，幂等。
export async function insertJarUpload(
  env: Env,
  input: { userId: string; key: string; filename: string; sizeBytes: number; sha256: string }
): Promise<SparkJarUploadRow | null> {
  const T = tables(env)
  const id = uuid()
  const ts = now()
  await env.DB.prepare(
    `INSERT INTO ${T.spark_jar_uploads} (id, user_id, key, filename, size_bytes, sha256, expires_at, created_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
     ON CONFLICT(key) DO NOTHING`
  )
    .bind(id, input.userId, input.key, input.filename, input.sizeBytes, input.sha256, ts + JAR_RETENTION_SECONDS, ts)
    .run()

  const row = await env.DB.prepare(`SELECT * FROM ${T.spark_jar_uploads} WHERE key = ?1 AND user_id = ?2`)
    .bind(input.key, input.userId)
    .first<SparkJarUploadRow>()
  return row ?? null
}

// 清理已过 7 天保留期的上传：先删 R2 对象，再删登记行（带 expires_at 守卫，重试安全，只删
// 确已过期的旧行）。未配置 R2 时直接返回，不报错、不阻塞 #56 既有日志归档清理。
export async function pruneExpiredJarUploads(env: Env): Promise<void> {
  if (!r2Configured(env)) return
  const T = tables(env)
  const cutoff = now()
  const rows = await env.DB.prepare(`SELECT id, key, expires_at FROM ${T.spark_jar_uploads} WHERE expires_at < ?1`)
    .bind(cutoff)
    .all<{ id: string; key: string; expires_at: number }>()
  for (const row of rows.results) {
    await deleteJarObject(env, row.key)
    await env.DB.prepare(`DELETE FROM ${T.spark_jar_uploads} WHERE id = ?1 AND expires_at < ?2`)
      .bind(row.id, cutoff)
      .run()
  }
}

// 供路由直接复用的预签名入口（PUT / GET），null 表示未配置。
export async function signJarUrl(
  env: Env,
  method: 'PUT' | 'GET',
  key: string,
  expiresInSeconds: number,
  contentLength?: number
): Promise<string | null> {
  return signR2Url(env, { method, key, expiresInSeconds, contentLength })
}
