import type { Env } from '../types'

// ── R2 S3 SigV4 预签名（上传 / 下载） ─────────────────────────────────────────────────────────
// 浏览器直传与 Livy 自拉都不经过 Worker：上传签发 PUT、提交时签发 GET，都是自包含的 S3 SigV4
// 预签名 URL。签名需要 R2 API Token（Access Key ID + Secret Access Key）；对象管理（HEAD/DELETE）
// 走 R2 绑定（lib/jar-uploads.ts），不在这里做。region 固定 `auto`、service 固定 `s3`，payload
// 用 `UNSIGNED-PAYLOAD`（预签名场景不在 Worker 里哈希请求体）。

const PLACEHOLDER = /_PLACEHOLDER$/

// 默认桶名（指挥官授权写进代码：项目名，非敏感）。部署未配 R2_JAR_BUCKET 时，绑定与预签名
// 都落到这个桶；配了则用配的值，二者必须一致。
export const DEFAULT_R2_BUCKET = 'zeta'

// 三态 fail-closed：签名凭证、账号 ID 任一缺失/占位即视为未配置，接口 503、清理 no-op。
// 桶名有默认值，不参与判定。
export function r2Configured(env: Pick<Env, 'R2_ACCESS_KEY_ID' | 'R2_SECRET_ACCESS_KEY' | 'CF_ACCOUNT_ID'>): boolean {
  const values = [env.R2_ACCESS_KEY_ID, env.R2_SECRET_ACCESS_KEY, env.CF_ACCOUNT_ID]
  return values.every((value) => typeof value === 'string' && value.trim() !== '' && !PLACEHOLDER.test(value.trim()))
}

export function r2BucketName(env: Pick<Env, 'R2_JAR_BUCKET'>): string {
  const name = env.R2_JAR_BUCKET?.trim()
  if (!name || PLACEHOLDER.test(name)) return DEFAULT_R2_BUCKET
  return name
}

export function r2Host(env: Pick<Env, 'CF_ACCOUNT_ID'>): string | null {
  const accountId = env.CF_ACCOUNT_ID?.trim()
  if (!accountId || PLACEHOLDER.test(accountId)) return null
  return `${accountId}.r2.cloudflarestorage.com`
}

function r2Credentials(
  env: Pick<Env, 'R2_ACCESS_KEY_ID' | 'R2_SECRET_ACCESS_KEY'>
): { accessKeyId: string; secretAccessKey: string } | null {
  const accessKeyId = env.R2_ACCESS_KEY_ID?.trim()
  const secretAccessKey = env.R2_SECRET_ACCESS_KEY?.trim()
  if (!accessKeyId || !secretAccessKey || PLACEHOLDER.test(accessKeyId) || PLACEHOLDER.test(secretAccessKey)) {
    return null
  }
  return { accessKeyId, secretAccessKey }
}

const textEncoder = new TextEncoder()

function bytes(value: string | Uint8Array): Uint8Array {
  return typeof value === 'string' ? textEncoder.encode(value) : value
}

function hex(value: Uint8Array): string {
  let out = ''
  for (const b of value) out += b.toString(16).padStart(2, '0')
  return out
}

async function sha256Hex(value: string | Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes(value))
  return hex(new Uint8Array(digest))
}

async function hmacSha256(keyBytes: Uint8Array, value: string | Uint8Array): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const signature = await crypto.subtle.sign('HMAC', key, bytes(value))
  return new Uint8Array(signature)
}

// AWS SigV4 canonical 编码：encodeURIComponent 之外还要把 ! ' ( ) * 转成 %XX。
function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
}

// 路径风格：/bucket/key，每一段分别编码，`/` 保留为分隔符。
function canonicalUri(bucket: string, key: string): string {
  return `/${[bucket, ...key.split('/')].map(encodeRfc3986).join('/')}`
}

export interface PresignR2Input {
  method: 'PUT' | 'GET'
  bucket: string
  key: string
  host: string
  accessKeyId: string
  secretAccessKey: string
  expiresInSeconds: number
  /** When set on PUT, binds `content-length` into the SigV4 signature so R2 rejects mismatched sizes. */
  contentLength?: number
  now?: Date
}

export async function presignR2Url(input: PresignR2Input): Promise<string> {
  const now = input.now ?? new Date()
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '')
  const dateStamp = amzDate.slice(0, 8)
  const region = 'auto'
  const service = 's3'
  const scope = `${dateStamp}/${region}/${service}/aws4_request`
  const credential = `${input.accessKeyId}/${scope}`

  const headersToSign: Array<[string, string]> = [['host', input.host]]
  if (input.method === 'PUT' && typeof input.contentLength === 'number' && Number.isInteger(input.contentLength)) {
    headersToSign.push(['content-length', String(input.contentLength)])
  }
  headersToSign.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  const signedHeaders = headersToSign.map(([k]) => k).join(';')
  const canonicalHeaders = `${headersToSign.map(([k, v]) => `${k}:${v}`).join('\n')}\n`

  const query: Record<string, string> = {
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': credential,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(input.expiresInSeconds),
    'X-Amz-SignedHeaders': signedHeaders,
  }

  const canonicalQueryString = Object.entries(query)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => `${encodeRfc3986(key)}=${encodeRfc3986(value)}`)
    .join('&')

  const canonicalRequest = [
    input.method,
    canonicalUri(input.bucket, input.key),
    canonicalQueryString,
    canonicalHeaders,
    signedHeaders,
    'UNSIGNED-PAYLOAD',
  ].join('\n')

  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, await sha256Hex(canonicalRequest)].join('\n')

  const kDate = await hmacSha256(bytes(`AWS4${input.secretAccessKey}`), dateStamp)
  const kRegion = await hmacSha256(kDate, region)
  const kService = await hmacSha256(kRegion, service)
  const kSigning = await hmacSha256(kService, 'aws4_request')
  const signature = hex(await hmacSha256(kSigning, stringToSign))

  const finalQuery = `${canonicalQueryString}&X-Amz-Signature=${encodeRfc3986(signature)}`
  return `https://${input.host}${canonicalUri(input.bucket, input.key)}?${finalQuery}`
}

// 统一入口：解析配置并签发。返回 null 表示未配置（调用方转 503）。
export async function signR2Url(
  env: Env,
  input: { method: 'PUT' | 'GET'; key: string; expiresInSeconds: number; contentLength?: number }
): Promise<string | null> {
  if (!r2Configured(env)) return null
  const bucket = r2BucketName(env)
  const host = r2Host(env)
  const credentials = r2Credentials(env)
  if (!host || !credentials) return null
  return presignR2Url({
    method: input.method,
    bucket,
    key: input.key,
    host,
    accessKeyId: credentials.accessKeyId,
    secretAccessKey: credentials.secretAccessKey,
    expiresInSeconds: input.expiresInSeconds,
    contentLength: input.contentLength,
  })
}
