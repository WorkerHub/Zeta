import type { Env } from '../types'
import { openSecret } from './secrets'

// ── Spark access payload (third-phase SparkSQL targets) ────────────────────────────────────────
// A Spark target is not a connection string: the machine is reached through a published port that
// checks two tokens — the platform one (`Authorization: Bearer`, verified by the publish proxy) and
// the application one (`X-Auth-Token`, verified by the service behind it). Neither may ride in the
// URL: the proxy accepts `?_token=`, and a URL is kept in query history, logs and error messages.
//
// Validation lives here, in one place, for both paths that see a payload: the admin registration
// (which seals the normalised result) and the query path (which unseals it and normalises it again),
// so an old or hand-edited row can never smuggle in a different shape.

export interface SparkAccess {
  /** `https://host[:port][/path]` — no query string, no fragment, no trailing slash. */
  url: string
  platform_token: string
  app_token: string
  ui_url?: string
  ui_platform_token?: string
  livy_url?: string
  livy_platform_token?: string
  history_url?: string
  history_platform_token?: string
  worker_url?: string
  worker_platform_token?: string
  master_url?: string
  master_platform_token?: string
}

export interface SparkAccessOk {
  ok: true
  access: SparkAccess
  /** The publish host, used as the registration's default display name. */
  host: string
}

export interface SparkAccessError {
  ok: false
  /** Safe to show: it names the rule that failed, never the URL or a token. */
  error: string
}

export type SparkAccessResult = SparkAccessOk | SparkAccessError

const MAX_URL_LENGTH = 2048

const MAX_TOKEN_LENGTH = 4096

// A token travels as an HTTP header value: any whitespace or C0/DEL control character would break the
// request, and a line break would let a stored token inject headers of its own.
function hasUnsendableCharacter(value: string): boolean {
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0
    if (/\s/.test(ch) || code < 0x20 || code === 0x7f) return true
  }
  return false
}

// Query parameters that carry an address token. A published port accepts `?_token=`, so a pasted
// publish link holds the token there; the normaliser splits it out and stores only the clean
// address, so the token never lands in a stored or logged URL.
const URL_TOKEN_PARAMETERS = new Set(['_token', 'token', 'access_token'])

function readToken(value: unknown, label: string): { ok: true; token: string } | { ok: false; error: string } {
  if (typeof value !== 'string' || !value.trim()) return { ok: false, error: `The ${label} is required.` }
  const token = value.trim()
  if (token.length > MAX_TOKEN_LENGTH) return { ok: false, error: `The ${label} is too long.` }
  if (hasUnsendableCharacter(token)) return { ok: false, error: `The ${label} must not contain spaces or line breaks.` }
  return { ok: true, token }
}

// A publish link is the single field an admin pastes: the full published address that carries the
// platform token as `?_token=`. The normaliser splits the token out and stores the clean address,
// so the token only ever travels as a `Authorization: Bearer` header.
function splitPublishLink(
  raw: string,
  label: string
): { ok: true; url: string; token: string } | { ok: false; error: string } {
  if (raw.length > MAX_URL_LENGTH) return { ok: false, error: `The ${label} publish link is too long.` }

  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return { ok: false, error: `That is not a valid ${label} publish link.` }
  }
  if (parsed.protocol !== 'https:') return { ok: false, error: `The ${label} publish link must start with https://.` }
  if (!parsed.hostname) return { ok: false, error: `The ${label} publish link is missing a host.` }
  if (parsed.username || parsed.password) {
    return { ok: false, error: `The ${label} publish link must not carry a username or password.` }
  }

  let token = ''
  for (const [key, value] of parsed.searchParams.entries()) {
    if (URL_TOKEN_PARAMETERS.has(key.toLowerCase())) {
      token = value
      break
    }
  }
  if (!token.trim()) {
    return { ok: false, error: `The ${label} publish link must carry an address token (?_token=).` }
  }
  const tokenResult = readToken(token, `${label} address token`)
  if (!tokenResult.ok) return tokenResult

  return {
    ok: true,
    url: `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`,
    token: tokenResult.token,
  }
}

// The stored, normalised shape (clean address + separate platform token) must round-trip through
// this same normaliser, so an old or hand-edited row can never smuggle a different URL shape in.
function validatePublishUrl(raw: string, label: string): { ok: true; url: string } | { ok: false; error: string } {
  if (raw.length > MAX_URL_LENGTH) return { ok: false, error: `The ${label} publish URL is too long.` }

  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return { ok: false, error: `That is not a valid ${label} publish URL.` }
  }
  if (parsed.protocol !== 'https:') return { ok: false, error: `The ${label} publish URL must start with https://.` }
  if (!parsed.hostname) return { ok: false, error: `The ${label} publish URL is missing a host.` }
  if (parsed.username || parsed.password) {
    return { ok: false, error: `The ${label} publish URL must not carry a username or password.` }
  }
  for (const key of parsed.searchParams.keys()) {
    if (URL_TOKEN_PARAMETERS.has(key.toLowerCase())) {
      return { ok: false, error: `The ${label} publish URL carries an address token; it must not.` }
    }
  }
  return { ok: true, url: `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}` }
}

// Resolves one group that is entered as a single publish link but stored as a clean address plus a
// separate platform token, where the same field name carries either shape (`connection_url`,
// `ui_url`, `livy_url`, `history_url`). A pasted link with `?_token=` is split; a clean address
// must come with its separate token (the stored round-trip shape) and is otherwise refused.
function resolveSameFieldPublish(
  rawAddress: string,
  rawToken: string,
  label: string,
  opts: { required: boolean }
): { ok: true; url?: string; token?: string } | { ok: false; error: string } {
  const hasAddress = rawAddress.length > 0
  const hasToken = rawToken.length > 0

  if (!hasAddress) {
    if (opts.required) return { ok: false, error: `The ${label} publish link is required.` }
    if (hasToken) {
      return {
        ok: false,
        error: `The ${label} publish URL and platform token must both be provided or both omitted.`,
      }
    }
    return { ok: true }
  }

  // Decide the shape by whether the address carries a token parameter.
  let tokenParam: string | null = null
  try {
    const parsed = new URL(rawAddress)
    for (const [key, value] of parsed.searchParams.entries()) {
      if (URL_TOKEN_PARAMETERS.has(key.toLowerCase())) {
        tokenParam = value
        break
      }
    }
  } catch {
    // Leave null; splitPublishLink reports the parse error.
  }

  if (tokenParam !== null) {
    if (hasToken) {
      return {
        ok: false,
        error: `Provide the ${label} either as a publish link or as separate url and token fields, not both.`,
      }
    }
    return splitPublishLink(rawAddress, label)
  }

  // No token in the address: the stored pair shape. A clean link without a token is refused.
  if (!hasToken) {
    return { ok: false, error: `The ${label} publish link must carry an address token (?_token=).` }
  }
  const token = readToken(rawToken, `${label} platform token`)
  if (!token.ok) return token
  const url = validatePublishUrl(rawAddress, label)
  if (!url.ok) return url
  return { ok: true, url: url.url, token: token.token }
}

// Resolves a group entered through a dedicated publish-link field distinct from its stored clean
// address (`worker_ui_url`/`worker_url`, `master_ui_url`/`master_url`). The two shapes are
// mutually exclusive; the stored pair round-trips here.
function resolveDistinctPublish(
  publishRaw: string,
  storedUrlRaw: string,
  storedTokenRaw: string,
  label: string
): { ok: true; url?: string; token?: string } | { ok: false; error: string } {
  const hasPublish = publishRaw.length > 0
  const hasStoredUrl = storedUrlRaw.length > 0
  const hasStoredToken = storedTokenRaw.length > 0

  if (hasPublish && (hasStoredUrl || hasStoredToken)) {
    return {
      ok: false,
      error: `Provide the ${label} either as a publish link or as separate url and token fields, not both.`,
    }
  }
  if (hasPublish) return splitPublishLink(publishRaw, label)
  if (hasStoredUrl !== hasStoredToken) {
    return {
      ok: false,
      error: `The ${label} publish URL and platform token must both be provided or both omitted.`,
    }
  }
  if (hasStoredUrl && hasStoredToken) {
    const token = readToken(storedTokenRaw, `${label} platform token`)
    if (!token.ok) return token
    const url = validatePublishUrl(storedUrlRaw, label)
    if (!url.ok) return url
    return { ok: true, url: url.url, token: token.token }
  }
  return { ok: true }
}

/** Whether a pasted address carries one of the publish-token query parameters (`?_token=`). */
export function publishLinkCarriesToken(raw: string): boolean {
  try {
    const parsed = new URL(raw)
    for (const key of parsed.searchParams.keys()) {
      if (URL_TOKEN_PARAMETERS.has(key.toLowerCase())) return true
    }
  } catch {
    // Not parseable: treated as a clean address by the caller.
  }
  return false
}

// Validates one payload — a pasted registration or a stored, unsealed one — and rewrites it into the
// exact form that is sealed and handed to the executor. Errors are deliberately generic: the input
// carries the address and its tokens.
export function normalizeSparkAccess(input: unknown): SparkAccessResult {
  const payload = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>

  const app = readToken(payload.app_token, 'application token')
  if (!app.ok) return app

  // Query service (required). Its publish link is entered as `connection_url` (mapped to `url` by
  // the admin routes) and may carry the platform token as `?_token=`; the application token stays a
  // separate field because it is the service's own credential, never part of a publish link.
  const rawQuery = typeof payload.url === 'string' ? payload.url.trim() : ''
  const rawQueryToken = typeof payload.platform_token === 'string' ? payload.platform_token.trim() : ''
  const query = resolveSameFieldPublish(rawQuery, rawQueryToken, 'Query Service', { required: true })
  if (!query.ok) return query
  const url = query.url!
  const platform_token = query.token!

  let host: string
  try {
    host = new URL(url).hostname
  } catch {
    host = 'spark'
  }

  const rawUi = typeof payload.ui_url === 'string' ? payload.ui_url.trim() : ''
  const rawUiToken = typeof payload.ui_platform_token === 'string' ? payload.ui_platform_token.trim() : ''
  const ui = resolveSameFieldPublish(rawUi, rawUiToken, 'Spark UI', { required: false })
  if (!ui.ok) return ui

  const rawLivy = typeof payload.livy_url === 'string' ? payload.livy_url.trim() : ''
  const rawLivyToken = typeof payload.livy_platform_token === 'string' ? payload.livy_platform_token.trim() : ''
  const livy = resolveSameFieldPublish(rawLivy, rawLivyToken, 'Livy', { required: false })
  if (!livy.ok) return livy

  const rawHistory = typeof payload.history_url === 'string' ? payload.history_url.trim() : ''
  const rawHistoryToken =
    typeof payload.history_platform_token === 'string' ? payload.history_platform_token.trim() : ''
  const history = resolveSameFieldPublish(rawHistory, rawHistoryToken, 'History Server', { required: false })
  if (!history.ok) return history

  const rawWorkerPublish = typeof payload.worker_ui_url === 'string' ? payload.worker_ui_url.trim() : ''
  const rawWorkerUrl = typeof payload.worker_url === 'string' ? payload.worker_url.trim() : ''
  const rawWorkerToken = typeof payload.worker_platform_token === 'string' ? payload.worker_platform_token.trim() : ''
  const worker = resolveDistinctPublish(rawWorkerPublish, rawWorkerUrl, rawWorkerToken, 'Worker UI')
  if (!worker.ok) return worker

  const rawMasterPublish = typeof payload.master_ui_url === 'string' ? payload.master_ui_url.trim() : ''
  const rawMasterUrl = typeof payload.master_url === 'string' ? payload.master_url.trim() : ''
  const rawMasterToken = typeof payload.master_platform_token === 'string' ? payload.master_platform_token.trim() : ''
  const master = resolveDistinctPublish(rawMasterPublish, rawMasterUrl, rawMasterToken, 'Master UI')
  if (!master.ok) return master

  return {
    ok: true,
    access: {
      url,
      platform_token,
      app_token: app.token,
      ...(ui.url && ui.token ? { ui_url: ui.url, ui_platform_token: ui.token } : {}),
      ...(livy.url && livy.token ? { livy_url: livy.url, livy_platform_token: livy.token } : {}),
      ...(history.url && history.token ? { history_url: history.url, history_platform_token: history.token } : {}),
      ...(worker.url && worker.token ? { worker_url: worker.url, worker_platform_token: worker.token } : {}),
      ...(master.url && master.token ? { master_url: master.url, master_platform_token: master.token } : {}),
    },
    host,
  }
}

export function hasSparkUi(access: unknown): boolean {
  if (!access || typeof access !== 'object') return false
  const a = access as Record<string, unknown>
  return (
    typeof a.ui_url === 'string' &&
    a.ui_url.length > 0 &&
    typeof a.ui_platform_token === 'string' &&
    a.ui_platform_token.length > 0
  )
}

export function hasLivyConfig(access: unknown): boolean {
  if (!access || typeof access !== 'object') return false
  const a = access as Record<string, unknown>
  return (
    typeof a.livy_url === 'string' &&
    a.livy_url.trim().length > 0 &&
    typeof a.livy_platform_token === 'string' &&
    a.livy_platform_token.trim().length > 0
  )
}

export function hasHistoryServer(access: unknown): boolean {
  if (!access || typeof access !== 'object') return false
  const a = access as Record<string, unknown>
  return (
    typeof a.history_url === 'string' &&
    a.history_url.trim().length > 0 &&
    typeof a.history_platform_token === 'string' &&
    a.history_platform_token.trim().length > 0
  )
}

export function hasWorkerUi(access: unknown): boolean {
  if (!access || typeof access !== 'object') return false
  const a = access as Record<string, unknown>
  return (
    typeof a.worker_url === 'string' &&
    a.worker_url.trim().length > 0 &&
    typeof a.worker_platform_token === 'string' &&
    a.worker_platform_token.trim().length > 0
  )
}

export function hasMasterUi(access: unknown): boolean {
  if (!access || typeof access !== 'object') return false
  const a = access as Record<string, unknown>
  return (
    typeof a.master_url === 'string' &&
    a.master_url.trim().length > 0 &&
    typeof a.master_platform_token === 'string' &&
    a.master_platform_token.trim().length > 0
  )
}

export async function checkDatabaseHasSparkUi(
  env: Env,
  row: { kind?: string | null; connection_secret?: string | null }
): Promise<boolean> {
  if (row.kind !== 'spark' || !row.connection_secret) return false
  try {
    const raw = await openSecret(env, row.connection_secret)
    const payload = JSON.parse(raw)
    return hasSparkUi(payload)
  } catch {
    return false
  }
}

export async function checkHasLivy(
  env: Env,
  row: { kind?: string | null; connection_secret?: string | null }
): Promise<boolean> {
  if (row.kind !== 'spark' || !row.connection_secret) return false
  try {
    const raw = await openSecret(env, row.connection_secret)
    const payload = JSON.parse(raw)
    return hasLivyConfig(payload)
  } catch {
    return false
  }
}

export async function checkDatabaseHasHistoryServer(
  env: Env,
  row: { kind?: string | null; connection_secret?: string | null }
): Promise<boolean> {
  if (row.kind !== 'spark' || !row.connection_secret) return false
  try {
    const raw = await openSecret(env, row.connection_secret)
    const payload = JSON.parse(raw)
    return hasHistoryServer(payload)
  } catch {
    return false
  }
}

export async function checkDatabaseHasWorkerUi(
  env: Env,
  row: { kind?: string | null; connection_secret?: string | null }
): Promise<boolean> {
  if (row.kind !== 'spark' || !row.connection_secret) return false
  try {
    const raw = await openSecret(env, row.connection_secret)
    const payload = JSON.parse(raw)
    return hasWorkerUi(payload)
  } catch {
    return false
  }
}

export async function checkDatabaseHasMasterUi(
  env: Env,
  row: { kind?: string | null; connection_secret?: string | null }
): Promise<boolean> {
  if (row.kind !== 'spark' || !row.connection_secret) return false
  try {
    const raw = await openSecret(env, row.connection_secret)
    const payload = JSON.parse(raw)
    return hasMasterUi(payload)
  } catch {
    return false
  }
}
