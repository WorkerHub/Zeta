import type { D1Database, Fetcher, KVNamespace, R2Bucket } from '@cloudflare/workers-types'

export interface Env {
  // App storage
  DB: D1Database
  KV: KVNamespace
  ASSETS: Fetcher
  // R2 bucket for Spark jar uploads (see lib/r2-presign.ts). The binding serves server-side
  // HEAD/DELETE; the bucket name and the S3 SigV4 credentials are injected at deploy time and
  // used only to presign upload/download URLs — real IDs never appear in public code.
  SPARK_JARS: R2Bucket
  R2_JAR_BUCKET?: string
  R2_ACCESS_KEY_ID: string
  R2_SECRET_ACCESS_KEY: string
  // Secrets (set via CF dashboard)
  JWT_SECRET: string
  ENCRYPTION_KEY: string // 64-char hex string (32 bytes) for AES-GCM TOTP encryption and sealed DB connection strings
  SETUP_SECRET: string // random secret required by POST /api/setup
  // Vars (set via CF dashboard). Optional: when unset, the deployment's origin is derived from
  // the request (see lib/app-url.ts), so the var can be dropped from the Worker.
  APP_URL?: string
  TABLE_PREFIX?: string
  // Optional, default off: allow registering/querying the application's own D1 database as a
  // query target (shared-database deployments). Managed as a GitHub repo Variable and injected
  // into wrangler.toml's [vars] at deploy time by scripts/patch-wrangler.mjs (missing →
  // "false", i.e. off). Parsed only by appDbTargetAllowed().
  ALLOW_APP_DB_AS_TARGET?: string
  // Optional: the whitelist directory under which a bare `file` (a filename with no `://`
  // scheme and no leading `/`) submitted to Spark Livy is resolved before being forwarded.
  // Managed as a GitHub repo Variable and injected into wrangler.toml's [vars] at deploy time by
  // scripts/patch-wrangler.mjs (missing → "/data/jars"). Read only by livy.ts.
  LIVY_JARS_DIR?: string
  // Optional: comma-separated whitelist of directory or URI prefixes permitted in SparkSQL DDL
  // `LOCATION '<path>'` clauses (e.g. "/data/spark/external,s3a://bucket/ext"). Managed as a
  // GitHub repo Variable and injected into wrangler.toml's [vars] at deploy time by
  // scripts/patch-wrangler.mjs (missing → "/data/spark/external"; "false" disables LOCATION).
  SPARK_ALLOWED_LOCATION_PREFIXES?: string
  // Optional scheduled-task switch (tech-scheme §8 three-state). Unset/empty → the deploy
  // materialises CRON_SCHEDULE into the official Cron Trigger; 'false' → no scheduling; any other
  // truthy value → the waker service takes over and the scheduled() handler yields to it. Injected
  // as a GitHub Secret only when configured. Static periodic tasks use only this signing key.
  WAKER_SIGNING_KEY?: string
  // Cloudflare D1 HTTP API — query targets are reached over the REST API instead of bindings
  CF_ACCOUNT_ID: string // Cloudflare account ID (32-char hex) used to build the D1 API URL
  CLOUDFLARE_API_TOKEN: string // API token with "D1 → Edit" permission, used to list + query target D1s
  ZETA_APP_DB_ID: string // this app's own D1 database UUID; excluded from every query-target list
}

export interface Variables {
  userId: string
  userRole: 'admin' | 'member'
  // Set only during pending-2FA phase
  pendingUserId?: string
}

// ── DB Row Types ─────────────────────────────────────────────────────────────

export interface UserRow {
  id: string
  email: string
  password_hash: string | null
  name: string
  role: 'admin' | 'member'
  email_verified: number
  two_factor_required: number
  created_at: number
  updated_at: number
}

export interface TotpCredentialRow {
  id: string
  user_id: string
  encrypted_secret: string
  name: string
  created_at: number
}

export interface PasskeyCredentialRow {
  id: string
  user_id: string
  credential_id: string
  public_key: string
  sign_count: number
  name: string | null
  created_at: number
}

export interface DatabaseRow {
  id: string
  name: string
  description: string | null
  binding_name: string
  cf_database_id: string | null
  // Engine of the registered target (see lib/bindings.ts). Rows created before schema_v2 read back
  // without the column's value on an un-migrated database; callers treat that as 'sqlite'.
  kind: DatabaseKind
  // The registration's own provider label, or null to show the engine's (schema_v3; see
  // lib/provider.ts). Display-only — no execution or permission path reads it. Rows read from a
  // registry that predates the column come back without the value; callers treat that as null.
  provider: string | null
  // Sealed JSON payload for non-D1 targets (`enc:v1:…`, see lib/secrets.ts). Always null for D1
  // targets; never returned by an API response.
  connection_secret: string | null
  is_active: number
  created_at: number
  created_by: string | null
}

export type DatabaseKind = 'sqlite' | 'postgres' | 'mysql' | 'spark'

export interface PermissionRow {
  id: string
  user_id: string
  database_id: string
  permission: 'read' | 'write' | 'write_drop' | 'manage'
  granted_by: string | null
  granted_at: number
}

export interface SparkConfigProfileRow {
  id: string
  user_id: string
  database_id: string
  name: string
  entries: string
  created_at: number
  updated_at: number
}

export interface QueryHistoryRow {
  id: string
  user_id: string
  database_id: string
  sql: string
  duration_ms: number | null
  row_count: number | null
  error: string | null
  executed_at: number
}

export interface SettingRow {
  key: string
  value: string
  updated_at: number
}

export interface NotebookRow {
  id: string
  user_id: string
  name: string
  sql_content: string
  database_id: string | null
  position: number
  created_at: number
  updated_at: number
  last_run_seq: number // number of the notebook's latest run (see lib/runs.ts reserveRunSeq)
}

export interface NotebookRunRow {
  id: string
  seq: number // the run's number within its notebook; never changes, never reused
  notebook_id: string
  user_id: string
  database_id: string
  sql: string
  statement_count: number
  row_count: number
  error_count: number
  duration_ms: number
  storage_truncated: number
  // 1 when the batch stopped at a failing statement (schema_v4, see POST /api/query/batch)
  halted: number
  // 1 when a cancellation stopped the run (schema_v5, see POST /api/query/cancel)
  cancelled: number
  results_bytes: number
  executed_at: number // milliseconds
  results: string // JSON: the run's statement results
}

export interface LivyBatchRow {
  id: string
  database_id: string
  batch_id: number
  user_id: string
  file: string
  class_name: string | null
  created_at: number
  // Durable copy of the Livy batch state, kept fresh by the list/detail endpoints so the
  // single-flight partial unique index can admit or reject a submit (schema_v9).
  status: string
  // Spark application id parsed from the driver log (schema_v10). Null until the log yields the
  // fixed "Connected to Spark cluster with app ID app-…" line.
  app_id: string | null
  // Driver-log archive (schema_v11): the archived driver log body (tail when truncated), null until
  // the batch reached a terminal state and the log was fetched from Livy.
  log_body: string | null
  // 1 when log_body was truncated to the storage cap (lib/log-archive.ts).
  log_truncated: number
  // Unix seconds when the log was archived; the 7-day cleanup keyed on it.
  log_archived_at: number | null
}

export interface SparkJarUploadRow {
  id: string
  user_id: string
  key: string
  filename: string
  size_bytes: number
  sha256: string
  expires_at: number
  created_at: number
}
