import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { cors } from 'hono/cors'
import { resolveAppOrigin } from './lib/app-url'
import { pruneExpiredJarUploads } from './lib/jar-uploads'
import { pruneArchivedLogs } from './lib/log-archive'
import {
  CALLBACK_HEADERS,
  CALLBACK_PATH,
  CALLBACK_PROTOCOL_VERSION,
  claimWakerExecution,
  completeWakerExecution,
  releaseWakerExecution,
  verifyWakerSignature,
  WAKER_CLEANUP_JOB_NAME,
  wakerGateState,
  wakerSigningKey,
} from './lib/waker'
import { securityHeaders } from './middleware/security'
import admin from './routes/admin'
import auth from './routes/auth'
import databases from './routes/databases'
import jars from './routes/jars'
import livy from './routes/livy'
import notebooks from './routes/notebooks'
import profile from './routes/profile'
import query from './routes/query'
import setup from './routes/setup'
import sparkHistory, { sparkHistoryApi } from './routes/spark-history'
import sparkMaster, { sparkMasterApi } from './routes/spark-master'
import sparkProfiles from './routes/spark-profiles'
import sparkUi, { sparkUiApi } from './routes/spark-ui'
import sparkWorker, { sparkWorkerApi } from './routes/spark-worker'
import type { Env, Variables } from './types'

const app = new Hono<{ Bindings: Env; Variables: Variables }>()

// ── Global middleware ─────────────────────────────────────────────────────────

app.use(
  '/api/*',
  cors({
    // Only the deployment's own origin is allowed — the configured APP_URL, or the request's own
    // origin when APP_URL is unset. Requests without an Origin (same-origin GETs, curl) need no
    // CORS headers, and opaque origins (data:, sandboxed frames) send "null", which never matches.
    origin: (origin, c) => {
      const allowed = resolveAppOrigin(c)
      if (!origin) return null
      return origin.replace(/\/$/, '') === allowed ? origin : null
    },
    credentials: true,
    allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowHeaders: ['Content-Type', 'Authorization'],
  })
)

app.use('*', securityHeaders)

// Rejects oversized bodies before any route parses them. The largest legitimate payloads (a 512K
// notebook, a batch of statements) stay well below this.
const MAX_BODY_BYTES = 4 * 1024 * 1024
const MAX_WAKER_BODY_BYTES = 64 * 1024
const bodyTooLarge = bodyLimit({
  maxSize: MAX_BODY_BYTES,
  onError: (c) => c.json({ error: 'Request body too large' }, 413),
})
app.use('/api/*', bodyTooLarge)
app.use('/spark-ui/*', bodyTooLarge)
app.use('/spark-history/*', bodyTooLarge)
app.use('/spark-worker/*', bodyTooLarge)
app.use('/spark-master/*', bodyTooLarge)
app.use(
  CALLBACK_PATH,
  bodyLimit({
    maxSize: MAX_WAKER_BODY_BYTES,
    onError: (c) => c.json(wakerErrorBody('invalid_request', '请求体过大'), 413),
  })
)

// ── API routes ────────────────────────────────────────────────────────────────

app.route('/api/auth', auth)
app.route('/api/profile', profile)
app.route('/api/databases', databases)
app.route('/api/databases', sparkProfiles)
app.route('/api/databases', livy)
app.route('/api/query', query)
app.route('/api/notebooks', notebooks)
app.route('/api/admin', admin)
app.route('/api/setup', setup)
app.route('/api/spark-ui', sparkUiApi)
app.route('/api/spark-history', sparkHistoryApi)
app.route('/api/spark-worker', sparkWorkerApi)
app.route('/api/spark-master', sparkMasterApi)
app.route('/api/jars', jars)

// ── Waker callback (periodic log-archive cleanup, frozen contract v2) ──────────

// Error body mirrors the waker platform's own shape: { ok:false, error:{code,message} }.
const wakerErrorBody = (code: string, message: string) => ({ ok: false, error: { code, message } })

// POST /_waker/execute — the platform's callback. Synchronous: await the cleanup to completion and
// only then answer 2xx, so a failure is a 5xx the platform retries under the same executionId.
// Fail-closed per contract: no signing key (or the reserved `false`) → 500 signing_key_missing.
app.post(CALLBACK_PATH, async (c) => {
  const timestamp = c.req.header(CALLBACK_HEADERS.timestamp) ?? ''
  const executionId = c.req.header(CALLBACK_HEADERS.executionId) ?? ''
  const jobId = c.req.header(CALLBACK_HEADERS.jobId) ?? ''
  const signature = c.req.header(CALLBACK_HEADERS.signature) ?? ''

  if (timestamp.length === 0 || executionId.length === 0 || jobId.length === 0 || signature.length === 0) {
    return c.json(
      wakerErrorBody(
        'invalid_request',
        '缺少签名头（X-Waker-Timestamp / X-Waker-Execution-Id / X-Waker-Job-Id / X-Waker-Signature）'
      ),
      400
    )
  }

  const secret = wakerSigningKey(c.env)
  if (secret === null) {
    return c.json(wakerErrorBody('signing_key_missing', '服务端未配置 WAKER_SIGNING_KEY，无法验签'), 500)
  }

  const rawBody = await c.req.text()

  const verification = await verifyWakerSignature({
    secret,
    signature,
    timestamp,
    executionId,
    jobId,
    body: rawBody,
  })
  if (!verification.ok) {
    const stale = verification.reason === 'stale_timestamp'
    return c.json(
      wakerErrorBody(
        stale ? 'stale_timestamp' : 'invalid_signature',
        stale ? '请求时间戳超出允许窗口（可能是重放）' : `签名校验失败（${verification.reason}）`
      ),
      401
    )
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(rawBody)
  } catch {
    return c.json(wakerErrorBody('invalid_request', '请求体不是合法 JSON'), 400)
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return c.json(wakerErrorBody('invalid_request', '请求体必须是 JSON 对象'), 400)
  }
  const body = parsed as {
    protocolVersion?: unknown
    executionId?: unknown
    jobId?: unknown
    jobName?: unknown
    scheduledFor?: unknown
  }
  if (body.protocolVersion !== CALLBACK_PROTOCOL_VERSION) {
    return c.json(
      wakerErrorBody(
        'unsupported_protocol',
        `不支持的协议版本：${String(body.protocolVersion)}（期望 ${CALLBACK_PROTOCOL_VERSION}）`
      ),
      400
    )
  }
  if (
    typeof body.executionId !== 'string' ||
    body.executionId.length === 0 ||
    typeof body.jobId !== 'string' ||
    body.jobId.length === 0 ||
    typeof body.jobName !== 'string' ||
    body.jobName.length === 0 ||
    typeof body.scheduledFor !== 'number'
  ) {
    return c.json(wakerErrorBody('invalid_request', '请求体缺少 executionId / jobId / jobName / scheduledFor'), 400)
  }
  if (body.executionId !== executionId || body.jobId !== jobId) {
    return c.json(wakerErrorBody('invalid_request', '请求体 id 与签名头不一致'), 400)
  }
  if (body.jobName !== WAKER_CLEANUP_JOB_NAME) {
    return c.json(
      wakerErrorBody('unknown_job', `未声明的任务名：${body.jobName}（期望 ${WAKER_CLEANUP_JOB_NAME}）`),
      404
    )
  }

  const claim = await claimWakerExecution(c.env, {
    executionId: body.executionId,
    jobId: body.jobId,
    jobName: body.jobName,
    scheduledFor: body.scheduledFor,
  })
  if (!claim.claimed) {
    return c.json({ ...(claim.existing?.response ?? {}), ok: true, duplicate: true })
  }

  try {
    await pruneArchivedLogs(c.env)
    await pruneExpiredJarUploads(c.env)
    const response = { ok: true }
    await completeWakerExecution(c.env, body.executionId, response)
    return c.json(response)
  } catch (error) {
    await releaseWakerExecution(c.env, body.executionId)
    console.error('waker cleanup failed:', error instanceof Error ? error.message : String(error))
    return c.json(wakerErrorBody('job_failed', '任务执行失败，平台将按策略重试'), 500)
  }
})

// ── Health check ──────────────────────────────────────────────────────────────

app.get('/api/health', (c) => c.json({ ok: true }))

app.all('/api/*', (c) => c.json({ error: 'Not found' }, 404))

// ── Spark UI proxy ────────────────────────────────────────────────────────────

app.route('/spark-ui', sparkUi)

// ── History Server proxy ─────────────────────────────────────────────────────

app.route('/spark-history', sparkHistory)

// ── Worker UI proxy ──────────────────────────────────────────────────────────

app.route('/spark-worker', sparkWorker)

// ── Master UI proxy ───────────────────────────────────────────────────────────

app.route('/spark-master', sparkMaster)

// ── Serve SPA (Workers Assets fallback) ──────────────────────────────────────

app.all('*', async (c) => {
  const res = (await c.env.ASSETS.fetch(c.req.raw)) as unknown as Response
  return new Response(res.body, res) // copy so security headers can be added
})

// Periodic log-archive cleanup (tech-scheme §8 three-state). Only the unconfigured state runs here
// (official Cron Trigger); 'false' skips, and a configured signing key yields to the waker callback
// (POST /_waker/execute).
export async function scheduled(_controller: ScheduledController, env: Env, _ctx: ExecutionContext): Promise<void> {
  if (wakerGateState(env) !== 'unconfigured') return
  await pruneArchivedLogs(env)
  await pruneExpiredJarUploads(env)
}

export default {
  fetch: app.fetch,
  scheduled,
} satisfies ExportedHandler<Env>
