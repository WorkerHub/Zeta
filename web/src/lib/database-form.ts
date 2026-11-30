// The registration form's rules, kept out of the component so they can be tested without a DOM:
// what needs a live test before saving, and what an edit actually sends.
//
// A pasted-value target (PostgreSQL, MySQL/TiDB Cloud Starter, SparkSQL) is proven by a live test
// when it is registered. Editing one re-tests only while its pasted values are being replaced —
// the stored values never come back, so the edit form's fields start blank and blank means "keep
// what is stored". Name, description and provider alone never trigger a test.

import { canSaveConnection, connectionSignature, isConnectionKind } from './connection-string'
import type { ConnectionKind } from './connection-string'
import type { DbKind } from '../types'

export type FormMode = 'add' | 'edit'

export interface ConnectionValues {
  /** Connection string for the SQL engines, the Query Service publish link for Spark. */
  url: string
  /** Spark only: the Query Service app token (X-Auth-Token). */
  appToken: string
  /** Spark only: optional Spark UI publish link (the full `?_token=` link). */
  sparkUiUrl?: string
  /** Spark only: optional Spark Jobs publish link (the full `?_token=` link). */
  sparkJobsUrl?: string
  /** Spark only: optional History Server publish link (the full `?_token=` link). */
  historyServerUrl?: string
  /** Spark only: optional Worker UI publish link (the full `?_token=` link; the worker splits it). */
  workerUrl?: string
  /** Spark only: optional Master publish link (the full `?_token=` link). */
  masterUrl?: string
}

/**
 * What the edit form's Provider box starts with: the admin's own text, never the effective value.
 * The API sends both — `provider_custom` is what was typed, `provider` is that or the derived
 * "Neon"/"TiDB"/"D1". Prefilling from the latter would make every target look customised, and
 * saving it would then freeze the derived name into the registration.
 */
export function providerPrefill(database?: { provider_custom?: string | null }): string {
  return database?.provider_custom ?? ''
}

/** Whether the admin typed any pasted value at all — the only thing that needs a test again. */
export function connectionTouched(values: ConnectionValues): boolean {
  return [values.url, values.appToken].some((value) => value.trim() !== '')
}

/** Whether the admin typed the Spark UI publish link. */
export function sparkUiTouched(values: ConnectionValues): boolean {
  return (values.sparkUiUrl?.trim() ?? '') !== ''
}

/** Whether the admin typed the Spark Jobs publish link. */
export function sparkJobsTouched(values: ConnectionValues): boolean {
  return (values.sparkJobsUrl?.trim() ?? '') !== ''
}

/** Whether the admin typed the History Server publish link. */
export function sparkHistoryTouched(values: ConnectionValues): boolean {
  return (values.historyServerUrl?.trim() ?? '') !== ''
}

/** Whether the admin typed the Worker UI publish link. */
export function workerUrlTouched(values: ConnectionValues): boolean {
  return (values.workerUrl?.trim() ?? '') !== ''
}

/** Whether the admin typed the Master publish link. */
export function masterUrlTouched(values: ConnectionValues): boolean {
  return (values.masterUrl?.trim() ?? '') !== ''
}

// Query parameters that carry an address token, matching the worker's own split rules.
const TOKEN_PARAMETERS = new Set(['_token', 'token', 'access_token'])

/**
 * Whether a filled publish link is missing its address token (`?_token=`). A clean link without
 * the token is refused; the worker splits the token out and stores the clean address.
 */
export function publishLinkMissingToken(value?: string): boolean {
  const trimmed = (value ?? '').trim()
  if (trimmed === '') return false
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return false // Not a URL at all; the live test or the worker reports that, not this gate.
  }
  for (const [key, token] of parsed.searchParams.entries()) {
    if (!TOKEN_PARAMETERS.has(key.toLowerCase())) continue
    // A token whose value is blank is still missing: the worker refuses it the same way.
    return token.trim() === ''
  }
  return true
}

/** Whether the form may save, for the engine it currently holds. */
export function canSaveForm(args: {
  mode: FormMode
  kind: DbKind
  name: string
  cfDatabaseId: string
  values: ConnectionValues
  testedSignature: string | null
}): boolean {
  const { mode, kind, name, cfDatabaseId, values, testedSignature } = args
  // A PATCH only carries a name when it has one; an edit without a name has nothing to save
  if (mode === 'edit' && name.trim() === '') return false

  if (kind === 'spark') {
    if (publishLinkMissingToken(values.url)) return false
    if (publishLinkMissingToken(values.sparkUiUrl)) return false
    if (publishLinkMissingToken(values.sparkJobsUrl)) return false
    if (publishLinkMissingToken(values.historyServerUrl)) return false
    if (publishLinkMissingToken(values.masterUrl)) return false
  }

  if (!isConnectionKind(kind)) {
    // A D1 target is registered by picking an account database; editing keeps its link
    return mode === 'edit' || cfDatabaseId !== ''
  }

  const signature = connectionSignature({
    kind,
    url: values.url,
    appToken: values.appToken,
  })
  if (mode === 'add') return canSaveConnection(signature, testedSignature)
  return !connectionTouched(values) || canSaveConnection(signature, testedSignature)
}

export interface ConnectionPatch {
  connection_url?: string
  app_token?: string
  ui_url?: string
  livy_url?: string
  history_url?: string
  worker_ui_url?: string
  master_ui_url?: string
}

/**
 * The connection part of an edit's PATCH body, or null when every field was left blank (the stored
 * registration stays as it is). Spark's main connection (the Query Service publish link plus the
 * app token) travels as one group, and each optional port (Spark UI, Spark Jobs, History Server,
 * Worker UI, Master) travels as its own single publish link; a partial fill yields null — the
 * form's gate already refuses to save that.
 */
export function connectionPatch(kind: ConnectionKind, values: ConnectionValues): ConnectionPatch | null {
  const touched = connectionTouched(values)
  const uiTouched = kind === 'spark' && sparkUiTouched(values)
  const jobsTouched = kind === 'spark' && sparkJobsTouched(values)
  const historyTouched = kind === 'spark' && sparkHistoryTouched(values)
  const workerTouched = kind === 'spark' && workerUrlTouched(values)
  const masterTouched = kind === 'spark' && masterUrlTouched(values)

  if (!touched && !uiTouched && !jobsTouched && !historyTouched && !workerTouched && !masterTouched) return null
  if (touched && connectionSignature({ kind, url: values.url, appToken: values.appToken }) === null) return null
  if (kind === 'spark') {
    if (publishLinkMissingToken(values.url)) return null
    if (uiTouched && publishLinkMissingToken(values.sparkUiUrl)) return null
    if (jobsTouched && publishLinkMissingToken(values.sparkJobsUrl)) return null
    if (historyTouched && publishLinkMissingToken(values.historyServerUrl)) return null
    if (masterTouched && publishLinkMissingToken(values.masterUrl)) return null
  }

  const result: ConnectionPatch = {}

  if (touched) {
    result.connection_url = values.url.trim()
    if (kind === 'spark') {
      result.app_token = values.appToken.trim()
    }
  }

  if (uiTouched && values.sparkUiUrl) {
    result.ui_url = values.sparkUiUrl.trim()
  }

  if (jobsTouched && values.sparkJobsUrl) {
    result.livy_url = values.sparkJobsUrl.trim()
  }

  if (historyTouched && values.historyServerUrl) {
    result.history_url = values.historyServerUrl.trim()
  }

  if (workerTouched && values.workerUrl) {
    result.worker_ui_url = values.workerUrl.trim()
  }

  if (masterTouched && values.masterUrl) {
    result.master_ui_url = values.masterUrl.trim()
  }

  return result
}
