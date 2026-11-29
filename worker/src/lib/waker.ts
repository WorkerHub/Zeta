import type { Env } from '../types'
import { tables } from './db'

// ── waker 回调（冻结契约 v2）与三态调度判定 ──────────────────────────────────────────────────
// 协议按组织 waker 客户端 SDK 的冻结契约落地（tech-scheme §8），与 Ciki 的
// worker/src/waker/protocol.ts + verify.ts、worker/src/core/waker-gate.ts 逐字对齐。签名头名、
// 签名材料拼接、时间窗、错误码与 executionId 去重都是契约，不得偏离——接上平台 waker 后若这里
// 有任何一个细节对不上，清理会验签失败、静默不跑。

/** 协议版本号（签名头前缀 `v2=` 的来源）。 */
export const CALLBACK_PROTOCOL_VERSION = 2

/** 下游挂载路径 + endpoint（平台 POST 的完整路径）。 */
export const CALLBACK_PATH = '/_waker/execute'

/** 签名头前缀：`v2=<hex>`。 */
export const CALLBACK_SIGNATURE_PREFIX = `v${CALLBACK_PROTOCOL_VERSION}=`

/** 时间窗（秒）：`|now - X-Waker-Timestamp| > 300` 视为重放/过期请求，必须拒收。 */
export const CALLBACK_TIMESTAMP_TOLERANCE_SECONDS = 300

/** 参与签名的 HTTP 头名（冻结）。 */
export const CALLBACK_HEADERS = {
  timestamp: 'X-Waker-Timestamp',
  executionId: 'X-Waker-Execution-Id',
  jobId: 'X-Waker-Job-Id',
  signature: 'X-Waker-Signature',
} as const

/** 本项目的唯一 waker 任务名（清理驱动日志归档正文）。平台侧按此名注册。 */
export const WAKER_CLEANUP_JOB_NAME = 'log-archive-cleanup'

/** 签名规范串（冻结，逐字节拼接）：`<timestamp>\n<executionId>\n<jobId>\n<rawBody>`。 */
export function buildSignaturePayload(input: {
  timestamp: string
  executionId: string
  jobId: string
  body: string
}): string {
  return `${input.timestamp}\n${input.executionId}\n${input.jobId}\n${input.body}`
}

// ── WAKER_SIGNING_KEY 三态（唯一判定处，两个入口都从这里取，绝不各写一套） ──────────────────
//   unconfigured（未配置）→ 官方 Cron 执行清理，回调口 fail closed（500 signing_key_missing）；
//   disabled（显式关闭，保留值 `false`，大小写敏感）→ 两个入口都不自动跑，回调口同样 fail closed；
//   configured（已配置）→ waker 回调接管，scheduled() 自行跳过。
// 「未配置」= 非字符串 / trim 后为空 / 仍是 `*_PLACEHOLDER` 模板值；`false` 只在判定层识别，
// 绝不作为验签钥交给 waker。
const WAKER_SIGNING_KEY_DISABLED = 'false'

export type WakerGateState = 'unconfigured' | 'disabled' | 'configured'

function normalizeKey(raw: string | undefined): string | null {
  if (typeof raw !== 'string') return null
  const key = raw.trim()
  if (key.length === 0) return null
  if (key.endsWith('_PLACEHOLDER')) return null
  return key
}

export function wakerGateState(env: Pick<Env, 'WAKER_SIGNING_KEY'>): WakerGateState {
  const key = normalizeKey(env.WAKER_SIGNING_KEY)
  if (key === null) return 'unconfigured'
  if (key === WAKER_SIGNING_KEY_DISABLED) return 'disabled'
  return 'configured'
}

export function wakerSigningKey(env: Pick<Env, 'WAKER_SIGNING_KEY'>): string | null {
  const key = normalizeKey(env.WAKER_SIGNING_KEY)
  if (key === null || key === WAKER_SIGNING_KEY_DISABLED) return null
  return key
}

// ── 验签（冻结：v2= 前缀 + 多字段签名材料 + 300s 时间窗 + 常量时间 HMAC） ─────────────────────

export type SignatureFailureReason =
  | 'missing_signature'
  | 'malformed_signature'
  | 'missing_signed_field'
  | 'stale_timestamp'
  | 'bad_signature'

export type SignatureVerification = { ok: true } | { ok: false; reason: SignatureFailureReason }

export interface VerifySignatureInput {
  secret: string
  signature: string
  timestamp: string
  executionId: string
  jobId: string
  body: string
  now?: number
  toleranceSeconds?: number
}

function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length === 0 || hex.length % 2 !== 0) return null
  const bytes = new Uint8Array(hex.length / 2)
  for (let index = 0; index < bytes.length; index += 1) {
    const byte = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16)
    if (Number.isNaN(byte)) return null
    bytes[index] = byte
  }
  return bytes
}

export async function verifyWakerSignature(input: VerifySignatureInput): Promise<SignatureVerification> {
  if (input.signature.length === 0) return { ok: false, reason: 'missing_signature' }
  if (input.executionId.length === 0 || input.jobId.length === 0 || input.timestamp.length === 0) {
    return { ok: false, reason: 'missing_signed_field' }
  }

  if (!input.signature.startsWith(CALLBACK_SIGNATURE_PREFIX)) {
    return { ok: false, reason: 'malformed_signature' }
  }
  const provided = hexToBytes(input.signature.slice(CALLBACK_SIGNATURE_PREFIX.length))
  if (provided === null || provided.length !== 32) {
    return { ok: false, reason: 'malformed_signature' }
  }

  const timestampSeconds = Number(input.timestamp)
  if (!Number.isFinite(timestampSeconds)) return { ok: false, reason: 'malformed_signature' }

  const now = input.now ?? Date.now()
  const tolerance = input.toleranceSeconds ?? CALLBACK_TIMESTAMP_TOLERANCE_SECONDS
  if (Math.abs(now / 1000 - timestampSeconds) > tolerance) {
    return { ok: false, reason: 'stale_timestamp' }
  }

  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(input.secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify']
  )

  const valid = await crypto.subtle.verify(
    'HMAC',
    key,
    provided,
    new TextEncoder().encode(buildSignaturePayload(input))
  )
  return valid ? { ok: true } : { ok: false, reason: 'bad_signature' }
}

// ── executionId 幂等账本（`waker_executions`，schema_v12） ─────────────────────────────────────
// 认领的原子性交给 SQLite `ON CONFLICT DO NOTHING` + `meta.changes`，不做「先查后写」。成功留存
// 响应体供重复投递回放；失败释放占位让平台重试真正重跑；`claimed` 占位超时接管（上次执行崩溃）。

const WAKER_STALE_CLAIM_MS = 600_000

export interface WakerExecutionClaim {
  claimed: boolean
  existing: { response: Record<string, unknown> | null } | null
}

export async function claimWakerExecution(
  env: Env,
  input: { executionId: string; jobId: string; jobName: string; scheduledFor: number }
): Promise<WakerExecutionClaim> {
  const T = tables(env)
  const claimedAt = Date.now()
  const insert = await env.DB.prepare(
    `INSERT INTO ${T.waker_executions} (execution_id, job_id, job_name, scheduled_for, status, response_json, claimed_at, completed_at)
     VALUES (?1, ?2, ?3, ?4, 'claimed', NULL, ?5, NULL)
     ON CONFLICT(execution_id) DO NOTHING`
  )
    .bind(input.executionId, input.jobId, input.jobName, input.scheduledFor, claimedAt)
    .run()

  if ((insert.meta?.changes ?? 0) > 0) return { claimed: true, existing: null }

  const existing = await env.DB.prepare(
    `SELECT status, response_json, claimed_at FROM ${T.waker_executions} WHERE execution_id = ?1`
  )
    .bind(input.executionId)
    .first<{ status: string; response_json: string | null; claimed_at: number }>()

  if (existing !== null && existing.status === 'claimed' && claimedAt - existing.claimed_at > WAKER_STALE_CLAIM_MS) {
    const takeover = await env.DB.prepare(
      `UPDATE ${T.waker_executions} SET claimed_at = ?1 WHERE execution_id = ?2 AND status = 'claimed' AND claimed_at = ?3`
    )
      .bind(claimedAt, input.executionId, existing.claimed_at)
      .run()
    if ((takeover.meta?.changes ?? 0) > 0) return { claimed: true, existing: null }
  }

  const response =
    existing?.response_json == null ? null : (JSON.parse(existing.response_json) as Record<string, unknown>)
  return { claimed: false, existing: { response } }
}

export async function completeWakerExecution(
  env: Env,
  executionId: string,
  response: Record<string, unknown>
): Promise<void> {
  const T = tables(env)
  await env.DB.prepare(
    `UPDATE ${T.waker_executions} SET status = 'succeeded', response_json = ?1, completed_at = ?2 WHERE execution_id = ?3`
  )
    .bind(JSON.stringify(response), Date.now(), executionId)
    .run()
}

export async function releaseWakerExecution(env: Env, executionId: string): Promise<void> {
  const T = tables(env)
  await env.DB.prepare(`DELETE FROM ${T.waker_executions} WHERE execution_id = ?1 AND status = 'claimed'`)
    .bind(executionId)
    .run()
}
