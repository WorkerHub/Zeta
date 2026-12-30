import { isoBase64URL } from '@simplewebauthn/server/helpers'
import type { Env } from '../types'
import { tables } from './db'
import { KV } from './kv'

// ── Password (PBKDF2 via WebCrypto) ─────────────────────────────────────────

// OWASP recommends 600k iterations for PBKDF2-SHA256, but the Workers runtime rejects
// deriveBits() with more than 100k ("iteration counts above 100000 are not supported"), so this
// is the highest count that works here. Moving past it means a different KDF (e.g. scrypt or
// Argon2 compiled to Wasm), which the Workers CPU limits make costly.
const PBKDF2_ITERATIONS = 100_000
const SALT_LEN = 32

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(SALT_LEN))
  const keyMaterial = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, [
    'deriveBits',
  ])
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations: PBKDF2_ITERATIONS },
    keyMaterial,
    256
  )
  const saltHex = bufToHex(salt)
  const hashHex = bufToHex(new Uint8Array(bits))
  return `pbkdf2:${PBKDF2_ITERATIONS}:${saltHex}:${hashHex}`
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split(':')
  if (parts.length !== 4 || parts[0] !== 'pbkdf2') return false
  const [, iterStr, saltHex, hashHex] = parts
  const iterations = parseInt(iterStr ?? '0', 10)
  if (Number.isNaN(iterations) || iterations <= 0 || iterations > PBKDF2_ITERATIONS) return false
  const salt = hexToBuf(saltHex ?? '')
  const expected = hexToBuf(hashHex ?? '')
  const keyMaterial = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, [
    'deriveBits',
  ])
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, keyMaterial, 256)
  // Constant-time compare
  const derived = new Uint8Array(bits)
  if (derived.length !== expected.length) return false
  let diff = 0
  for (let i = 0; i < derived.length; i++) diff |= (derived[i] ?? 0) ^ (expected[i] ?? 0)
  return diff === 0
}

// ── JWT (HS256) ──────────────────────────────────────────────────────────────

// Tokens are bound to the deployment that minted them: `iss` and `aud` both carry its APP_URL,
// so a token from another deployment that happens to share JWT_SECRET (staging vs. production)
// is rejected. Changing APP_URL therefore signs everybody out.
export type JwtEnv = Pick<Env, 'JWT_SECRET' | 'APP_URL'>

interface RegisteredClaims {
  iss?: string
  aud?: string
}

function jwtAudience(env: JwtEnv): string {
  return env.APP_URL?.trim().replace(/\/+$/, '') || 'zeta'
}

// Refresh tokens issued before tokens carried iss/aud (up to 7 days old) stay valid so upgrading
// does not sign everybody out; ones minted later without the claims come from an outdated
// deployment and are refused. Once this date is more than REFRESH_TTL past, the exception
// matches nothing and can be removed.
const LEGACY_REFRESH_CUTOFF = Date.UTC(2026, 10, 1) / 1000

export interface AccessTokenPayload extends RegisteredClaims {
  sub: string
  role: 'admin' | 'member'
  jti: string
  iat: number
  exp: number
  type: 'access'
}

export interface RefreshTokenPayload extends RegisteredClaims {
  sub: string
  jti: string
  iat: number
  exp: number
  type: 'refresh'
}

export interface Pending2faTokenPayload extends RegisteredClaims {
  sub: string
  jti: string
  iat: number
  exp: number
  type: 'pending_2fa'
}

export interface SparkUiSessionPayload extends RegisteredClaims {
  sub: string
  role: 'admin' | 'member'
  db: string
  jti: string
  iat: number
  exp: number
  type: 'spark_ui'
}

export interface HistoryServerSessionPayload extends RegisteredClaims {
  sub: string
  role: 'admin' | 'member'
  db: string
  jti: string
  iat: number
  exp: number
  type: 'history_server'
}

export interface WorkerUiSessionPayload extends RegisteredClaims {
  sub: string
  role: 'admin' | 'member'
  db: string
  jti: string
  iat: number
  exp: number
  type: 'worker_ui'
}

export interface MasterUiSessionPayload extends RegisteredClaims {
  sub: string
  role: 'admin' | 'member'
  db: string
  jti: string
  iat: number
  exp: number
  type: 'master_ui'
}

const ACCESS_TTL = 15 * 60 // 15 min
const REFRESH_TTL = 7 * 24 * 3600 // 7 days
const PENDING_TTL = 10 * 60 // 10 min
export const SPARK_UI_SESSION_TTL = 24 * 3600 // 24 hours
export const HISTORY_SERVER_SESSION_TTL = 24 * 3600 // 24 hours
export const WORKER_UI_SESSION_TTL = 24 * 3600 // 24 hours
export const MASTER_UI_SESSION_TTL = 24 * 3600 // 24 hours

async function hmacKey(secret: string): Promise<CryptoKey> {
  if (typeof secret !== 'string' || secret.trim().length === 0 || secret.trim().endsWith('_PLACEHOLDER')) {
    throw new Error('JWT_SECRET is not configured')
  }
  return crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
    'verify',
  ])
}

function b64url(buf: ArrayBuffer | Uint8Array): string {
  const arr = buf instanceof Uint8Array ? buf : new Uint8Array(buf)
  let binary = ''
  for (let i = 0; i < arr.length; i++) binary += String.fromCharCode(arr[i]!)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '')
}

function b64urlDecode(s: string): Uint8Array {
  const padded = s
    .replace(/-/g, '+')
    .replace(/_/g, '/')
    .padEnd(s.length + ((4 - (s.length % 4)) % 4), '=')
  const bin = atob(padded)
  return Uint8Array.from(bin, (c) => c.charCodeAt(0))
}

async function signJwt(payload: Record<string, unknown>, env: JwtEnv): Promise<string> {
  const audience = jwtAudience(env)
  const header = b64url(new TextEncoder().encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })))
  const body = b64url(new TextEncoder().encode(JSON.stringify({ ...payload, iss: audience, aud: audience })))
  const key = await hmacKey(env.JWT_SECRET)
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${header}.${body}`))
  return `${header}.${body}.${b64url(sig)}`
}

// `legacyBefore`: also accept tokens without iss/aud whose iat lies before this timestamp.
async function verifyJwt<T extends RegisteredClaims>(token: string, env: JwtEnv, legacyBefore = 0): Promise<T | null> {
  const parts = token.split('.')
  if (parts.length !== 3) return null
  const [header, body, sig] = parts as [string, string, string]
  try {
    const headerObj = JSON.parse(new TextDecoder().decode(b64urlDecode(header))) as { alg?: string }
    if (headerObj.alg !== 'HS256') return null
    const sigBytes = b64urlDecode(sig)
    const key = await hmacKey(env.JWT_SECRET)
    const valid = await crypto.subtle.verify('HMAC', key, sigBytes, new TextEncoder().encode(`${header}.${body}`))
    if (!valid) return null
    const payload = JSON.parse(new TextDecoder().decode(b64urlDecode(body))) as T & { exp?: unknown; iat?: unknown }
    if (typeof payload.exp !== 'number' || payload.exp < Math.floor(Date.now() / 1000)) return null
    const audience = jwtAudience(env)
    if (payload.iss !== audience || payload.aud !== audience) {
      const legacy =
        payload.iss === undefined &&
        payload.aud === undefined &&
        typeof payload.iat === 'number' &&
        payload.iat < legacyBefore
      if (!legacy) return null
    }
    return payload
  } catch {
    return null
  }
}

export async function createAccessToken(userId: string, role: 'admin' | 'member', env: JwtEnv): Promise<string> {
  const now = Math.floor(Date.now() / 1000)
  return signJwt(
    {
      sub: userId,
      role,
      jti: crypto.randomUUID(),
      iat: now,
      exp: now + ACCESS_TTL,
      type: 'access',
    },
    env
  )
}

export async function createRefreshToken(userId: string, env: JwtEnv): Promise<string> {
  const now = Math.floor(Date.now() / 1000)
  return signJwt(
    {
      sub: userId,
      jti: crypto.randomUUID(),
      iat: now,
      exp: now + REFRESH_TTL,
      type: 'refresh',
    },
    env
  )
}

export async function createPending2faToken(userId: string, env: JwtEnv): Promise<string> {
  const now = Math.floor(Date.now() / 1000)
  return signJwt(
    {
      sub: userId,
      jti: crypto.randomUUID(),
      iat: now,
      exp: now + PENDING_TTL,
      type: 'pending_2fa',
    },
    env
  )
}

export async function verifyAccessToken(token: string | undefined, env: JwtEnv): Promise<AccessTokenPayload | null> {
  if (!token) return null
  const payload = await verifyJwt<AccessTokenPayload>(token, env)
  if (payload?.type !== 'access') return null
  return payload
}

export async function verifyRefreshToken(token: string | undefined, env: JwtEnv): Promise<RefreshTokenPayload | null> {
  if (!token) return null
  const payload = await verifyJwt<RefreshTokenPayload>(token, env, LEGACY_REFRESH_CUTOFF)
  if (payload?.type !== 'refresh') return null
  return payload
}

export async function verifyPending2faToken(
  token: string | undefined,
  env: JwtEnv
): Promise<Pending2faTokenPayload | null> {
  if (!token) return null
  const payload = await verifyJwt<Pending2faTokenPayload>(token, env)
  if (payload?.type !== 'pending_2fa') return null
  return payload
}

export async function createSparkUiSessionToken(
  args: { userId: string; role: 'admin' | 'member'; databaseId: string },
  env: JwtEnv
): Promise<string> {
  const now = Math.floor(Date.now() / 1000)
  return signJwt(
    {
      sub: args.userId,
      role: args.role,
      db: args.databaseId,
      jti: crypto.randomUUID(),
      iat: now,
      exp: now + SPARK_UI_SESSION_TTL,
      type: 'spark_ui',
    },
    env
  )
}

export async function verifySparkUiSessionToken(
  token: string | undefined,
  env: JwtEnv
): Promise<SparkUiSessionPayload | null> {
  if (!token) return null
  const payload = await verifyJwt<SparkUiSessionPayload>(token, env)
  if (payload?.type !== 'spark_ui') return null
  return payload
}

export async function createHistoryServerSessionToken(
  args: { userId: string; role: 'admin' | 'member'; databaseId: string },
  env: JwtEnv
): Promise<string> {
  const now = Math.floor(Date.now() / 1000)
  return signJwt(
    {
      sub: args.userId,
      role: args.role,
      db: args.databaseId,
      jti: crypto.randomUUID(),
      iat: now,
      exp: now + HISTORY_SERVER_SESSION_TTL,
      type: 'history_server',
    },
    env
  )
}

export async function verifyHistoryServerSessionToken(
  token: string | undefined,
  env: JwtEnv
): Promise<HistoryServerSessionPayload | null> {
  if (!token) return null
  const payload = await verifyJwt<HistoryServerSessionPayload>(token, env)
  if (payload?.type !== 'history_server') return null
  return payload
}

export async function createWorkerUiSessionToken(
  args: { userId: string; role: 'admin' | 'member'; databaseId: string },
  env: JwtEnv
): Promise<string> {
  const now = Math.floor(Date.now() / 1000)
  return signJwt(
    {
      sub: args.userId,
      role: args.role,
      db: args.databaseId,
      jti: crypto.randomUUID(),
      iat: now,
      exp: now + WORKER_UI_SESSION_TTL,
      type: 'worker_ui',
    },
    env
  )
}

export async function verifyWorkerUiSessionToken(
  token: string | undefined,
  env: JwtEnv
): Promise<WorkerUiSessionPayload | null> {
  if (!token) return null
  const payload = await verifyJwt<WorkerUiSessionPayload>(token, env)
  if (payload?.type !== 'worker_ui') return null
  return payload
}

export async function createMasterUiSessionToken(
  args: { userId: string; role: 'admin' | 'member'; databaseId: string },
  env: JwtEnv
): Promise<string> {
  const now = Math.floor(Date.now() / 1000)
  return signJwt(
    {
      sub: args.userId,
      role: args.role,
      db: args.databaseId,
      jti: crypto.randomUUID(),
      iat: now,
      exp: now + MASTER_UI_SESSION_TTL,
      type: 'master_ui',
    },
    env
  )
}

export async function verifyMasterUiSessionToken(
  token: string | undefined,
  env: JwtEnv
): Promise<MasterUiSessionPayload | null> {
  if (!token) return null
  const payload = await verifyJwt<MasterUiSessionPayload>(token, env)
  if (payload?.type !== 'master_ui') return null
  return payload
}

export async function revokeRefreshToken(env: Env, jti: string): Promise<void> {
  await env.KV.put(KV.jtiDeny(jti), '1', { expirationTtl: REFRESH_TTL })
}

export async function isRefreshTokenRevoked(env: Env, jti: string): Promise<boolean> {
  return (await env.KV.get(KV.jtiDeny(jti))) !== null
}

// ── Rate limiting ─────────────────────────────────────────────────────────────

// Counters live in the D1 rate_limits table: each hit is a single upsert, and D1 runs every
// statement on one primary, so concurrent requests can no longer all read the same count and
// slip past the limit (KV's read-then-write could, and KV reads are only eventually
// consistent). Fixed window: the first hit after expiry starts a new one.
//
// Deployments that have not re-run POST /api/setup (or applied migration 0003) yet lack the
// table; they fall back to the old, approximate KV counters instead of failing every login.
// Any other D1 error is rethrown: falling back on outages would hide them and split one key's
// count across two stores.

let warnedKvFallback = false

// Returns normally only for a missing rate_limits table (D1: "no such table: <prefix>rate_limits").
function kvFallback(err: unknown): void {
  if (!/no such table: \w*rate_limits\b/.test(err instanceof Error ? err.message : String(err))) throw err
  if (warnedKvFallback) return
  warnedKvFallback = true
  console.warn('rate_limits table missing, using approximate KV counters. Re-run POST /api/setup.')
}

// Records one hit against `key` and returns the count in the current window (this hit included)
// together with the window's expiry, so callers can report an exact Retry-After.
async function hitCounter(env: Env, key: string, ttl: number): Promise<{ count: number; expiresAt: number }> {
  const ts = Math.floor(Date.now() / 1000)
  const expiresAt = ts + ttl
  try {
    const T = tables(env)
    const row = await env.DB.prepare(
      `INSERT INTO ${T.rate_limits} (key, count, expires_at) VALUES (?1, 1, ?2)
       ON CONFLICT(key) DO UPDATE SET
         count = CASE WHEN expires_at <= ?3 THEN 1 ELSE count + 1 END,
         expires_at = CASE WHEN expires_at <= ?3 THEN ?2 ELSE expires_at END
       RETURNING count, expires_at`
    )
      .bind(key, expiresAt, ts)
      .first<{ count: number; expires_at: number }>()
    if (!row) throw new Error('rate_limits upsert returned no row')
    // Expired rows are otherwise only reset on their next hit; sweep them now and then.
    if (Math.random() < 0.01) {
      await env.DB.prepare(`DELETE FROM ${T.rate_limits} WHERE expires_at <= ?1`).bind(ts).run()
    }
    return { count: row.count, expiresAt: row.expires_at }
  } catch (err) {
    kvFallback(err)
    const count = parseInt((await env.KV.get(key)) ?? '0', 10) + 1
    await env.KV.put(key, String(count), { expirationTtl: ttl })
    return { count, expiresAt }
  }
}

// Takes back one hit, e.g. a login attempt that turned out to use the right password.
async function undoHit(env: Env, key: string, ttl: number): Promise<void> {
  try {
    const T = tables(env)
    await env.DB.prepare(`UPDATE ${T.rate_limits} SET count = MAX(count - 1, 0) WHERE key = ?1`).bind(key).run()
  } catch (err) {
    kvFallback(err)
    const count = parseInt((await env.KV.get(key)) ?? '0', 10)
    if (count > 0) await env.KV.put(key, String(count - 1), { expirationTtl: ttl })
  }
}

async function clearCounter(env: Env, key: string): Promise<void> {
  try {
    const T = tables(env)
    await env.DB.prepare(`DELETE FROM ${T.rate_limits} WHERE key = ?1`).bind(key).run()
  } catch (err) {
    kvFallback(err)
    await env.KV.delete(key)
  }
}

// Counts one attempt and returns false once more than `limit` were made in the window.
export async function checkRateLimit(env: Env, key: string, limit: number, ttl: number): Promise<boolean> {
  return (await hitCounter(env, key, ttl)).count <= limit
}

const LOGIN_WINDOW = 15 * 60

// Reserves an attempt against both the IP and the targeted account *before* the password is
// checked, so a burst of parallel guesses is counted in full. Returns false when either limit is
// exceeded. Callers must call loginAttemptSucceeded() once the password turns out to be right.
export async function beginLoginAttempt(env: Env, ip: string, email: string): Promise<boolean> {
  const [byIp, byAccount] = await Promise.all([
    hitCounter(env, KV.loginAttempts(ip), LOGIN_WINDOW),
    hitCounter(env, KV.loginAttempts(`acct:${email}`), LOGIN_WINDOW),
  ])
  return byIp.count <= 20 && byAccount.count <= 10
}

// Checks whether an IP is currently blocked from logging in (more than 20 failed attempts in the window)
// without incrementing the counter.
export async function isIpLoginBlocked(env: Env, ip: string): Promise<boolean> {
  const ts = Math.floor(Date.now() / 1000)
  try {
    const T = tables(env)
    const row = await env.DB.prepare(`SELECT count FROM ${T.rate_limits} WHERE key = ?1 AND expires_at > ?2`)
      .bind(KV.loginAttempts(ip), ts)
      .first<{ count: number }>()
    if (row && row.count > 20) return true
    return false
  } catch (err) {
    kvFallback(err)
    const count = parseInt((await env.KV.get(KV.loginAttempts(ip))) ?? '0', 10)
    return count > 20
  }
}

// Checks options rate limit:
// 1. Returns false if the IP has been locked out from too many failed login attempts (> 20)
// 2. Returns false if the IP exceeds options request limit (30 requests per 15 minutes)
export async function checkPasskeyLoginOptionsRateLimit(env: Env, ip: string): Promise<boolean> {
  if (await isIpLoginBlocked(env, ip)) return false
  return checkRateLimit(env, KV.passkeyLoginOptionsAttempts(ip), 30, LOGIN_WINDOW)
}

// Reserves an attempt against the IP before verifying passkey assertion.
export async function beginPasskeyLoginAttempt(env: Env, ip: string): Promise<boolean> {
  const byIp = await hitCounter(env, KV.loginAttempts(ip), LOGIN_WINDOW)
  return byIp.count <= 20
}

// Checks account-level login attempt rate limit once the credential resolves to a user.
export async function checkAccountLoginRateLimit(env: Env, email: string): Promise<boolean> {
  const byAccount = await hitCounter(env, KV.loginAttempts(`acct:${email}`), LOGIN_WINDOW)
  return byAccount.count <= 10
}

/**
 * Resolves the userHandle sent by the authenticator in an assertion.
 * In discoverable credential assertion, userHandle is base64url encoded UTF-8 bytes of user.id.
 * Normalizes to the string user ID (UUID).
 */
export function parseUserHandle(userHandle: unknown): string | null {
  if (typeof userHandle !== 'string' || !userHandle.trim()) {
    return null
  }
  const trimmed = userHandle.trim()
  try {
    const text = isoBase64URL.toUTF8String(trimmed)
    if (text && !text.includes('\uFFFD')) {
      return text
    }
  } catch {}
  return trimmed || null
}

/**
 * Extracts challenge string from WebAuthn clientDataJSON (base64url encoded).
 */
export function extractChallengeFromClientData(clientDataJSON: string): string | null {
  if (typeof clientDataJSON !== 'string' || !clientDataJSON.trim()) {
    return null
  }
  try {
    const text = isoBase64URL.toUTF8String(clientDataJSON.trim())
    const parsed = JSON.parse(text)
    return typeof parsed?.challenge === 'string' ? parsed.challenge : null
  } catch {
    return null
  }
}

// Clears the account counter and gives the IP its reserved attempt back: only failures count
// against an IP, and a successful login must not wipe the IP's failure history either.
export async function loginAttemptSucceeded(env: Env, ip: string, email: string): Promise<void> {
  await Promise.all([
    undoHit(env, KV.loginAttempts(ip), LOGIN_WINDOW),
    clearCounter(env, KV.loginAttempts(`acct:${email}`)),
  ])
}

export async function check2faRateLimit(env: Env, userId: string): Promise<boolean> {
  return checkRateLimit(env, KV.twoFactorAttempts(userId), 5, 10 * 60)
}

export async function reset2faAttempts(env: Env, userId: string): Promise<void> {
  await clearCounter(env, KV.twoFactorAttempts(userId))
}

export async function checkEmailRateLimit(env: Env, ip: string): Promise<boolean> {
  return checkRateLimit(env, KV.emailAttempts(ip), 3, 15 * 60)
}

export async function checkRegisterRateLimit(env: Env, ip: string): Promise<boolean> {
  return checkRateLimit(env, KV.registerAttempts(ip), 5, 15 * 60)
}

const SETUP_WINDOW = 10 * 60
const SETUP_LIMIT = 3

// Counts a setup attempt by IP and reports how many seconds remain in the current window once the
// limit is exceeded (0 while still allowed), so the caller can send an exact Retry-After header.
export async function checkSetupRateLimit(env: Env, ip: string): Promise<{ allowed: boolean; retryAfter: number }> {
  const { count, expiresAt } = await hitCounter(env, KV.setupAttempts(ip), SETUP_WINDOW)
  if (count <= SETUP_LIMIT) return { allowed: true, retryAfter: 0 }
  return { allowed: false, retryAfter: Math.max(0, expiresAt - Math.floor(Date.now() / 1000)) }
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function bufToHex(buf: Uint8Array): string {
  return Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join('')
}

function hexToBuf(hex: string): Uint8Array {
  const len = hex.length / 2
  const arr = new Uint8Array(len)
  for (let i = 0; i < len; i++) arr[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return arr
}
