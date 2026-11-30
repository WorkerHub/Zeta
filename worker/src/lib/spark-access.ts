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
// address may still hold one — it would then be stored, logged and echoed back. The tokens are
// entered as their own fields instead.
const URL_TOKEN_PARAMETERS = new Set(['_token', 'token', 'access_token'])

function readToken(value: unknown, label: string): { ok: true; token: string } | { ok: false; error: string } {
  if (typeof value !== 'string' || !value.trim()) return { ok: false, error: `The ${label} is required.` }
  const token = value.trim()
  if (token.length > MAX_TOKEN_LENGTH) return { ok: false, error: `The ${label} is too long.` }
  if (hasUnsendableCharacter(token)) return { ok: false, error: `The ${label} must not contain spaces or line breaks.` }
  return { ok: true, token }
}

// A Worker UI publish link is the single field an admin pastes: the full published address that
// carries the platform token as `?_token=`. The normaliser splits the token out and stores the
// clean address, so the token only ever travels as a `Authorization: Bearer` header.
function splitWorkerPublishLink(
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

// The stored, normalised shape (`worker_url` + `worker_platform_token`) must round-trip through
// this same normaliser, so an old or hand-edited row can never smuggle a different URL shape in.
function validateWorkerPublishUrl(
  raw: string,
  label: string
): { ok: true; url: string } | { ok: false; error: string } {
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

// Validates one payload — a pasted registration or a stored, unsealed one — and rewrites it into the
// exact form that is sealed and handed to the executor. Errors are deliberately generic: the input
// carries both tokens.
export function normalizeSparkAccess(input: unknown): SparkAccessResult {
  const payload = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>

  const platform = readToken(payload.platform_token, 'platform access token')
  if (!platform.ok) return platform
  const app = readToken(payload.app_token, 'application token')
  if (!app.ok) return app

  const raw = typeof payload.url === 'string' ? payload.url.trim() : ''
  if (!raw) return { ok: false, error: 'The publish URL is required.' }
  if (raw.length > MAX_URL_LENGTH) return { ok: false, error: 'The publish URL is too long.' }

  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return { ok: false, error: 'That is not a valid publish URL.' }
  }
  // The publish port is an HTTPS endpoint; anything else is not the address the service hands out.
  if (parsed.protocol !== 'https:') return { ok: false, error: 'The publish URL must start with https://.' }
  if (!parsed.hostname) return { ok: false, error: 'The publish URL is missing a host.' }
  if (parsed.username || parsed.password) {
    return {
      ok: false,
      error: 'The publish URL must not carry a username or password; the two tokens are entered as their own fields.',
    }
  }
  for (const key of parsed.searchParams.keys()) {
    if (!URL_TOKEN_PARAMETERS.has(key.toLowerCase())) continue
    return {
      ok: false,
      error:
        'The publish URL carries an address token; paste it without the ?_token= part and enter the tokens as their own fields.',
    }
  }

  // The executor appends `/health` and `/query` to this base, so the query string and fragment (which
  // a published address does not use) are dropped, and the trailing slash is removed here once
  // instead of at every call site.
  const url = `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`

  const rawUi = typeof payload.ui_url === 'string' ? payload.ui_url.trim() : ''
  const rawUiToken = typeof payload.ui_platform_token === 'string' ? payload.ui_platform_token.trim() : ''
  const hasUiUrl =
    rawUi.length > 0 || (payload.ui_url !== undefined && payload.ui_url !== null && payload.ui_url !== '')
  const hasUiToken =
    rawUiToken.length > 0 ||
    (payload.ui_platform_token !== undefined && payload.ui_platform_token !== null && payload.ui_platform_token !== '')

  if (hasUiUrl !== hasUiToken) {
    return {
      ok: false,
      error: 'The Spark UI publish URL and platform token must both be provided or both omitted.',
    }
  }

  let ui_url: string | undefined
  let ui_platform_token: string | undefined

  if (hasUiUrl && hasUiToken) {
    const uiPlatform = readToken(payload.ui_platform_token, 'Spark UI platform token')
    if (!uiPlatform.ok) return uiPlatform

    if (rawUi.length > MAX_URL_LENGTH) return { ok: false, error: 'The Spark UI publish URL is too long.' }

    let parsedUi: URL
    try {
      parsedUi = new URL(rawUi)
    } catch {
      return { ok: false, error: 'That is not a valid Spark UI publish URL.' }
    }
    if (parsedUi.protocol !== 'https:') {
      return { ok: false, error: 'The Spark UI publish URL must start with https://.' }
    }
    if (!parsedUi.hostname) return { ok: false, error: 'The Spark UI publish URL is missing a host.' }
    if (parsedUi.username || parsedUi.password) {
      return {
        ok: false,
        error:
          'The Spark UI publish URL must not carry a username or password; the two tokens are entered as their own fields.',
      }
    }
    for (const key of parsedUi.searchParams.keys()) {
      if (!URL_TOKEN_PARAMETERS.has(key.toLowerCase())) continue
      return {
        ok: false,
        error:
          'The Spark UI publish URL carries an address token; paste it without the ?_token= part and enter the tokens as their own fields.',
      }
    }
    ui_url = `${parsedUi.origin}${parsedUi.pathname.replace(/\/+$/, '')}`
    ui_platform_token = uiPlatform.token
  }

  // Livy publish configuration (optional, but livy_url and livy_platform_token must be paired)
  const rawLivyUrl = typeof payload.livy_url === 'string' ? payload.livy_url.trim() : ''
  const hasLivyUrl = rawLivyUrl.length > 0
  const rawLivyToken = typeof payload.livy_platform_token === 'string' ? payload.livy_platform_token.trim() : ''
  const hasLivyToken = rawLivyToken.length > 0

  if (hasLivyUrl !== hasLivyToken) {
    return {
      ok: false,
      error: 'livy_url and livy_platform_token must be provided together, or both omitted.',
    }
  }

  let livy_url: string | undefined
  let livy_platform_token: string | undefined

  if (hasLivyUrl && hasLivyToken) {
    const livyToken = readToken(payload.livy_platform_token, 'Livy platform token')
    if (!livyToken.ok) return livyToken

    if (rawLivyUrl.length > MAX_URL_LENGTH) return { ok: false, error: 'The Livy publish URL is too long.' }

    let parsedLivy: URL
    try {
      parsedLivy = new URL(rawLivyUrl)
    } catch {
      return { ok: false, error: 'That is not a valid Livy publish URL.' }
    }
    if (parsedLivy.protocol !== 'https:') return { ok: false, error: 'The Livy publish URL must start with https://.' }
    if (!parsedLivy.hostname) return { ok: false, error: 'The Livy publish URL is missing a host.' }
    if (parsedLivy.username || parsedLivy.password) {
      return {
        ok: false,
        error: 'The Livy publish URL must not carry a username or password.',
      }
    }
    for (const key of parsedLivy.searchParams.keys()) {
      if (!URL_TOKEN_PARAMETERS.has(key.toLowerCase())) continue
      return {
        ok: false,
        error:
          'The Livy publish URL carries an address token; paste it without the ?_token= part and enter the token as its own field.',
      }
    }
    livy_url = `${parsedLivy.origin}${parsedLivy.pathname.replace(/\/+$/, '')}`
    livy_platform_token = livyToken.token
  }

  // History Server publish configuration (optional, paired exactly like the Spark UI and Livy
  // fields: the platform token is a separate port credential, never derived from the others, and it
  // only ever travels server-side).
  const rawHistoryUrl = typeof payload.history_url === 'string' ? payload.history_url.trim() : ''
  const rawHistoryToken =
    typeof payload.history_platform_token === 'string' ? payload.history_platform_token.trim() : ''
  const hasHistoryUrl = rawHistoryUrl.length > 0
  const hasHistoryToken = rawHistoryToken.length > 0

  if (hasHistoryUrl !== hasHistoryToken) {
    return {
      ok: false,
      error: 'history_url and history_platform_token must be provided together, or both omitted.',
    }
  }

  let history_url: string | undefined
  let history_platform_token: string | undefined

  if (hasHistoryUrl && hasHistoryToken) {
    const historyToken = readToken(payload.history_platform_token, 'History Server platform token')
    if (!historyToken.ok) return historyToken

    if (rawHistoryUrl.length > MAX_URL_LENGTH) {
      return { ok: false, error: 'The History Server publish URL is too long.' }
    }

    let parsedHistory: URL
    try {
      parsedHistory = new URL(rawHistoryUrl)
    } catch {
      return { ok: false, error: 'That is not a valid History Server publish URL.' }
    }
    if (parsedHistory.protocol !== 'https:') {
      return { ok: false, error: 'The History Server publish URL must start with https://.' }
    }
    if (!parsedHistory.hostname) {
      return { ok: false, error: 'The History Server publish URL is missing a host.' }
    }
    if (parsedHistory.username || parsedHistory.password) {
      return {
        ok: false,
        error: 'The History Server publish URL must not carry a username or password.',
      }
    }
    for (const key of parsedHistory.searchParams.keys()) {
      if (!URL_TOKEN_PARAMETERS.has(key.toLowerCase())) continue
      return {
        ok: false,
        error:
          'The History Server publish URL carries an address token; paste it without the ?_token= part and enter the token as its own field.',
      }
    }
    history_url = `${parsedHistory.origin}${parsedHistory.pathname.replace(/\/+$/, '')}`
    history_platform_token = historyToken.token
  }

  // Worker UI publish configuration. Unlike the other Spark ports it is registered from a single
  // pasted publish link (`worker_ui_url`) whose token rides in `?_token=`; the stored, normalised
  // shape (`worker_url` + `worker_platform_token`) is also accepted so the sealed payload
  // round-trips here.
  const rawWorkerPublish = typeof payload.worker_ui_url === 'string' ? payload.worker_ui_url.trim() : ''
  const rawWorkerUrl = typeof payload.worker_url === 'string' ? payload.worker_url.trim() : ''
  const rawWorkerToken = typeof payload.worker_platform_token === 'string' ? payload.worker_platform_token.trim() : ''
  const hasWorkerPublish = rawWorkerPublish.length > 0
  const hasWorkerUrl = rawWorkerUrl.length > 0
  const hasWorkerToken = rawWorkerToken.length > 0

  if (hasWorkerPublish && (hasWorkerUrl || hasWorkerToken)) {
    return {
      ok: false,
      error: 'Provide the Worker UI either as a publish link or as separate url and token fields, not both.',
    }
  }

  let worker_url: string | undefined
  let worker_platform_token: string | undefined

  if (hasWorkerPublish) {
    const link = splitWorkerPublishLink(rawWorkerPublish, 'Worker UI')
    if (!link.ok) return link
    worker_url = link.url
    worker_platform_token = link.token
  } else if (hasWorkerUrl !== hasWorkerToken) {
    return {
      ok: false,
      error: 'worker_url and worker_platform_token must be provided together, or both omitted.',
    }
  } else if (hasWorkerUrl && hasWorkerToken) {
    const workerToken = readToken(payload.worker_platform_token, 'Worker UI platform token')
    if (!workerToken.ok) return workerToken
    const workerUrl = validateWorkerPublishUrl(rawWorkerUrl, 'Worker UI')
    if (!workerUrl.ok) return workerUrl
    worker_url = workerUrl.url
    worker_platform_token = workerToken.token
  }

  return {
    ok: true,
    access: {
      url,
      platform_token: platform.token,
      app_token: app.token,
      ...(ui_url && ui_platform_token ? { ui_url, ui_platform_token } : {}),
      ...(livy_url && livy_platform_token ? { livy_url, livy_platform_token } : {}),
      ...(history_url && history_platform_token ? { history_url, history_platform_token } : {}),
      ...(worker_url && worker_platform_token ? { worker_url, worker_platform_token } : {}),
    },
    host: parsed.hostname,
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
