import { Hono } from 'hono'
import type { Context } from 'hono'
import type { Env, Variables, UserRow, TotpCredentialRow, PasskeyCredentialRow } from '../types'
import { requireAuth } from '../middleware/auth'
import { uuid } from '../lib/id'
import { now, audit, tables, getSetting } from '../lib/db'
import { hashPassword, verifyPassword, beginLoginAttempt, loginAttemptSucceeded } from '../lib/auth'
import { generateTotpSecret, encryptTotpSecret, getTotpUri, verifyTotpCode } from '../lib/totp'
import { generateRegistrationOptions, verifyRegistrationResponse } from '@simplewebauthn/server'
import { isoBase64URL } from '@simplewebauthn/server/helpers'
import { KV } from '../lib/kv'
import { getRunPolicy, parseBoundedInt, pruneRuns } from '../lib/runs'
import {
  THEME_COLORS,
  ThemeColorColumnMissingError,
  isThemeColor,
  readThemeColor,
  writeThemeColor,
} from '../lib/theme-color'
import { resolveAppOrigin, resolveRpID } from '../lib/app-url'

const profile = new Hono<{ Bindings: Env; Variables: Variables }>()
profile.use('*', requireAuth)

function clientIp(c: { req: { header: (k: string) => string | undefined } }): string {
  return c.req.header('cf-connecting-ip') ?? 'unknown'
}

type Ctx = Context<{ Bindings: Env; Variables: Variables }>

// Re-checks the account password before security-sensitive changes, so a stolen access token
// alone cannot change the password or strip 2FA. Guesses count toward the same per-IP and
// per-account limits as the login form. Returns an error response, or null when confirmed.
async function confirmPassword(c: Ctx, password: unknown): Promise<Response | null> {
  if (typeof password !== 'string' || !password) return c.json({ error: 'Current password is required' }, 400)

  const T = tables(c.env)
  const user = await c.env.DB.prepare(`SELECT email, password_hash FROM ${T.users} WHERE id = ?1`)
    .bind(c.get('userId'))
    .first<{ email: string; password_hash: string | null }>()
  if (!user?.password_hash) return c.json({ error: 'No password set' }, 400)

  const ip = clientIp(c)
  if (!(await beginLoginAttempt(c.env, ip, user.email))) {
    return c.json({ error: 'Too many attempts. Try again later.' }, 429)
  }
  if (!(await verifyPassword(password, user.password_hash))) {
    return c.json({ error: 'Current password is incorrect' }, 403)
  }
  await loginAttemptSucceeded(c.env, ip, user.email)
  return null
}

// ── GET /api/profile/me ───────────────────────────────────────────────────────

profile.get('/me', async (c) => {
  const T = tables(c.env)
  const user = await c.env.DB.prepare(
    `SELECT id, email, name, role, email_verified, two_factor_required, created_at FROM ${T.users} WHERE id = ?1`
  )
    .bind(c.get('userId'))
    .first<Omit<UserRow, 'password_hash' | 'updated_at'>>()
  if (!user) return c.json({ error: 'User not found' }, 404)

  const totpRows = await c.env.DB.prepare(`SELECT id, name, created_at FROM ${T.totp_credentials} WHERE user_id = ?1`)
    .bind(user.id)
    .all<Pick<TotpCredentialRow, 'id' | 'name' | 'created_at'>>()
  const passkeyRows = await c.env.DB.prepare(
    `SELECT id, name, created_at FROM ${T.passkey_credentials} WHERE user_id = ?1`
  )
    .bind(user.id)
    .all<Pick<PasskeyCredentialRow, 'id' | 'name' | 'created_at'>>()

  return c.json({
    ...user,
    // Read on its own so this query never names the column: a database that has not run schema_v6
    // yet answers null here instead of failing, and signing in keeps working. See lib/theme-color.ts.
    theme_color: await readThemeColor(c.env, user.id),
    totpCredentials: totpRows.results,
    passkeyCredentials: passkeyRows.results,
  })
})

// ── PATCH /api/profile/me ─────────────────────────────────────────────────────

profile.patch('/me', async (c) => {
  const body = await c.req.json<{ name?: string }>().catch(() => null)
  if (!body?.name?.trim()) return c.json({ error: 'name is required' }, 400)
  const T = tables(c.env)
  await c.env.DB.prepare(`UPDATE ${T.users} SET name = ?1, updated_at = ?2 WHERE id = ?3`)
    .bind(body.name.trim(), now(), c.get('userId'))
    .run()
  return c.json({ message: 'Updated' })
})

// ── Saved-run settings ────────────────────────────────────────────────────────
// A user may keep fewer runs per notebook than the admin limit (never more), and sees how much
// of the storage quota their saved results use.

async function runSettings(c: Ctx) {
  const userId = c.get('userId')
  const T = tables(c.env)
  const [policy, used] = await Promise.all([
    getRunPolicy(c.env, userId),
    c.env.DB.prepare(`SELECT COALESCE(SUM(results_bytes), 0) AS bytes FROM ${T.notebook_runs} WHERE user_id = ?1`)
      .bind(userId)
      .first<{ bytes: number }>(),
  ])
  return {
    run_limit: policy.userLimit,
    admin_run_limit: policy.adminLimit,
    effective_run_limit: policy.effectiveLimit,
    storage_used_bytes: used?.bytes ?? 0,
    storage_quota_bytes: policy.quotaBytes,
  }
}

profile.get('/run-settings', async (c) => c.json(await runSettings(c)))

profile.put('/run-settings', async (c) => {
  const body = await c.req.json<{ run_limit?: unknown }>().catch(() => null)
  if (!body || !('run_limit' in body)) return c.json({ error: 'Invalid run_limit' }, 400)
  let runLimit: number | null = null
  if (body.run_limit !== null) {
    const { adminLimit } = await getRunPolicy(c.env, c.get('userId'))
    runLimit = typeof body.run_limit === 'number' ? parseBoundedInt(body.run_limit, 1, adminLimit) : null
    if (runLimit === null) return c.json({ error: 'Invalid run_limit' }, 400)
  }
  const T = tables(c.env)
  await c.env.DB.prepare(`UPDATE ${T.users} SET notebook_run_limit = ?1 WHERE id = ?2`)
    .bind(runLimit, c.get('userId'))
    .run()
  // Awaited so the returned usage already reflects the pruning
  await pruneRuns(c.env, { userId: c.get('userId') })
  return c.json(await runSettings(c))
})

// ── Theme colour ──────────────────────────────────────────────────────────────
// The account's brand-colour preset (see lib/theme-color.ts). null means never set — the browser
// then paints the default terracotta. Until the database has run schema_v6 the read answers null
// and a write answers 503 with an explanation, so the gap between a deploy and the admin's upgrade
// stays usable instead of exposing a missing column.

profile.get('/theme-color', async (c) => c.json({ theme_color: await readThemeColor(c.env, c.get('userId')) }))

profile.put('/theme-color', async (c) => {
  const body = await c.req.json<{ theme_color?: unknown }>().catch(() => null)
  if (!isThemeColor(body?.theme_color)) {
    return c.json({ error: `theme_color must be one of: ${THEME_COLORS.join(', ')}` }, 400)
  }
  try {
    await writeThemeColor(c.env, c.get('userId'), body.theme_color)
  } catch (err) {
    if (err instanceof ThemeColorColumnMissingError) return c.json({ error: err.message }, 503)
    throw err
  }
  return c.json({ theme_color: body.theme_color })
})

// ── POST /api/profile/change-password ────────────────────────────────────────

profile.post('/change-password', async (c) => {
  const body = await c.req.json<{ currentPassword?: string; newPassword?: string }>().catch(() => null)
  if (!body?.currentPassword || typeof body.newPassword !== 'string' || !body.newPassword) {
    return c.json({ error: 'currentPassword and newPassword are required' }, 400)
  }
  if (body.newPassword.length < 8) return c.json({ error: 'Password must be at least 8 characters' }, 400)
  if (body.newPassword.length > 256) return c.json({ error: 'Password too long' }, 400)

  const denied = await confirmPassword(c, body.currentPassword)
  if (denied) return denied

  const T = tables(c.env)
  const hash = await hashPassword(body.newPassword)
  await c.env.DB.prepare(`UPDATE ${T.users} SET password_hash = ?1, updated_at = ?2 WHERE id = ?3`)
    .bind(hash, now(), c.get('userId'))
    .run()
  await c.env.KV.put(KV.sessionInvalidatedAt(c.get('userId')), String(now()), { expirationTtl: 7 * 24 * 3600 })

  c.executionCtx.waitUntil(audit(c.env, { userId: c.get('userId'), action: 'change_password', ip: clientIp(c) }))
  return c.json({ message: 'Password changed' })
})

// ── TOTP Setup ────────────────────────────────────────────────────────────────

profile.post('/totp/setup', async (c) => {
  const body = await c.req.json<{ currentPassword?: unknown }>().catch(() => null)
  const denied = await confirmPassword(c, body?.currentPassword)
  if (denied) return denied

  const T = tables(c.env)
  const user = await c.env.DB.prepare(`SELECT email FROM ${T.users} WHERE id = ?1`)
    .bind(c.get('userId'))
    .first<{ email: string }>()
  if (!user) return c.json({ error: 'User not found' }, 404)

  const secret = generateTotpSecret()
  // Store plaintext secret temporarily in KV (5min) before user confirms
  await c.env.KV.put(KV.totpSetup(c.get('userId')), secret, { expirationTtl: 300 })

  const appName = (await getSetting(c.env, 'app_name')) ?? 'Zeta'
  const uri = getTotpUri(secret, user.email, appName)

  return c.json({ secret, uri })
})

profile.post('/totp/confirm', async (c) => {
  const body = await c.req.json<{ code?: unknown; name?: unknown }>().catch(() => null)
  if (typeof body?.code !== 'string' || !body.code) return c.json({ error: 'code is required' }, 400)

  const secret = await c.env.KV.get(KV.totpSetup(c.get('userId')))
  if (!secret) return c.json({ error: 'Setup session expired. Start over.' }, 400)

  if (!verifyTotpCode(secret, body.code)) return c.json({ error: 'Invalid code' }, 400)

  const encryptedSecret = await encryptTotpSecret(c.env, secret)
  await c.env.KV.delete(KV.totpSetup(c.get('userId')))

  const T = tables(c.env)
  const id = uuid()
  const label = typeof body.name === 'string' && body.name.trim() ? body.name.trim().slice(0, 64) : 'Authenticator'
  await c.env.DB.prepare(
    `INSERT INTO ${T.totp_credentials} (id, user_id, encrypted_secret, name, created_at) VALUES (?1, ?2, ?3, ?4, ?5)`
  )
    .bind(id, c.get('userId'), encryptedSecret, label, now())
    .run()
  c.executionCtx.waitUntil(
    audit(c.env, {
      userId: c.get('userId'),
      action: 'add_totp',
      resource: id,
      ip: clientIp(c),
    })
  )

  return c.json({ message: 'TOTP authenticator added' })
})

// Removing a second factor requires the current password: { "currentPassword": "..." }
profile.delete('/totp/:id', async (c) => {
  const body = await c.req.json<{ currentPassword?: unknown }>().catch(() => null)
  const denied = await confirmPassword(c, body?.currentPassword)
  if (denied) return denied

  const T = tables(c.env)
  const id = c.req.param('id')
  await c.env.DB.prepare(`DELETE FROM ${T.totp_credentials} WHERE id = ?1 AND user_id = ?2`)
    .bind(id, c.get('userId'))
    .run()
  c.executionCtx.waitUntil(
    audit(c.env, {
      userId: c.get('userId'),
      action: 'delete_totp',
      resource: id,
      ip: clientIp(c),
    })
  )
  return c.json({ message: 'TOTP credential removed' })
})

// ── Passkey (WebAuthn) ────────────────────────────────────────────────────────

profile.post('/passkey/register/options', async (c) => {
  const body = await c.req.json<{ currentPassword?: unknown }>().catch(() => null)
  const denied = await confirmPassword(c, body?.currentPassword)
  if (denied) return denied

  const T = tables(c.env)
  const user = await c.env.DB.prepare(`SELECT id, email, name FROM ${T.users} WHERE id = ?1`)
    .bind(c.get('userId'))
    .first<{ id: string; email: string; name: string }>()
  if (!user) return c.json({ error: 'User not found' }, 404)

  const existingCredentials = await c.env.DB.prepare(
    `SELECT credential_id FROM ${T.passkey_credentials} WHERE user_id = ?1`
  )
    .bind(user.id)
    .all<{ credential_id: string }>()

  const options = await generateRegistrationOptions({
    rpName: 'Zeta',
    rpID: resolveRpID(c),
    userID: new TextEncoder().encode(user.id) as Uint8Array<ArrayBuffer>,
    userName: user.email,
    userDisplayName: user.name || user.email,
    excludeCredentials: existingCredentials.results.map((r) => ({
      id: r.credential_id,
    })),
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
  })

  await c.env.KV.put(KV.passkeyRegChallenge(user.id), options.challenge, { expirationTtl: 300 })
  return c.json(options)
})

profile.post('/passkey/register/verify', async (c) => {
  const body = await c.req.json().catch(() => null)
  if (!body) return c.json({ error: 'Invalid body' }, 400)

  const expectedChallenge = await c.env.KV.get(KV.passkeyRegChallenge(c.get('userId')))
  if (!expectedChallenge) return c.json({ error: 'Challenge expired' }, 400)
  await c.env.KV.delete(KV.passkeyRegChallenge(c.get('userId')))

  let verification: Awaited<ReturnType<typeof verifyRegistrationResponse>>
  try {
    verification = await verifyRegistrationResponse({
      response: body,
      expectedChallenge,
      expectedOrigin: resolveAppOrigin(c),
      expectedRPID: resolveRpID(c),
      requireUserVerification: true,
    })
  } catch {
    return c.json({ error: 'Verification failed' }, 400)
  }

  if (!verification.verified || !verification.registrationInfo) {
    return c.json({ error: 'Verification failed' }, 400)
  }

  const { credential } = verification.registrationInfo
  const credId = credential.id
  const pubKey = isoBase64URL.fromBuffer(credential.publicKey as Uint8Array<ArrayBuffer>)
  const counter = credential.counter
  const name = 'Passkey'

  const T = tables(c.env)
  const id = uuid()
  await c.env.DB.prepare(
    `INSERT INTO ${T.passkey_credentials} (id, user_id, credential_id, public_key, sign_count, name, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`
  )
    .bind(id, c.get('userId'), credId, pubKey, counter, name, now())
    .run()
  c.executionCtx.waitUntil(
    audit(c.env, {
      userId: c.get('userId'),
      action: 'add_passkey',
      resource: id,
      ip: clientIp(c),
    })
  )

  return c.json({ message: 'Passkey registered' })
})

profile.delete('/passkey/:id', async (c) => {
  const body = await c.req.json<{ currentPassword?: unknown }>().catch(() => null)
  const denied = await confirmPassword(c, body?.currentPassword)
  if (denied) return denied

  const T = tables(c.env)
  const id = c.req.param('id')
  await c.env.DB.prepare(`DELETE FROM ${T.passkey_credentials} WHERE id = ?1 AND user_id = ?2`)
    .bind(id, c.get('userId'))
    .run()
  c.executionCtx.waitUntil(
    audit(c.env, {
      userId: c.get('userId'),
      action: 'delete_passkey',
      resource: id,
      ip: clientIp(c),
    })
  )
  return c.json({ message: 'Passkey removed' })
})

export default profile
