import { clearClientSessionState, clearSession, getAccessToken, setAccessToken } from './auth'
import type { ThemeColor } from './theme-color'
import type {
  AdminDatabase,
  CfD1Database,
  Database,
  DatabaseGrant,
  DbKind,
  JarRef,
  JarUploadCreateResponse,
  JarUploadRecord,
  JarUploadSummary,
  LivyBatch,
  LivyBatchLog,
  Notebook,
  NotebookRun,
  NotebookRunSummary,
  ProfileEntry,
  RunSettings,
  SparkInstanceConfigResponse,
  SparkProfile,
  StatementResult,
  User,
} from '../types'

// ── Base fetch wrapper ─────────────────────────────────────────────────────────

interface ApiOptions {
  // A 401 from this endpoint means bad credentials, not an expired session:
  // surface the error instead of refreshing and redirecting to /login.
  noSessionRetry?: boolean
}

// Sends an authenticated request, refreshing the session once on 401 and throwing ApiError on any
// other failure. Returns the final Response so callers can read JSON or a stream.
async function authorizedFetch(path: string, init: RequestInit = {}, opts: ApiOptions = {}): Promise<Response> {
  const token = getAccessToken()
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...((init.headers as Record<string, string>) ?? {}),
  }
  if (token) headers.Authorization = `Bearer ${token}`

  const res = await fetch(`/api${path}`, { ...init, headers, credentials: 'include' })

  if (res.status === 401 && !opts.noSessionRetry) {
    // Try to refresh silently
    const refreshed = await tryRefresh()
    if (refreshed) {
      // Retry once with new token
      const newToken = getAccessToken()
      if (newToken) headers.Authorization = `Bearer ${newToken}`
      const retry = await fetch(`/api${path}`, { ...init, headers, credentials: 'include' })
      if (!retry.ok) {
        const err = await retry.json().catch(() => ({}) as { error?: string })
        throw new ApiError((err as { error?: string }).error ?? retry.statusText, retry.status, err)
      }
      return retry
    }
    clearSession()
    clearClientSessionState()
    window.location.href = '/login'
    throw new ApiError('Session expired', 401)
  }

  if (!res.ok) {
    const err = await res.json().catch(() => ({}) as { error?: string })
    throw new ApiError((err as { error?: string }).error ?? res.statusText, res.status, err)
  }

  return res
}

async function apiFetch<T>(path: string, init: RequestInit = {}, opts: ApiOptions = {}): Promise<T> {
  const res = await authorizedFetch(path, init, opts)
  if (res.status === 204) {
    return undefined as unknown as T
  }

  return res.json() as Promise<T>
}

export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    // The parsed error response, for endpoints that send more than `error` (e.g. a saved run's id)
    public readonly body: Record<string, unknown> = {}
  ) {
    super(message)
  }
}

// A failed POST /api/setup carries a `Retry-After` header when rate limited (429); surface it so
// the setup page can tell the user how long to wait.
export class SetupApiError extends ApiError {
  constructor(
    message: string,
    status: number,
    public readonly retryAfter: string | null
  ) {
    super(message, status)
  }
}

let refreshPromise: Promise<boolean> | null = null

// Single-flight refresh shared by `authorizedFetch` and `AuthProvider` (and coordinated across tabs
// via Web Locks when available) so concurrent mount / 401 retries never race refresh-token rotation.
export async function tryRefresh(): Promise<boolean> {
  if (refreshPromise) return refreshPromise
  const run = async (): Promise<boolean> => {
    if (typeof navigator !== 'undefined' && navigator.locks?.request) {
      return navigator.locks.request('zeta-auth-refresh', () => doRefresh())
    }
    return doRefresh()
  }
  refreshPromise = run()
  try {
    return await refreshPromise
  } finally {
    refreshPromise = null
  }
}

async function doRefresh(): Promise<boolean> {
  try {
    const res = await fetch('/api/auth/refresh', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
    })
    if (!res.ok) return false
    const data = (await res.json()) as { accessToken?: string }
    if (typeof data.accessToken === 'string' && data.accessToken) {
      setAccessToken(data.accessToken)
      return true
    }
    return false
  } catch {
    return false
  }
}

// ── Auth endpoints ─────────────────────────────────────────────────────────────

export const authApi = {
  registerStatus: () => apiFetch<{ enabled: boolean }>('/auth/register-status', {}, { noSessionRetry: true }),

  register: (body: { email: string; password: string; name: string }) =>
    apiFetch<{ message: string }>(
      '/auth/register',
      { method: 'POST', body: JSON.stringify(body) },
      { noSessionRetry: true }
    ),

  login: async (body: { email: string; password: string }) => {
    // Use raw fetch to avoid apiFetch's 401→"Session expired" intercept:
    // login's 401 means wrong credentials, not an expired session.
    const res = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      credentials: 'include',
    })
    if (!res.ok) {
      const err = await res.json().catch(() => ({}) as { error?: string })
      throw new ApiError((err as { error?: string }).error ?? res.statusText, res.status)
    }
    return res.json() as Promise<{ accessToken?: string; user?: User; requires2fa?: boolean; pendingToken?: string }>
  },

  verify2faTotp: (body: { pendingToken: string; code: string }) =>
    apiFetch<{ accessToken: string; user: User }>(
      '/auth/2fa/totp',
      { method: 'POST', body: JSON.stringify(body) },
      { noSessionRetry: true }
    ),

  sendEmailOtp: (body: { pendingToken: string }) =>
    apiFetch<{ message: string }>(
      '/auth/2fa/email-otp/send',
      { method: 'POST', body: JSON.stringify(body) },
      { noSessionRetry: true }
    ),

  verifyEmailOtp: (body: { pendingToken: string; code: string }) =>
    apiFetch<{ accessToken: string; user: User }>(
      '/auth/2fa/email-otp/verify',
      { method: 'POST', body: JSON.stringify(body) },
      { noSessionRetry: true }
    ),

  passkeyLoginOptions: () =>
    apiFetch<Record<string, unknown>>(
      '/auth/passkey/login/options',
      { method: 'POST', body: '{}' },
      { noSessionRetry: true }
    ),

  passkeyLoginVerify: (body: unknown) =>
    apiFetch<{ accessToken: string; user: User }>(
      '/auth/passkey/login/verify',
      { method: 'POST', body: JSON.stringify(body) },
      { noSessionRetry: true }
    ),

  passkey2faOptions: (body: { pendingToken: string }) =>
    apiFetch<Record<string, unknown>>(
      '/auth/2fa/passkey/options',
      { method: 'POST', body: JSON.stringify(body) },
      { noSessionRetry: true }
    ),

  verify2faPasskey: (body: { pendingToken: string; credential: unknown }) =>
    apiFetch<{ accessToken: string; user: User }>(
      '/auth/2fa/passkey/verify',
      { method: 'POST', body: JSON.stringify(body) },
      { noSessionRetry: true }
    ),

  refresh: () => apiFetch<{ accessToken: string }>('/auth/refresh', { method: 'POST' }),

  logout: () => fetch('/api/auth/logout', { method: 'POST', credentials: 'include' }),

  forgotPassword: (body: { email: string }) =>
    apiFetch<{ message: string }>(
      '/auth/forgot-password',
      { method: 'POST', body: JSON.stringify(body) },
      { noSessionRetry: true }
    ),

  resetPassword: (body: { token: string; password: string }) =>
    apiFetch<{ message: string }>(
      '/auth/reset-password',
      { method: 'POST', body: JSON.stringify(body) },
      { noSessionRetry: true }
    ),

  verifyEmail: (token: string) =>
    apiFetch<{ message: string }>(
      `/auth/verify-email?token=${encodeURIComponent(token)}`,
      {},
      { noSessionRetry: true }
    ),

  resendVerification: (body: { email: string }) =>
    apiFetch<{ message: string }>(
      '/auth/resend-verification',
      { method: 'POST', body: JSON.stringify(body) },
      { noSessionRetry: true }
    ),
}

// ── Profile endpoints ─────────────────────────────────────────────────────────

export const profileApi = {
  me: () => apiFetch<User>('/profile/me'),
  update: (body: { name: string }) =>
    apiFetch<{ message: string }>('/profile/me', { method: 'PATCH', body: JSON.stringify(body) }),
  themeColor: (signal?: AbortSignal) => apiFetch<{ theme_color: string | null }>('/profile/theme-color', { signal }),
  updateThemeColor: (color: ThemeColor) =>
    apiFetch<{ theme_color: string }>('/profile/theme-color', {
      method: 'PUT',
      body: JSON.stringify({ theme_color: color }),
    }),
  changePassword: (body: { currentPassword: string; newPassword: string }) =>
    apiFetch<{ message: string }>('/profile/change-password', { method: 'POST', body: JSON.stringify(body) }),

  setupTotp: (currentPassword: string) =>
    apiFetch<{ secret: string; uri: string }>('/profile/totp/setup', {
      method: 'POST',
      body: JSON.stringify({ currentPassword }),
    }),
  confirmTotp: (body: { code: string; name?: string }) =>
    apiFetch<{ message: string }>('/profile/totp/confirm', { method: 'POST', body: JSON.stringify(body) }),
  deleteTotp: (id: string, currentPassword: string) =>
    apiFetch<{ message: string }>(`/profile/totp/${id}`, {
      method: 'DELETE',
      body: JSON.stringify({ currentPassword }),
    }),

  runSettings: () => apiFetch<RunSettings>('/profile/run-settings'),
  updateRunSettings: (body: { run_limit: number | null }) =>
    apiFetch<RunSettings>('/profile/run-settings', { method: 'PUT', body: JSON.stringify(body) }),

  passkeyRegisterOptions: (currentPassword: string) =>
    apiFetch<Record<string, unknown>>('/profile/passkey/register/options', {
      method: 'POST',
      body: JSON.stringify({ currentPassword }),
    }),
  passkeyRegisterVerify: (body: unknown) =>
    apiFetch<{ message: string }>('/profile/passkey/register/verify', { method: 'POST', body: JSON.stringify(body) }),
  deletePasskey: (id: string, currentPassword: string) =>
    apiFetch<{ message: string }>(`/profile/passkey/${id}`, {
      method: 'DELETE',
      body: JSON.stringify({ currentPassword }),
    }),
}

// ── Databases endpoints ───────────────────────────────────────────────────────

export const databasesApi = {
  list: () => apiFetch<Database[]>('/databases'),
}

// ── Personal Spark config profiles (SPEC §5.1/§5.2) ─────────────────────────

// Mounted under /api/databases/:id/spark-profiles. Only the owner sees or changes them; anyone with
// ≥ read access to a Spark target may manage their own profiles. `entries` is an ordered
// `{ key, value }[]` array, so blank lines and their order survive an edit round-trip.
export const sparkProfilesApi = {
  list: (databaseId: string) => apiFetch<{ results: SparkProfile[] }>(`/databases/${databaseId}/spark-profiles`),
  create: (databaseId: string, body: { name: string; entries: ProfileEntry[] }) =>
    apiFetch<SparkProfile>(`/databases/${databaseId}/spark-profiles`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  update: (databaseId: string, profileId: string, body: { name?: string; entries?: ProfileEntry[] }) =>
    apiFetch<{ message: string }>(`/databases/${databaseId}/spark-profiles/${profileId}`, {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  remove: (databaseId: string, profileId: string) =>
    apiFetch<{ message: string }>(`/databases/${databaseId}/spark-profiles/${profileId}`, {
      method: 'DELETE',
    }),
}

// ── Spark instance configuration (SPEC §6.1) ─────────────────────────────────

// Mounted under /api/databases/:id/spark-instance-config. Reading, saving and applying all require
// a global admin or an exact `manage` grant on the target (the worker answers 403 otherwise). The
// expected config is stored by PUT; apply hands that stored config to the service, which answers
// whether it started a drain/restart or took the config while staying `running` — either way the
// caller polls GET until the status reaches a terminal state.
export const sparkInstanceConfigApi = {
  get: (databaseId: string) => apiFetch<SparkInstanceConfigResponse>(`/databases/${databaseId}/spark-instance-config`),
  save: (databaseId: string, body: { entries: Record<string, string>; jars: JarRef[] }) =>
    apiFetch<{ entries: Record<string, string>; jars: JarRef[] }>(`/databases/${databaseId}/spark-instance-config`, {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  // Applies the stored expected config. The reply's `state` is a momentary snapshot of the service
  // right after it accepted the request (it may still say `running` while its worker has not begun
  // draining yet), so it decides nothing: the caller polls GET until the status settles (§9.3).
  apply: (databaseId: string) =>
    apiFetch<{ state: 'running' | 'draining' | 'restarting' }>(`/databases/${databaseId}/spark-instance-config/apply`, {
      method: 'POST',
    }),
}

// ── Spark UI session bootstrap endpoint ───────────────────────────────────────

export const sparkUiApi = {
  createSession: (db: string) =>
    apiFetch<void>('/spark-ui/session', {
      method: 'POST',
      body: JSON.stringify({ db }),
    }),
}

// ── Spark History Server session bootstrap endpoint ──────────────────────────

// Mirrors the Spark UI entry: it establishes the signed, HttpOnly session cookie scoped to
// /spark-history before the browser opens the application page behind the reverse proxy.
export const sparkHistoryApi = {
  createSession: (db: string) =>
    apiFetch<void>('/spark-history/session', {
      method: 'POST',
      body: JSON.stringify({ db }),
    }),
}

// ── Query endpoints ───────────────────────────────────────────────────────────

// One event of a streamed batch response (POST /api/query/batch, NDJSON).
export type BatchEvent =
  | { type: 'started'; statementCount: number; run_id?: string; seq?: number; executed_at?: number }
  | { type: 'statement_started'; index: number }
  | { type: 'statement_done'; index: number; result: StatementResult }
  | { type: 'done'; halted: boolean; cancelled: boolean }

// Reads an NDJSON response body into its events, one object per line.
async function* readNdjson(stream: ReadableStream<Uint8Array>): AsyncGenerator<BatchEvent> {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  const parseLine = (raw: string): BatchEvent => {
    try {
      return JSON.parse(raw) as BatchEvent
    } catch {
      throw new ApiError('Malformed response stream', 502)
    }
  }
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        if (line.trim()) yield parseLine(line)
      }
    }
    buffer += decoder.decode()
    if (buffer.trim()) yield parseLine(buffer)
  } finally {
    reader.releaseLock()
  }
}

// Passing notebookId saves the run under that notebook; the response then names it
// (run_id, its number seq, executed_at in milliseconds). A failed single statement carries them in
// ApiError.body. The optional signal lets the caller cancel: it is a client-side fetch option and
// does not change the request or response shape.
export const queryApi = {
  // Proves the target answers before the page lets a query run (the connect button). The worker runs
  // a fixed `select 1` and records nothing — no history row, no saved run — and a D1 target answers
  // without touching D1. Failures carry the worker's message and, for Spark, a `code` the UI
  // translates (see lib/error-copy.ts). A Spark probe may carry the caller's selected profile
  // (§5.3), so the connection check proves the session the caller's queries will actually use.
  probe: (databaseId: string, profileId?: string) =>
    apiFetch<{ ok: boolean; kind?: DbKind; latency_ms?: number }>('/query/probe', {
      method: 'POST',
      body: JSON.stringify({ databaseId, ...(profileId ? { profileId } : {}) }),
    }),
  execute: (
    body: {
      databaseId: string
      sql: string
      notebookId?: string
      sessionDatabase?: string
      executionId?: string
      // The caller's selected Spark profile (§5.3); absent = the default configuration (no `config`).
      profileId?: string
    },
    signal?: AbortSignal
  ) =>
    apiFetch<{
      results?: Record<string, unknown>[]
      meta?: { changes?: number }
      duration_ms?: number
      truncated?: boolean
      error?: string
      // The user cancelled this execution before/while it ran: `results` is empty and the saved
      // run's statement carries `cancelled` instead of an error. left out or false = it ran.
      cancelled?: boolean
      run_id?: string
      seq?: number
      executed_at?: number
    }>('/query', { method: 'POST', body: JSON.stringify(body), signal }),
  // A notebook's several statements in one request, streamed one statement at a time (NDJSON). A
  // statement that fails stops the batch; the `done` event then carries `halted` and every statement
  // after the failure never appears. The user's cancel stops it the same way, with `cancelled`.
  executeBatch: async (
    body: {
      databaseId: string
      statements: string[]
      notebookId?: string
      sessionDatabase?: string
      executionId?: string
      // The caller's selected Spark profile (§5.3); absent = the default configuration (no `config`).
      profileId?: string
    },
    signal?: AbortSignal
  ) => {
    const res = await authorizedFetch('/query/batch', { method: 'POST', body: JSON.stringify(body), signal })
    if (!res.body) throw new ApiError('Streaming response has no body', 500)
    return readNdjson(res.body)
  },
  // Cancels an execution addressable by the id its request carried (`executionId`). The request
  // that is running is not aborted: it returns on its own, with `cancelled: true` once the worker
  // stops it. `cancelled: false` means the execution had already finished. 404 = unknown id, or
  // another user's execution (an ApiError with status 404).
  cancel: (executionId: string) =>
    apiFetch<{ ok: boolean; cancelled: boolean }>('/query/cancel', {
      method: 'POST',
      body: JSON.stringify({ executionId }),
    }),
}

// ── Setup endpoints ───────────────────────────────────────────────────────────

// These are public (no auth) and need the raw response/status/headers, so they use fetch directly
// instead of apiFetch (whose 401 handling and JSON-only errors don't apply here).
export const setupApi = {
  // GET /api/setup/state → { enabled: boolean }. Throws on network/5xx so the page can fall back
  // to "treat as available" instead of a blank screen.
  state: async (): Promise<{ enabled: boolean }> => {
    const res = await fetch('/api/setup/state', { credentials: 'include' })
    if (!res.ok) throw new Error(`Setup state unavailable (${res.status})`)
    return (await res.json()) as { enabled: boolean }
  },

  // POST /api/setup — the secret travels only in the JSON body, never the URL.
  run: async (secret: string): Promise<{ ok: true; message: string; upgraded?: string[] }> => {
    const res = await fetch('/api/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret }),
      credentials: 'include',
    })
    const retryAfter = res.headers.get('Retry-After')
    const body = (await res.json().catch(() => ({}))) as {
      ok?: boolean
      message?: string
      upgraded?: string[]
      error?: string
    }
    if (!res.ok) throw new SetupApiError(body.error ?? res.statusText, res.status, retryAfter)
    return { ok: true, message: body.message ?? '', upgraded: body.upgraded }
  },
}

// ── Admin setup endpoint ──────────────────────────────────────────────────────

export interface AdminSetupResult {
  ok: true
  message: string
  upgraded?: string[]
  permissionsRepair?: Record<string, unknown>
}

// POST /api/admin/setup — the signed-in admin's session authorizes this (no setup secret).
// Reuses apiFetch so a 401 refreshes/redirects like every other admin call.
export const adminSetupApi = {
  run: () => apiFetch<AdminSetupResult>('/admin/setup', { method: 'POST' }),
}

// ── Admin endpoints ───────────────────────────────────────────────────────────

export const adminApi = {
  users: (params?: { search?: string; limit?: number; offset?: number }) => {
    const q = new URLSearchParams()
    if (params?.search) q.set('search', params.search)
    if (params?.limit) q.set('limit', String(params.limit))
    if (params?.offset) q.set('offset', String(params.offset))
    return apiFetch<{ results: User[]; total: number }>(`/admin/users?${q}`)
  },
  getUser: (id: string) => apiFetch<User>(`/admin/users/${id}`),
  createUser: (body: { name: string; email: string; password: string; role: string }) =>
    apiFetch<{ id: string }>('/admin/users', { method: 'POST', body: JSON.stringify(body) }),
  updateUser: (
    id: string,
    body: { role?: string; two_factor_required?: boolean; name?: string; email?: string; password?: string }
  ) => apiFetch<{ message: string }>(`/admin/users/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  deleteUser: (id: string) => apiFetch<{ message: string }>(`/admin/users/${id}`, { method: 'DELETE' }),

  databases: () => apiFetch<{ results: AdminDatabase[] }>('/admin/databases'),
  listD1Databases: () => apiFetch<{ results: CfD1Database[] }>('/admin/d1/databases'),
  // One live connection to a pasted target; stores nothing. The registration form gates its save
  // button on a passing result for the exact values it is about to submit. `kind` defaults to
  // postgres on the worker, which is what this endpoint served before MySQL existed. Spark sends
  // its Query Service publish link as `connection_url`.
  testConnection: (body: { connection_url: string; kind?: 'postgres' | 'mysql' | 'spark' }) =>
    apiFetch<{
      ok: boolean
      kind?: 'postgres' | 'mysql' | 'spark'
      server_version?: string
      latency_ms?: number
    }>('/admin/databases/test-connection', { method: 'POST', body: JSON.stringify(body) }),
  createDatabase: (body: {
    kind?: DbKind
    connection_url?: string
    ui_url?: string
    livy_url?: string
    history_url?: string
    worker_ui_url?: string
    master_ui_url?: string
    cf_database_id?: string
    name?: string
    description?: string
    provider?: string
  }) => apiFetch<{ id: string }>('/admin/databases', { method: 'POST', body: JSON.stringify(body) }),
  updateDatabase: (
    id: string,
    body: {
      name?: string
      description?: string
      is_active?: boolean
      cf_database_id?: string
      provider?: string
      connection_url?: string
      ui_url?: string
      livy_url?: string
      history_url?: string
      worker_ui_url?: string
      master_ui_url?: string
    }
  ) => apiFetch<{ message: string }>(`/admin/databases/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  deleteDatabase: (id: string) => apiFetch<{ message: string }>(`/admin/databases/${id}`, { method: 'DELETE' }),

  getPermissions: (dbId: string) => apiFetch<{ results: DatabaseGrant[] }>(`/admin/databases/${dbId}/permissions`),
  setPermission: (dbId: string, userId: string, permission: string) =>
    apiFetch<{ message: string }>(`/admin/databases/${dbId}/permissions/${userId}`, {
      method: 'PUT',
      body: JSON.stringify({ permission }),
    }),
  revokePermission: (dbId: string, userId: string) =>
    apiFetch<{ message: string }>(`/admin/databases/${dbId}/permissions/${userId}`, { method: 'DELETE' }),

  getSettings: () => apiFetch<Record<string, string>>('/admin/settings'),
  updateSettings: (body: Record<string, string>) =>
    apiFetch<{ message: string }>('/admin/settings', { method: 'PATCH', body: JSON.stringify(body) }),
  testEmail: (to: string) =>
    apiFetch<{ success: boolean }>('/admin/settings/test-email', { method: 'POST', body: JSON.stringify({ to }) }),
}

// ── Notebooks endpoints ───────────────────────────────────────────────────────

export const notebooksApi = {
  list: () => apiFetch<{ results: Notebook[] }>('/notebooks'),
  create: (body: { name?: string; database_id?: string }) =>
    apiFetch<Notebook>('/notebooks', { method: 'POST', body: JSON.stringify(body) }),
  update: (id: string, body: Partial<Pick<Notebook, 'name' | 'sql_content' | 'database_id' | 'position'>>) =>
    apiFetch<{ message: string }>(`/notebooks/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  delete: (id: string) => apiFetch<{ message: string }>(`/notebooks/${id}`, { method: 'DELETE' }),

  // Newest first; `before` continues below that run number
  runs: (id: string, params: { limit?: number; before?: number } = {}) => {
    const q = new URLSearchParams()
    if (params.limit) q.set('limit', String(params.limit))
    if (params.before) q.set('before', String(params.before))
    return apiFetch<{ results: NotebookRunSummary[]; has_more: boolean }>(`/notebooks/${id}/runs?${q}`)
  },
  run: (id: string, runId: string) => apiFetch<NotebookRun>(`/notebooks/${id}/runs/${runId}`),
  deleteRun: (id: string, runId: string) =>
    apiFetch<{ message: string }>(`/notebooks/${id}/runs/${runId}`, { method: 'DELETE' }),
  clearRuns: (id: string) => apiFetch<{ message: string }>(`/notebooks/${id}/runs`, { method: 'DELETE' }),
}

// ── Livy endpoints ────────────────────────────────────────────────────────────

export const livyApi = {
  submitBatch: (
    databaseId: string,
    body: {
      file: string
      className?: string
      args?: string[]
      jars?: string[]
      files?: string[]
      pyFiles?: string[]
      archives?: string[]
      driverMemory?: string
      executorMemory?: string
      conf?: Record<string, string>
    }
  ) =>
    apiFetch<LivyBatch>(`/databases/${encodeURIComponent(databaseId)}/livy/batches`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  listBatches: (databaseId: string) =>
    apiFetch<{ results: LivyBatch[] }>(`/databases/${encodeURIComponent(databaseId)}/livy/batches`),

  getBatchLog: (databaseId: string, batchId: number | string, params: { from?: number; size?: number } = {}) => {
    const q = new URLSearchParams()
    if (params.from !== undefined) q.set('from', String(params.from))
    if (params.size !== undefined) q.set('size', String(params.size))
    const queryStr = q.toString() ? `?${q.toString()}` : ''
    return apiFetch<LivyBatchLog>(
      `/databases/${encodeURIComponent(databaseId)}/livy/batches/${encodeURIComponent(String(batchId))}/log${queryStr}`
    )
  },

  terminateBatch: (databaseId: string, batchId: number | string) =>
    apiFetch<{ status: string }>(
      `/databases/${encodeURIComponent(databaseId)}/livy/batches/${encodeURIComponent(String(batchId))}`,
      { method: 'DELETE' }
    ),
}

// ── Spark 作业 jar 本地上传（#58/#66 冻结契约 /api/jars/*） ──────────────────────────
// 账号级（不绑定具体 Spark 数据库）。上传直传 R2 由调用方用 putToUploadUrl 完成，这里只
// 消费预检、登记与现签下载链接三个端点。
export const jarsApi = {
  listUploads: () => apiFetch<{ results: JarUploadSummary[] }>('/jars/uploads'),

  createUpload: (body: { filename: string; size: number; sha256: string }) =>
    apiFetch<JarUploadCreateResponse>('/jars/uploads', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  completeUpload: (body: { key: string; filename: string; size: number; sha256: string }) =>
    apiFetch<JarUploadRecord>('/jars/uploads/complete', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  signUpload: (id: string) =>
    apiFetch<{ download_url: string; expires_at: number }>(`/jars/uploads/${encodeURIComponent(id)}/sign`, {
      method: 'POST',
    }),
}
