import { generateAuthenticationOptions, verifyAuthenticationResponse } from '@simplewebauthn/server'
import { isoBase64URL } from '@simplewebauthn/server/helpers'
import { Hono } from 'hono'
import { getCookie } from 'hono/cookie'
import { resolveAppOrigin, resolveRpID } from '../lib/app-url'
import {
  beginLoginAttempt,
  beginPasskeyLoginAttempt,
  check2faRateLimit,
  checkAccountLoginRateLimit,
  checkEmailRateLimit,
  checkPasskeyLoginOptionsRateLimit,
  checkRegisterRateLimit,
  createAccessToken,
  createPending2faToken,
  createRefreshToken,
  extractChallengeFromClientData,
  hashPassword,
  isRefreshTokenRevoked,
  loginAttemptSucceeded,
  parseUserHandle,
  reset2faAttempts,
  revokeRefreshToken,
  SPARK_UI_SESSION_TTL,
  verifyHistoryServerSessionToken,
  verifyMasterUiSessionToken,
  verifyPassword,
  verifyPending2faToken,
  verifyRefreshToken,
  verifySparkUiSessionToken,
  verifyWorkerUiSessionToken,
} from '../lib/auth'
import { audit, getSetting, now, tables } from '../lib/db'
import { buildOtpEmail, buildPasswordResetEmail, buildVerificationEmail, sendEmail } from '../lib/email'
import { nanoid, otpCode, uuid } from '../lib/id'
import { KV } from '../lib/kv'
import {
  SPARK_MASTER_MOUNT,
  SPARK_MASTER_SESSION_COOKIE,
  SPARK_WORKER_MOUNT,
  SPARK_WORKER_SESSION_COOKIE,
} from '../lib/spark-worker-link'
import { decryptTotpSecret, verifyTotpCode } from '../lib/totp'
import { isSecure } from '../middleware/security'
import type { Env, PasskeyCredentialRow, UserRow, Variables } from '../types'

const auth = new Hono<{ Bindings: Env; Variables: Variables }>()

// ── Helpers ───────────────────────────────────────────────────────────────────

function clientIp(c: { req: { header: (k: string) => string | undefined } }): string {
  return c.req.header('cf-connecting-ip') ?? 'unknown'
}

const REFRESH_COOKIE_PATH = '/api/auth'

type HeaderSetter = { header: (k: string, v: string, opt?: { append?: boolean }) => void }

function setRefreshCookie(c: HeaderSetter, token: string, secure: boolean): void {
  const maxAge = 7 * 24 * 3600
  const flags = `HttpOnly; Path=${REFRESH_COOKIE_PATH}; Max-Age=${maxAge}; SameSite=Strict${secure ? '; Secure' : ''}`
  c.header('Set-Cookie', `refresh_token=${token}; ${flags}`)
}

// Also clears the legacy Path=/ cookie that earlier versions issued.
function clearRefreshCookie(c: HeaderSetter, secure: boolean): void {
  for (const path of [REFRESH_COOKIE_PATH, '/']) {
    const flags = `HttpOnly; Path=${path}; Max-Age=0; SameSite=Strict${secure ? '; Secure' : ''}`
    c.header('Set-Cookie', `refresh_token=; ${flags}`, { append: true })
  }
}

function clearSparkUiCookie(c: HeaderSetter, secure: boolean): void {
  const flags = `HttpOnly; Path=/spark-ui; Max-Age=0; SameSite=Lax${secure ? '; Secure' : ''}`
  c.header('Set-Cookie', `spark_ui_session=; ${flags}`, { append: true })
}

function clearSparkHistoryCookie(c: HeaderSetter, secure: boolean): void {
  const flags = `HttpOnly; Path=/spark-history; Max-Age=0; SameSite=Lax${secure ? '; Secure' : ''}`
  c.header('Set-Cookie', `spark_history_session=; ${flags}`, { append: true })
}

function clearSparkWorkerCookie(c: HeaderSetter, secure: boolean): void {
  const flags = `HttpOnly; Path=${SPARK_WORKER_MOUNT}; Max-Age=0; SameSite=Lax${secure ? '; Secure' : ''}`
  c.header('Set-Cookie', `${SPARK_WORKER_SESSION_COOKIE}=; ${flags}`, { append: true })
}

function clearSparkMasterCookie(c: HeaderSetter, secure: boolean): void {
  const flags = `HttpOnly; Path=${SPARK_MASTER_MOUNT}; Max-Age=0; SameSite=Lax${secure ? '; Secure' : ''}`
  c.header('Set-Cookie', `${SPARK_MASTER_SESSION_COOKIE}=; ${flags}`, { append: true })
}

// ── POST /api/auth/register ───────────────────────────────────────────────────

auth.post('/register', async (c) => {
  const T = tables(c.env)
  // Registration is closed by default, but the very first account (the admin) can always be
  // created so a fresh deployment can be bootstrapped.
  const regEnabled = await getSetting(c.env, 'registration_enabled')
  if (regEnabled === 'false') {
    const anyUser = await c.env.DB.prepare(`SELECT 1 FROM ${T.users} LIMIT 1`).first()
    if (anyUser) return c.json({ error: 'Registration is disabled' }, 403)
  }

  if (!(await checkRegisterRateLimit(c.env, clientIp(c)))) {
    return c.json({ error: 'Too many registration attempts. Try again later.' }, 429)
  }

  const body = await c.req.json<{ email?: string; password?: string; name?: string }>().catch(() => null)
  if (
    typeof body?.email !== 'string' ||
    typeof body.password !== 'string' ||
    typeof body.name !== 'string' ||
    !body.email ||
    !body.password ||
    !body.name
  ) {
    return c.json({ error: 'email, password, and name are required' }, 400)
  }
  if (body.password.length > 256 || body.name.length > 100 || body.email.length > 254) {
    return c.json({ error: 'Input too long' }, 400)
  }

  const email = body.email.toLowerCase().trim()
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return c.json({ error: 'Invalid email' }, 400)
  if (body.password.length < 8) return c.json({ error: 'Password must be at least 8 characters' }, 400)
  if (body.name.trim().length < 1) return c.json({ error: 'Name is required' }, 400)

  const existing = await c.env.DB.prepare(`SELECT id FROM ${T.users} WHERE email = ?1`).bind(email).first()
  if (existing) return c.json({ error: 'Email already registered' }, 409)

  const id = uuid()
  const passwordHash = await hashPassword(body.password)
  const ts = now()

  try {
    if (regEnabled === 'false') {
      // Atomic first-user bootstrap: closes the TOCTOU window during PBKDF2 hashing so two
      // concurrent requests on an empty database can never create a second user when registration is closed.
      const res = await c.env.DB.prepare(
        `INSERT INTO ${T.users} (id, email, password_hash, name, role, email_verified, created_at, updated_at)
         SELECT ?1, ?2, ?3, ?4, 'admin', ?5, ?6, ?6
         WHERE NOT EXISTS (SELECT 1 FROM ${T.users})`
      )
        .bind(id, email, passwordHash, body.name.trim(), 0, ts)
        .run()
      if ((res.meta?.changes ?? 0) === 0) {
        return c.json({ error: 'Registration is disabled' }, 403)
      }
    } else {
      await c.env.DB.prepare(
        `INSERT INTO ${T.users} (id, email, password_hash, name, role, email_verified, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, (SELECT CASE WHEN COUNT(*) = 0 THEN 'admin' ELSE 'member' END FROM ${T.users}), ?5, ?6, ?6)`
      )
        .bind(id, email, passwordHash, body.name.trim(), 0, ts)
        .run()
    }
  } catch (err) {
    if (err instanceof Error && /unique constraint failed/i.test(err.message)) {
      return c.json({ error: 'Email already registered' }, 409)
    }
    throw err
  }

  // Email verification
  const requireVerify = await getSetting(c.env, 'require_email_verification')
  if (requireVerify !== 'false') {
    const token = nanoid(32)
    await c.env.KV.put(KV.emailVerify(token), id, { expirationTtl: 24 * 3600 })
    const appName = (await getSetting(c.env, 'app_name')) ?? 'Zeta'
    c.executionCtx.waitUntil(
      sendEmail(
        c.env,
        buildVerificationEmail({
          appName,
          appUrl: resolveAppOrigin(c),
          toEmail: email,
          token,
        })
      ).catch(() => {})
    ) // non-fatal – user can resend
  }

  c.executionCtx.waitUntil(
    audit(c.env, {
      userId: id,
      action: 'register',
      ip: clientIp(c),
    })
  )

  return c.json({ message: 'Registered. Please verify your email.' }, 201)
})

// ── GET /api/auth/register-status ─────────────────────────────────────────────

auth.get('/register-status', async (c) => {
  const T = tables(c.env)
  const regEnabled = await getSetting(c.env, 'registration_enabled')
  if (regEnabled === 'false') {
    const anyUser = await c.env.DB.prepare(`SELECT 1 FROM ${T.users} LIMIT 1`).first()
    if (anyUser) return c.json({ enabled: false })
  }
  return c.json({ enabled: true })
})

// ── GET /api/auth/verify-email ────────────────────────────────────────────────

auth.get('/verify-email', async (c) => {
  const token = c.req.query('token')
  if (!token) return c.json({ error: 'Missing token' }, 400)

  const userId = await c.env.KV.get(KV.emailVerify(token))
  if (!userId) return c.json({ error: 'Invalid or expired token' }, 400)

  const T = tables(c.env)
  await c.env.DB.prepare(`UPDATE ${T.users} SET email_verified = 1, updated_at = ?1 WHERE id = ?2`)
    .bind(now(), userId)
    .run()
  await c.env.KV.delete(KV.emailVerify(token))

  return c.json({ message: 'Email verified. You can now log in.' })
})

// ── POST /api/auth/resend-verification ───────────────────────────────────────

auth.post('/resend-verification', async (c) => {
  const body = await c.req.json<{ email?: string }>().catch(() => null)
  if (!body?.email) return c.json({ error: 'email is required' }, 400)

  if (!(await checkEmailRateLimit(c.env, clientIp(c)))) {
    return c.json({ error: 'Too many requests. Try again later.' }, 429)
  }

  const email = body.email.toLowerCase().trim()
  const T = tables(c.env)
  const user = await c.env.DB.prepare(`SELECT id, email_verified FROM ${T.users} WHERE email = ?1`)
    .bind(email)
    .first<{ id: string; email_verified: number }>()
  // Always return 200 to avoid user enumeration
  if (!user || user.email_verified === 1) return c.json({ message: 'If the address exists, a new link was sent.' })

  const token = nanoid(32)
  await c.env.KV.put(KV.emailVerify(token), user.id, { expirationTtl: 24 * 3600 })
  const appName = (await getSetting(c.env, 'app_name')) ?? 'Zeta'
  c.executionCtx.waitUntil(
    sendEmail(
      c.env,
      buildVerificationEmail({
        appName,
        appUrl: resolveAppOrigin(c),
        toEmail: email,
        token,
      })
    ).catch(() => {})
  )

  return c.json({ message: 'If the address exists, a new link was sent.' })
})

// ── POST /api/auth/login ──────────────────────────────────────────────────────

auth.post('/login', async (c) => {
  const ip = clientIp(c)
  const body = await c.req.json<{ email?: string; password?: string }>().catch(() => null)
  if (typeof body?.email !== 'string' || typeof body.password !== 'string' || !body.email || !body.password) {
    return c.json({ error: 'email and password are required' }, 400)
  }
  if (body.password.length > 256 || body.email.length > 254) {
    return c.json({ error: 'Invalid email or password' }, 401)
  }

  const email = body.email.toLowerCase().trim()
  if (!(await beginLoginAttempt(c.env, ip, email))) {
    return c.json({ error: 'Too many login attempts. Try again later.' }, 429)
  }
  const T = tables(c.env)
  const user = await c.env.DB.prepare(`SELECT * FROM ${T.users} WHERE email = ?1`).bind(email).first<UserRow>()

  // Constant-time failure to avoid timing attacks on user enumeration
  const hashToCheck =
    user?.password_hash ??
    'pbkdf2:100000:0000000000000000000000000000000000000000000000000000000000000000:0000000000000000000000000000000000000000000000000000000000000000'
  const valid = await verifyPassword(body.password, hashToCheck)

  // The attempt reserved above stays counted as a failure
  if (!user || !valid) return c.json({ error: 'Invalid email or password' }, 401)
  await loginAttemptSucceeded(c.env, ip, email)

  const requireVerify = await getSetting(c.env, 'require_email_verification')
  if (requireVerify !== 'false' && user.email_verified === 0) {
    return c.json({ error: 'Please verify your email before logging in.' }, 403)
  }

  // Check if 2FA is required
  const enforce2fa = await getSetting(c.env, 'enforce_2fa')
  const hasTotpOrPasskey = await c.env.DB.prepare(
    `SELECT 1 FROM ${T.totp_credentials} WHERE user_id = ?1
     UNION SELECT 1 FROM ${T.passkey_credentials} WHERE user_id = ?1`
  )
    .bind(user.id)
    .first()
  const needs2fa = enforce2fa === 'true' || user.two_factor_required === 1 || hasTotpOrPasskey !== null

  if (needs2fa) {
    const pendingToken = await createPending2faToken(user.id, c.env)
    c.executionCtx.waitUntil(audit(c.env, { userId: user.id, action: 'login_2fa_required', ip }))
    // The user id already travels inside pendingToken; echoing it would let anyone holding
    // valid credentials harvest internal ids.
    return c.json({ requires2fa: true, pendingToken })
  }

  const accessToken = await createAccessToken(user.id, user.role, c.env)
  const refreshToken = await createRefreshToken(user.id, c.env)
  setRefreshCookie(c, refreshToken, isSecure(c))

  c.executionCtx.waitUntil(audit(c.env, { userId: user.id, action: 'login', ip }))
  return c.json({ accessToken, user: { id: user.id, email: user.email, name: user.name, role: user.role } })
})

// ── POST /api/auth/2fa/totp ───────────────────────────────────────────────────

auth.post('/2fa/totp', async (c) => {
  const body = await c.req.json<{ pendingToken?: unknown; code?: unknown }>().catch(() => null)
  if (typeof body?.pendingToken !== 'string' || typeof body.code !== 'string' || !body.pendingToken || !body.code) {
    return c.json({ error: 'pendingToken and code are required' }, 400)
  }

  const pending = await verifyPending2faToken(body.pendingToken, c.env)
  if (!pending) return c.json({ error: 'Invalid or expired token' }, 401)

  if (await c.env.KV.get(KV.jtiDeny(pending.jti))) return c.json({ error: 'Token already used' }, 401)
  if (!(await check2faRateLimit(c.env, pending.sub)))
    return c.json({ error: 'Too many attempts. Try again later.' }, 429)

  const T = tables(c.env)
  const totpRows = await c.env.DB.prepare(`SELECT encrypted_secret FROM ${T.totp_credentials} WHERE user_id = ?1`)
    .bind(pending.sub)
    .all<{ encrypted_secret: string }>()
  if (totpRows.results.length === 0) return c.json({ error: 'TOTP not configured' }, 400)

  const totpUsedKey = KV.totpUsed(pending.sub, body.code)
  if (await c.env.KV.get(totpUsedKey)) return c.json({ error: 'Code already used' }, 401)

  let totpValid = false
  for (const row of totpRows.results) {
    const secret = await decryptTotpSecret(c.env, row.encrypted_secret)
    if (verifyTotpCode(secret, body.code)) {
      totpValid = true
      break
    }
  }
  if (!totpValid) return c.json({ error: 'Invalid code' }, 401)

  await c.env.KV.put(totpUsedKey, '1', { expirationTtl: 90 })
  await c.env.KV.put(KV.jtiDeny(pending.jti), '1', { expirationTtl: 10 * 60 })
  await reset2faAttempts(c.env, pending.sub)

  const user = await c.env.DB.prepare(`SELECT * FROM ${T.users} WHERE id = ?1`).bind(pending.sub).first<UserRow>()
  if (!user) return c.json({ error: 'User not found' }, 404)

  const accessToken = await createAccessToken(user.id, user.role, c.env)
  const refreshToken = await createRefreshToken(user.id, c.env)
  setRefreshCookie(c, refreshToken, isSecure(c))

  c.executionCtx.waitUntil(audit(c.env, { userId: user.id, action: 'login_2fa_totp', ip: clientIp(c) }))
  return c.json({ accessToken, user: { id: user.id, email: user.email, name: user.name, role: user.role } })
})

// ── POST /api/auth/2fa/email-otp ──────────────────────────────────────────────

auth.post('/2fa/email-otp/send', async (c) => {
  const body = await c.req.json<{ pendingToken?: unknown }>().catch(() => null)
  if (typeof body?.pendingToken !== 'string' || !body.pendingToken) {
    return c.json({ error: 'pendingToken is required' }, 400)
  }

  const pending = await verifyPending2faToken(body.pendingToken, c.env)
  if (!pending) return c.json({ error: 'Invalid or expired token' }, 401)

  if (await c.env.KV.get(KV.jtiDeny(pending.jti))) return c.json({ error: 'Token already used' }, 401)
  if (!(await checkEmailRateLimit(c.env, `otp:${pending.sub}`))) {
    return c.json({ error: 'Too many requests. Try again later.' }, 429)
  }

  const T = tables(c.env)
  // Prevent 2FA downgrade: users who enrolled TOTP or a passkey cannot bypass stronger factors via email OTP.
  const hasStronger2fa = await c.env.DB.prepare(
    `SELECT 1 FROM ${T.totp_credentials} WHERE user_id = ?1
     UNION SELECT 1 FROM ${T.passkey_credentials} WHERE user_id = ?1`
  )
    .bind(pending.sub)
    .first()
  if (hasStronger2fa) {
    return c.json({ error: 'Email OTP is disabled while an authenticator app or passkey is configured' }, 403)
  }

  const user = await c.env.DB.prepare(`SELECT email FROM ${T.users} WHERE id = ?1`)
    .bind(pending.sub)
    .first<{ email: string }>()
  if (!user) return c.json({ error: 'User not found' }, 404)

  const otp = otpCode()
  await c.env.KV.put(KV.emailOtp(pending.sub), otp, { expirationTtl: 600 })

  const appName = (await getSetting(c.env, 'app_name')) ?? 'Zeta'
  const result = await sendEmail(c.env, buildOtpEmail({ appName, toEmail: user.email, otp }))
  if (!result.success) return c.json({ error: result.error || 'Failed to send OTP' }, 500)

  return c.json({ message: 'OTP sent' })
})

auth.post('/2fa/email-otp/verify', async (c) => {
  const body = await c.req.json<{ pendingToken?: unknown; code?: unknown }>().catch(() => null)
  if (typeof body?.pendingToken !== 'string' || typeof body.code !== 'string' || !body.pendingToken || !body.code) {
    return c.json({ error: 'pendingToken and code are required' }, 400)
  }

  const pending = await verifyPending2faToken(body.pendingToken, c.env)
  if (!pending) return c.json({ error: 'Invalid or expired token' }, 401)

  if (await c.env.KV.get(KV.jtiDeny(pending.jti))) return c.json({ error: 'Token already used' }, 401)
  if (!(await check2faRateLimit(c.env, pending.sub)))
    return c.json({ error: 'Too many attempts. Try again later.' }, 429)

  const T = tables(c.env)
  const hasStronger2fa = await c.env.DB.prepare(
    `SELECT 1 FROM ${T.totp_credentials} WHERE user_id = ?1
     UNION SELECT 1 FROM ${T.passkey_credentials} WHERE user_id = ?1`
  )
    .bind(pending.sub)
    .first()
  if (hasStronger2fa) {
    return c.json({ error: 'Email OTP is disabled while an authenticator app or passkey is configured' }, 403)
  }

  const stored = await c.env.KV.get(KV.emailOtp(pending.sub))

  let valid = false
  if (stored && stored.length === body.code.length) {
    let diff = 0
    for (let i = 0; i < stored.length; i++) diff |= stored.charCodeAt(i) ^ body.code.charCodeAt(i)
    valid = diff === 0
  }
  if (!valid) {
    return c.json({ error: 'Invalid or expired code' }, 401)
  }

  await c.env.KV.delete(KV.emailOtp(pending.sub))
  await c.env.KV.put(KV.jtiDeny(pending.jti), '1', { expirationTtl: 10 * 60 })
  await reset2faAttempts(c.env, pending.sub)

  const user = await c.env.DB.prepare(`SELECT * FROM ${T.users} WHERE id = ?1`).bind(pending.sub).first<UserRow>()
  if (!user) return c.json({ error: 'User not found' }, 404)

  const accessToken = await createAccessToken(user.id, user.role, c.env)
  const refreshToken = await createRefreshToken(user.id, c.env)
  setRefreshCookie(c, refreshToken, isSecure(c))

  c.executionCtx.waitUntil(audit(c.env, { userId: user.id, action: 'login_2fa_email_otp', ip: clientIp(c) }))
  return c.json({ accessToken, user: { id: user.id, email: user.email, name: user.name, role: user.role } })
})

// ── POST /api/auth/refresh ────────────────────────────────────────────────────

auth.post('/refresh', async (c) => {
  const cookieToken = getCookie(c, 'refresh_token')
  if (!cookieToken) return c.json({ error: 'No refresh token' }, 401)

  const payload = await verifyRefreshToken(cookieToken, c.env)
  if (!payload) return c.json({ error: 'Invalid or expired refresh token' }, 401)

  if (await isRefreshTokenRevoked(c.env, payload.jti)) {
    return c.json({ error: 'Refresh token revoked' }, 401)
  }

  const invalidatedAt = await c.env.KV.get(KV.sessionInvalidatedAt(payload.sub))
  if (invalidatedAt && payload.iat <= parseInt(invalidatedAt, 10)) {
    return c.json({ error: 'Session invalidated due to password change' }, 401)
  }

  const T = tables(c.env)
  const user = await c.env.DB.prepare(`SELECT * FROM ${T.users} WHERE id = ?1`).bind(payload.sub).first<UserRow>()
  if (!user) return c.json({ error: 'User not found' }, 401)

  // Rotate refresh token
  await revokeRefreshToken(c.env, payload.jti)
  const accessToken = await createAccessToken(user.id, user.role, c.env)
  const refreshToken = await createRefreshToken(user.id, c.env)
  setRefreshCookie(c, refreshToken, isSecure(c))

  return c.json({ accessToken })
})

// ── POST /api/auth/logout ─────────────────────────────────────────────────────

auth.post('/logout', async (c) => {
  const cookieToken = getCookie(c, 'refresh_token')
  if (cookieToken) {
    const payload = await verifyRefreshToken(cookieToken, c.env)
    if (payload) await revokeRefreshToken(c.env, payload.jti)
  }
  // Server-side revoke any Spark proxy session cookies present on logout so copied cookies cannot
  // outlive the logout for up to 24 hours.
  const sparkCookies: Array<[string | undefined, (t: string, e: Env) => Promise<{ jti: string } | null>]> = [
    [getCookie(c, 'spark_ui_session'), verifySparkUiSessionToken],
    [getCookie(c, 'spark_history_session'), verifyHistoryServerSessionToken],
    [getCookie(c, SPARK_WORKER_SESSION_COOKIE), verifyWorkerUiSessionToken],
    [getCookie(c, SPARK_MASTER_SESSION_COOKIE), verifyMasterUiSessionToken],
  ]
  for (const [raw, verify] of sparkCookies) {
    if (!raw) continue
    const session = await verify(raw, c.env)
    if (session?.jti) await c.env.KV.put(KV.jtiDeny(session.jti), '1', { expirationTtl: SPARK_UI_SESSION_TTL })
  }
  clearRefreshCookie(c, isSecure(c))
  clearSparkUiCookie(c, isSecure(c))
  clearSparkHistoryCookie(c, isSecure(c))
  clearSparkWorkerCookie(c, isSecure(c))
  clearSparkMasterCookie(c, isSecure(c))
  return c.json({ message: 'Logged out' })
})

// ── POST /api/auth/forgot-password ───────────────────────────────────────────

auth.post('/forgot-password', async (c) => {
  const body = await c.req.json<{ email?: string }>().catch(() => null)
  if (!body?.email) return c.json({ error: 'email is required' }, 400)

  if (!(await checkEmailRateLimit(c.env, clientIp(c)))) {
    return c.json({ error: 'Too many requests. Try again later.' }, 429)
  }

  const email = body.email.toLowerCase().trim()
  const T = tables(c.env)
  const user = await c.env.DB.prepare(`SELECT id FROM ${T.users} WHERE email = ?1`).bind(email).first<{ id: string }>()

  // Always 200 to avoid enumeration
  if (user) {
    const token = nanoid(32)
    await c.env.KV.put(KV.passwordReset(token), user.id, { expirationTtl: 3600 })
    const appName = (await getSetting(c.env, 'app_name')) ?? 'Zeta'
    c.executionCtx.waitUntil(
      sendEmail(
        c.env,
        buildPasswordResetEmail({
          appName,
          appUrl: resolveAppOrigin(c),
          toEmail: email,
          token,
        })
      ).catch(() => {})
    )
  }

  return c.json({ message: 'If the address exists, a reset link was sent.' })
})

// ── POST /api/auth/reset-password ────────────────────────────────────────────

auth.post('/reset-password', async (c) => {
  const body = await c.req.json<{ token?: unknown; password?: unknown }>().catch(() => null)
  if (typeof body?.token !== 'string' || typeof body.password !== 'string' || !body.token || !body.password) {
    return c.json({ error: 'token and password are required' }, 400)
  }
  if (body.password.length < 8) return c.json({ error: 'Password must be at least 8 characters' }, 400)
  if (body.password.length > 256) return c.json({ error: 'Password too long' }, 400)

  const userId = await c.env.KV.get(KV.passwordReset(body.token))
  if (!userId) return c.json({ error: 'Invalid or expired reset token' }, 400)

  const T = tables(c.env)
  const hash = await hashPassword(body.password)
  await c.env.DB.prepare(`UPDATE ${T.users} SET password_hash = ?1, updated_at = ?2 WHERE id = ?3`)
    .bind(hash, now(), userId)
    .run()
  await c.env.KV.delete(KV.passwordReset(body.token))
  await c.env.KV.put(KV.sessionInvalidatedAt(userId), String(now()), { expirationTtl: 7 * 24 * 3600 })

  c.executionCtx.waitUntil(audit(c.env, { userId, action: 'password_reset', ip: clientIp(c) }))
  return c.json({ message: 'Password updated.' })
})

// ── POST /api/auth/2fa/passkey/options ────────────────────────────────────────

auth.post('/2fa/passkey/options', async (c) => {
  const body = await c.req.json<{ pendingToken?: string }>().catch(() => null)
  if (!body?.pendingToken) return c.json({ error: 'pendingToken is required' }, 400)

  const pending = await verifyPending2faToken(body.pendingToken, c.env)
  if (!pending) return c.json({ error: 'Invalid or expired token' }, 401)

  if (await c.env.KV.get(KV.jtiDeny(pending.jti))) return c.json({ error: 'Token already used' }, 401)

  const T = tables(c.env)
  const credentials = await c.env.DB.prepare(`SELECT credential_id FROM ${T.passkey_credentials} WHERE user_id = ?1`)
    .bind(pending.sub)
    .all<{ credential_id: string }>()

  if (credentials.results.length === 0) return c.json({ error: 'No passkeys registered' }, 400)

  const options = await generateAuthenticationOptions({
    rpID: resolveRpID(c),
    allowCredentials: credentials.results.map((r) => ({ id: r.credential_id })),
    userVerification: 'preferred',
  })

  await c.env.KV.put(KV.passkeyChallenge(pending.sub), options.challenge, { expirationTtl: 300 })
  return c.json(options)
})

// ── POST /api/auth/2fa/passkey/verify ─────────────────────────────────────────

auth.post('/2fa/passkey/verify', async (c) => {
  const body = await c.req.json<{ pendingToken?: string; credential?: unknown }>().catch(() => null)
  if (!body?.pendingToken || !body.credential) {
    return c.json({ error: 'pendingToken and credential are required' }, 400)
  }

  const pending = await verifyPending2faToken(body.pendingToken, c.env)
  if (!pending) return c.json({ error: 'Invalid or expired token' }, 401)

  if (await c.env.KV.get(KV.jtiDeny(pending.jti))) return c.json({ error: 'Token already used' }, 401)
  if (!(await check2faRateLimit(c.env, pending.sub)))
    return c.json({ error: 'Too many attempts. Try again later.' }, 429)

  const expectedChallenge = await c.env.KV.get(KV.passkeyChallenge(pending.sub))
  if (!expectedChallenge) return c.json({ error: 'Challenge expired' }, 400)

  const T = tables(c.env)
  const credId = (body.credential as { id?: string }).id ?? ''
  const storedCred = await c.env.DB.prepare(
    `SELECT id, credential_id, public_key, sign_count FROM ${T.passkey_credentials} WHERE user_id = ?1 AND credential_id = ?2`
  )
    .bind(pending.sub, credId)
    .first<Pick<PasskeyCredentialRow, 'id' | 'credential_id' | 'public_key' | 'sign_count'>>()

  if (!storedCred) return c.json({ error: 'Credential not found' }, 400)

  const expectedOrigin = resolveAppOrigin(c)
  await c.env.KV.delete(KV.passkeyChallenge(pending.sub))

  let verification: Awaited<ReturnType<typeof verifyAuthenticationResponse>>
  try {
    verification = await verifyAuthenticationResponse({
      response: body.credential as Parameters<typeof verifyAuthenticationResponse>[0]['response'],
      expectedChallenge,
      expectedOrigin,
      expectedRPID: resolveRpID(c),
      credential: {
        id: storedCred.credential_id,
        publicKey: isoBase64URL.toBuffer(storedCred.public_key),
        counter: storedCred.sign_count,
      },
    })
  } catch {
    return c.json({ error: 'Verification failed' }, 400)
  }

  if (!verification.verified || !verification.authenticationInfo) {
    return c.json({ error: 'Verification failed' }, 400)
  }

  await c.env.KV.put(KV.jtiDeny(pending.jti), '1', { expirationTtl: 10 * 60 })
  await reset2faAttempts(c.env, pending.sub)
  await c.env.DB.prepare(`UPDATE ${T.passkey_credentials} SET sign_count = ?1 WHERE id = ?2`)
    .bind(verification.authenticationInfo.newCounter, storedCred.id)
    .run()

  const user = await c.env.DB.prepare(`SELECT * FROM ${T.users} WHERE id = ?1`).bind(pending.sub).first<UserRow>()
  if (!user) return c.json({ error: 'User not found' }, 404)

  const accessToken = await createAccessToken(user.id, user.role, c.env)
  const refreshToken = await createRefreshToken(user.id, c.env)
  setRefreshCookie(c, refreshToken, isSecure(c))

  c.executionCtx.waitUntil(audit(c.env, { userId: user.id, action: 'login_2fa_passkey', ip: clientIp(c) }))
  return c.json({ accessToken, user: { id: user.id, email: user.email, name: user.name, role: user.role } })
})

// ── 无密码 Passkey 登录（可发现凭证 + 免账号登录） ─────────────────────────

// POST /api/auth/passkey/login/options
auth.post('/passkey/login/options', async (c) => {
  const ip = clientIp(c)
  if (!(await checkPasskeyLoginOptionsRateLimit(c.env, ip))) {
    return c.json({ error: 'Too many requests. Try again later.' }, 429)
  }

  const options = await generateAuthenticationOptions({
    rpID: resolveRpID(c),
    userVerification: 'required',
  })

  await c.env.KV.put(KV.passkeyLoginChallenge(options.challenge), options.challenge, { expirationTtl: 300 })
  return c.json(options)
})

// POST /api/auth/passkey/login/verify
auth.post('/passkey/login/verify', async (c) => {
  const ip = clientIp(c)
  if (!(await beginPasskeyLoginAttempt(c.env, ip))) {
    return c.json({ error: 'Too many login attempts. Try again later.' }, 429)
  }

  const body = await c.req.json<Record<string, unknown>>().catch(() => null)
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return c.json({ error: 'Invalid request body' }, 400)
  }

  const cred = (
    body.credential && typeof body.credential === 'object' && !Array.isArray(body.credential) ? body.credential : body
  ) as Record<string, unknown>

  const resp = (cred.response && typeof cred.response === 'object' ? cred.response : {}) as Record<string, unknown>
  const clientDataJSON = typeof resp.clientDataJSON === 'string' ? resp.clientDataJSON : ''
  const rawChallenge =
    (typeof body.challenge === 'string' && body.challenge.trim()
      ? body.challenge.trim()
      : typeof cred.challenge === 'string' && cred.challenge.trim()
        ? cred.challenge.trim()
        : null) ?? extractChallengeFromClientData(clientDataJSON)

  if (!rawChallenge) {
    return c.json({ error: 'Invalid credentials' }, 401)
  }

  const expectedChallenge = await c.env.KV.get(KV.passkeyLoginChallenge(rawChallenge))
  if (!expectedChallenge) {
    return c.json({ error: 'Invalid credentials' }, 401)
  }
  await c.env.KV.delete(KV.passkeyLoginChallenge(rawChallenge))

  const credentialId = typeof cred.id === 'string' ? cred.id.trim() : ''
  if (!credentialId) {
    return c.json({ error: 'Invalid credentials' }, 401)
  }

  const T = tables(c.env)
  const storedCred = await c.env.DB.prepare(
    `SELECT id, user_id, credential_id, public_key, sign_count FROM ${T.passkey_credentials} WHERE credential_id = ?1`
  )
    .bind(credentialId)
    .first<PasskeyCredentialRow>()

  if (!storedCred) {
    return c.json({ error: 'Invalid credentials' }, 401)
  }

  const user = await c.env.DB.prepare(`SELECT * FROM ${T.users} WHERE id = ?1`)
    .bind(storedCred.user_id)
    .first<UserRow>()

  if (!user) {
    return c.json({ error: 'Invalid credentials' }, 401)
  }

  if (!(await checkAccountLoginRateLimit(c.env, user.email))) {
    return c.json({ error: 'Too many login attempts. Try again later.' }, 429)
  }

  const rawUserHandle = resp.userHandle ?? cred.userHandle ?? body.userHandle
  if (rawUserHandle !== undefined && rawUserHandle !== null && rawUserHandle !== '') {
    const parsedUserId = parseUserHandle(rawUserHandle)
    if (parsedUserId === null || parsedUserId !== user.id) {
      return c.json({ error: 'Invalid credentials' }, 401)
    }
  }

  let verification: Awaited<ReturnType<typeof verifyAuthenticationResponse>>
  try {
    verification = await verifyAuthenticationResponse({
      response: cred as unknown as Parameters<typeof verifyAuthenticationResponse>[0]['response'],
      expectedChallenge,
      expectedOrigin: resolveAppOrigin(c),
      expectedRPID: resolveRpID(c),
      credential: {
        id: storedCred.credential_id,
        publicKey: isoBase64URL.toBuffer(storedCred.public_key),
        counter: storedCred.sign_count,
      },
      requireUserVerification: true,
    })
  } catch {
    return c.json({ error: 'Invalid credentials' }, 401)
  }

  if (!verification.verified || !verification.authenticationInfo) {
    return c.json({ error: 'Invalid credentials' }, 401)
  }

  await c.env.DB.prepare(`UPDATE ${T.passkey_credentials} SET sign_count = ?1 WHERE id = ?2`)
    .bind(verification.authenticationInfo.newCounter, storedCred.id)
    .run()

  await loginAttemptSucceeded(c.env, ip, user.email)

  const requireVerify = await getSetting(c.env, 'require_email_verification')
  if (requireVerify !== 'false' && user.email_verified === 0) {
    return c.json({ error: 'Please verify your email before logging in.' }, 403)
  }

  const accessToken = await createAccessToken(user.id, user.role, c.env)
  const refreshToken = await createRefreshToken(user.id, c.env)
  setRefreshCookie(c, refreshToken, isSecure(c))

  c.executionCtx.waitUntil(audit(c.env, { userId: user.id, action: 'login_passkey', ip }))
  return c.json({ accessToken, user: { id: user.id, email: user.email, name: user.name, role: user.role } })
})

export default auth
