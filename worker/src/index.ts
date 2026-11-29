import { Hono } from 'hono'
import type { Context } from 'hono'
import { cors } from 'hono/cors'
import { bodyLimit } from 'hono/body-limit'
import type { Env, Variables } from './types'
import { securityHeaders } from './middleware/security'
import { resolveAppOrigin } from './lib/app-url'
import { pruneArchivedLogs } from './lib/log-archive'
import auth from './routes/auth'
import profile from './routes/profile'
import databases from './routes/databases'
import sparkProfiles from './routes/spark-profiles'
import livy from './routes/livy'
import query from './routes/query'
import notebooks from './routes/notebooks'
import admin from './routes/admin'
import setup from './routes/setup'
import sparkUi, { sparkUiApi } from './routes/spark-ui'
import sparkHistory, { sparkHistoryApi } from './routes/spark-history'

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
app.use(
  '/api/*',
  bodyLimit({ maxSize: MAX_BODY_BYTES, onError: (c) => c.json({ error: 'Request body too large' }, 413) })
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

// ── Waker callback (periodic log-archive cleanup) ─────────────────────────────

// Verifies the waker service's HMAC-SHA256 signature over the raw request body. The signature is
// the hex-encoded `x-waker-signature` header; the shared secret is WAKER_SIGNING_KEY (tech-scheme
// §8: static periodic tasks carry only the signing key, never a project token).
async function verifyWakerSignature(
  c: Context<{ Bindings: Env; Variables: Variables }>,
  key: string
): Promise<boolean> {
  const header = c.req.header('x-waker-signature')
  if (!header || header.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(header)) return false
  const signature = new Uint8Array(header.length / 2)
  for (let i = 0; i < signature.length; i++) {
    signature[i] = Number.parseInt(header.slice(i * 2, i * 2 + 2), 16)
  }
  const raw = await c.req.raw.clone().arrayBuffer()
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(key),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify']
  )
  return crypto.subtle.verify('HMAC', cryptoKey, signature, raw)
}

// Fail-closed waker endpoint: without a configured signing key (or with the explicit 'false'
// no-schedule switch) it answers 404, so a misconfigured waker can never trigger the cleanup; with
// a key it runs only when the HMAC signature verifies.
app.post('/api/waker/cleanup', async (c) => {
  const key = c.env.WAKER_SIGNING_KEY
  if (!key || key === 'false') return c.json({ error: 'Not found' }, 404)
  if (!(await verifyWakerSignature(c, key))) return c.json({ error: 'Unauthorized' }, 401)
  await pruneArchivedLogs(c.env)
  return c.json({ ok: true })
})

// ── Health check ──────────────────────────────────────────────────────────────

app.get('/api/health', (c) => c.json({ ok: true }))

app.all('/api/*', (c) => c.json({ error: 'Not found' }, 404))

// ── Spark UI proxy ────────────────────────────────────────────────────────────

app.route('/spark-ui', sparkUi)

// ── History Server proxy ─────────────────────────────────────────────────────

app.route('/spark-history', sparkHistory)

// ── Serve SPA (Workers Assets fallback) ──────────────────────────────────────

app.all('*', async (c) => {
  const res = (await c.env.ASSETS.fetch(c.req.raw)) as unknown as Response
  return new Response(res.body, res) // copy so security headers can be added
})

// Periodic log-archive cleanup (tech-scheme §8 three-state). Unset/empty WAKER_SIGNING_KEY →
// official Cron Trigger runs this handler; 'false' → no scheduling; a truthy key → the waker
// service owns scheduling and the HTTP callback (POST /api/waker/cleanup) does the work, so the
// native handler yields.
export async function scheduled(_controller: ScheduledController, env: Env, _ctx: ExecutionContext): Promise<void> {
  if (env.WAKER_SIGNING_KEY === 'false' || env.WAKER_SIGNING_KEY) return
  await pruneArchivedLogs(env)
}

export default {
  fetch: app.fetch,
  scheduled,
} satisfies ExportedHandler<Env>
