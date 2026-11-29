import type { Env } from '../types'
import { tables } from './db'

// ── Versioned schema migrations (single source of truth) ─────────────────────────────────────
// The whole Zeta schema lives here, parameterised by the effective table prefix. The setup
// runner (lib/migrations-runner.ts) applies these in order and records each one in the ledger
// table, so the schema is defined exactly once — there is no second DDL copy to keep in sync.
//
// Authoring rules for future changes (also in README / CLAUDE.md):
//   * append a new `{ name: 'schema_vN', sql }` entry at the END of the list — never edit, reorder
//     or rename an already-merged migration, because databases that already recorded it will not
//     run it again;
//   * migrations must be additive (CREATE TABLE/INDEX IF NOT EXISTS, ALTER TABLE ADD COLUMN,
//     INSERT OR IGNORE) — no drops, renames or rewrites of existing data; destructive changes need
//     their own specification. The ONE sanctioned exception is schema_v7: it rebuilds
//     user_database_permissions to widen the `permission` CHECK to include 'manage' (SQLite cannot
//     alter a CHECK constraint). That rebuild is authorised by SPEC §3 ("有则在本版 schema 一并放宽")
//     and runs as an `atomic` migration — one D1 batch, i.e. one SQL transaction — so a failure
//     rolls the whole rebuild back and re-running setup replays it idempotently;
//   * statements are separated by `;` and executed with D1's `exec()`, which needs a single line
//     (see lib/migrations-runner.ts) — keep SQL line comments out of migrations;
//   * write the SQL with the prefix helper below (`t('users')`), never with a hardcoded name.
//
// History was collapsed into `schema_v1` (the state after migrations/0001–0006, plus the
// columns/indexes the old PRAGMA probing upgrades added): Zeta has no production data, so there is
// no baseline to seed and no version chain to replay. Future changes start at `schema_v2`.

export interface Migration {
  name: string
  sql: string
  // When true, the migration's statements run in one D1 batch (a single SQL transaction) instead
  // of exec(): a failure part-way rolls the whole migration back. Only migrations whose statements
  // are not independently idempotent (a table rebuild) opt in; the ledger still records the
  // migration only after the whole batch succeeds.
  atomic?: boolean
}

// The baseline schema (schema_v1): 11 tables and their indexes, prefix-aware and idempotent
// (IF NOT EXISTS — the ledger guarantees a migration runs once, the clauses only make a failed,
// half-applied run safe to retry).
function schemaV1(T: ReturnType<typeof tables>): string[] {
  // user_id / database_id are nullable (and nulled by the database itself) so history survives
  // deleting a user or database.
  const historyTableDDL = (name: string): string =>
    `CREATE TABLE IF NOT EXISTS ${name} (
      id TEXT PRIMARY KEY,
      user_id TEXT REFERENCES ${T.users}(id) ON DELETE SET NULL,
      database_id TEXT REFERENCES ${T.d1_databases}(id) ON DELETE SET NULL,
      sql TEXT NOT NULL,
      duration_ms INTEGER,
      row_count INTEGER,
      error TEXT,
      executed_at INTEGER NOT NULL
    )`

  const historyIndexDDL = [
    `CREATE INDEX IF NOT EXISTS idx_${T.query_history}_user ON ${T.query_history}(user_id)`,
    `CREATE INDEX IF NOT EXISTS idx_${T.query_history}_db   ON ${T.query_history}(database_id)`,
    `CREATE INDEX IF NOT EXISTS idx_${T.query_history}_executed ON ${T.query_history}(executed_at)`,
  ]

  const permissionsTableDDL = `CREATE TABLE IF NOT EXISTS ${T.user_database_permissions} (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES ${T.users}(id) ON DELETE CASCADE,
      database_id TEXT NOT NULL REFERENCES ${T.d1_databases}(id) ON DELETE CASCADE,
      permission TEXT NOT NULL DEFAULT 'read' CHECK (permission IN ('read', 'write', 'write_drop')),
      granted_by TEXT REFERENCES ${T.users}(id),
      granted_at INTEGER NOT NULL,
      UNIQUE (user_id, database_id)
    )`

  const permissionsIndexDDL = [
    `CREATE INDEX IF NOT EXISTS idx_${T.user_database_permissions}_user ON ${T.user_database_permissions}(user_id)`,
    `CREATE INDEX IF NOT EXISTS idx_${T.user_database_permissions}_db   ON ${T.user_database_permissions}(database_id)`,
  ]

  return [
    `CREATE TABLE IF NOT EXISTS ${T.users} (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT,
      name TEXT NOT NULL DEFAULT '',
      role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member')),
      email_verified INTEGER NOT NULL DEFAULT 0,
      two_factor_required INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      notebook_run_limit INTEGER
    )`,
    `CREATE INDEX IF NOT EXISTS idx_${T.users}_email ON ${T.users}(email)`,

    `CREATE TABLE IF NOT EXISTS ${T.totp_credentials} (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES ${T.users}(id) ON DELETE CASCADE,
      encrypted_secret TEXT NOT NULL,
      name TEXT NOT NULL DEFAULT 'Authenticator',
      created_at INTEGER NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_${T.totp_credentials}_user ON ${T.totp_credentials}(user_id)`,

    `CREATE TABLE IF NOT EXISTS ${T.passkey_credentials} (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES ${T.users}(id) ON DELETE CASCADE,
      credential_id TEXT NOT NULL UNIQUE,
      public_key TEXT NOT NULL,
      sign_count INTEGER NOT NULL DEFAULT 0,
      name TEXT,
      created_at INTEGER NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_${T.passkey_credentials}_user ON ${T.passkey_credentials}(user_id)`,

    `CREATE TABLE IF NOT EXISTS ${T.d1_databases} (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT,
      binding_name TEXT NOT NULL UNIQUE,
      cf_database_id TEXT,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      created_by TEXT REFERENCES ${T.users}(id)
    )`,

    permissionsTableDDL,
    ...permissionsIndexDDL,

    historyTableDDL(T.query_history),
    ...historyIndexDDL,

    `CREATE TABLE IF NOT EXISTS ${T.settings} (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    )`,

    `CREATE TABLE IF NOT EXISTS ${T.audit_logs} (
      id TEXT PRIMARY KEY,
      user_id TEXT REFERENCES ${T.users}(id),
      action TEXT NOT NULL,
      resource TEXT,
      metadata TEXT,
      ip TEXT,
      user_agent TEXT,
      created_at INTEGER NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_${T.audit_logs}_user    ON ${T.audit_logs}(user_id)`,
    `CREATE INDEX IF NOT EXISTS idx_${T.audit_logs}_created ON ${T.audit_logs}(created_at)`,

    `CREATE TABLE IF NOT EXISTS ${T.notebooks} (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES ${T.users}(id) ON DELETE CASCADE,
      name TEXT NOT NULL DEFAULT 'Untitled',
      sql_content TEXT NOT NULL DEFAULT '',
      database_id TEXT REFERENCES ${T.d1_databases}(id) ON DELETE SET NULL,
      position INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      last_run_seq INTEGER NOT NULL DEFAULT 0
    )`,
    `CREATE INDEX IF NOT EXISTS idx_${T.notebooks}_user ON ${T.notebooks}(user_id)`,

    // Saved notebook run results (see lib/runs.ts). `results` comes last so scans of the metadata
    // columns never touch its overflow pages; the user index covers the storage-quota pruning.
    `CREATE TABLE IF NOT EXISTS ${T.notebook_runs} (
      id TEXT PRIMARY KEY,
      notebook_id TEXT NOT NULL REFERENCES ${T.notebooks}(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES ${T.users}(id) ON DELETE CASCADE,
      database_id TEXT NOT NULL REFERENCES ${T.d1_databases}(id) ON DELETE CASCADE,
      sql TEXT NOT NULL,
      statement_count INTEGER NOT NULL,
      row_count INTEGER NOT NULL,
      error_count INTEGER NOT NULL,
      duration_ms INTEGER NOT NULL,
      storage_truncated INTEGER NOT NULL DEFAULT 0,
      results_bytes INTEGER NOT NULL,
      executed_at INTEGER NOT NULL,
      seq INTEGER,
      results TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_${T.notebook_runs}_user ON ${T.notebook_runs}(user_id, executed_at, id, results_bytes)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_${T.notebook_runs}_seq ON ${T.notebook_runs}(notebook_id, seq)`,

    // Atomic rate-limit counters (see lib/auth.ts)
    `CREATE TABLE IF NOT EXISTS ${T.rate_limits} (
      key TEXT PRIMARY KEY,
      count INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_${T.rate_limits}_expires ON ${T.rate_limits}(expires_at)`,
  ]
}

// The migration list, ordered and parameterised by the effective table prefix.
export function getMigrations(env: Pick<Env, 'TABLE_PREFIX'>): Migration[] {
  const T = tables(env)
  return [
    {
      name: 'schema_v1',
      sql: schemaV1(T).join(';\n'),
    },
    {
      // Database registry: the engine of a registered target (`sqlite` keeps the existing D1 HTTP
      // path; `postgres` is a pasted connection string) and the sealed connection payload used by
      // the non-D1 executors. Both columns are optional for existing rows: every row registered
      // before this migration is a SQLite target with no stored connection.
      name: 'schema_v2',
      sql: [
        `ALTER TABLE ${T.d1_databases} ADD COLUMN kind TEXT NOT NULL DEFAULT 'sqlite'`,
        `ALTER TABLE ${T.d1_databases} ADD COLUMN connection_secret TEXT`,
      ].join(';\n'),
    },
    {
      // Database registry: the provider label shown beside the engine, when a registration names its
      // own instead of the engine's usual one (see lib/provider.ts). Nullable and read as null by
      // rows that predate it, so the upgrade keeps every existing row exactly as it displays today.
      name: 'schema_v3',
      sql: `ALTER TABLE ${T.d1_databases} ADD COLUMN provider TEXT`,
    },
    {
      // Saved runs: whether the batch stopped early because a statement failed (see
      // POST /api/query/batch). A run saved before this migration had no such record and reads as 0
      // (not halted) through the column default — nothing is backfilled or rewritten.
      name: 'schema_v4',
      sql: `ALTER TABLE ${T.notebook_runs} ADD COLUMN halted INTEGER NOT NULL DEFAULT 0`,
    },
    {
      // Cancellation. `executions` is the registry of in-flight requests: one row per
      // /api/query and /api/query/batch call that carried an executionId, written before the first
      // statement runs (see lib/executions.ts). `cancel_requested_at` is the flag the running request
      // reads at every statement boundary, and the only evidence that a cancellation was asked for;
      // `handle` is the engine-side address a kill needs (the PostgreSQL application_name marker;
      // NULL for the engines that can only stop between statements). `outcome` is set together with
      // `finished_at`: ok, error or cancelled. Rows are pruned by age, so an execution whose request
      // died without finishing cannot pile up.
      //
      // `cancelled` on a saved run is the run-level complement of the per-statement `cancelled`
      // field in `results`, exactly as `halted` complements a failing statement.
      name: 'schema_v5',
      sql: [
        `CREATE TABLE IF NOT EXISTS ${T.executions} (
          id TEXT PRIMARY KEY,
          user_id TEXT REFERENCES ${T.users}(id) ON DELETE CASCADE,
          database_id TEXT REFERENCES ${T.d1_databases}(id) ON DELETE SET NULL,
          kind TEXT NOT NULL,
          handle TEXT,
          started_at INTEGER NOT NULL,
          cancel_requested_at INTEGER,
          finished_at INTEGER,
          outcome TEXT
        )`,
        `CREATE INDEX IF NOT EXISTS idx_${T.executions}_started ON ${T.executions}(started_at)`,
        `ALTER TABLE ${T.notebook_runs} ADD COLUMN cancelled INTEGER NOT NULL DEFAULT 0`,
      ].join(';\n'),
    },
    {
      // The user's brand-colour preset, one per account (see lib/theme-color.ts and
      // GET/PUT /api/profile/theme-color). Nullable on purpose: a row that predates the migration
      // was never set, and reads as "no preset" — the default terracotta — without any backfill.
      //
      // Deploying does NOT add the column: only the setup/admin upgrade runs migrations, so between
      // the two the reads answer null and writes answer 503 instead of failing on a missing column.
      name: 'schema_v6',
      sql: `ALTER TABLE ${T.users} ADD COLUMN theme_color TEXT`,
    },
    {
      // Spark configuration (§3) and the `manage` permission level (§4).
      //
      // `spark_config_profiles` holds the per-user saved Spark config profiles;
      // `spark_instance_configs` holds the *expected* instance config of a Spark target — applied
      // to the service, never a record of its effective state, which lives in the service's §1.2
      // status and is not stored here (hence no status column).
      //
      // `manage` widens the permission CHECK. SQLite cannot alter a CHECK constraint, so the
      // permissions table is rebuilt (new → copy → drop → rename) as this migration's only
      // non-additive step — authorised in the header above, and run `atomic` so the whole rebuild
      // is one transaction. The temp table is created WITHOUT `IF NOT EXISTS` on purpose: the
      // consistency guard (migrations-runner.ts) counts `CREATE TABLE IF NOT EXISTS` names, and a
      // renamed-away temp table must not be counted as a persistent one.
      name: 'schema_v7',
      atomic: true,
      sql: [
        `CREATE TABLE ${T.user_database_permissions}__new (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES ${T.users}(id) ON DELETE CASCADE,
          database_id TEXT NOT NULL REFERENCES ${T.d1_databases}(id) ON DELETE CASCADE,
          permission TEXT NOT NULL DEFAULT 'read' CHECK (permission IN ('read', 'write', 'write_drop', 'manage')),
          granted_by TEXT REFERENCES ${T.users}(id),
          granted_at INTEGER NOT NULL,
          UNIQUE (user_id, database_id)
        )`,
        `INSERT INTO ${T.user_database_permissions}__new (id, user_id, database_id, permission, granted_by, granted_at)
           SELECT id, user_id, database_id, permission, granted_by, granted_at FROM ${T.user_database_permissions}`,
        `DROP TABLE ${T.user_database_permissions}`,
        `ALTER TABLE ${T.user_database_permissions}__new RENAME TO ${T.user_database_permissions}`,
        `CREATE INDEX IF NOT EXISTS idx_${T.user_database_permissions}_user ON ${T.user_database_permissions}(user_id)`,
        `CREATE INDEX IF NOT EXISTS idx_${T.user_database_permissions}_db ON ${T.user_database_permissions}(database_id)`,
        `CREATE TABLE IF NOT EXISTS ${T.spark_config_profiles} (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES ${T.users}(id) ON DELETE CASCADE,
          database_id TEXT NOT NULL REFERENCES ${T.d1_databases}(id) ON DELETE CASCADE,
          name TEXT NOT NULL,
          entries TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )`,
        `CREATE INDEX IF NOT EXISTS idx_${T.spark_config_profiles}_user_db ON ${T.spark_config_profiles}(user_id, database_id)`,
        `CREATE TABLE IF NOT EXISTS ${T.spark_instance_configs} (
          database_id TEXT PRIMARY KEY REFERENCES ${T.d1_databases}(id) ON DELETE CASCADE,
          entries TEXT NOT NULL,
          jars TEXT NOT NULL,
          updated_by TEXT REFERENCES ${T.users}(id) ON DELETE SET NULL,
          updated_at INTEGER NOT NULL
        )`,
      ].join(';\n'),
    },
    {
      // Livy batch job submissions.
      //
      // `livy_batches` records Spark batch jobs submitted through Zeta to a Spark Livy instance.
      // `database_id` targets the Spark database; `batch_id` is the Livy-assigned batch ID.
      // Real-time job state and logs are fetched from Livy on demand.
      name: 'schema_v8',
      sql: [
        `CREATE TABLE IF NOT EXISTS ${T.livy_batches} (
          id TEXT PRIMARY KEY,
          database_id TEXT NOT NULL REFERENCES ${T.d1_databases}(id) ON DELETE CASCADE,
          batch_id INTEGER NOT NULL,
          user_id TEXT NOT NULL REFERENCES ${T.users}(id) ON DELETE CASCADE,
          file TEXT NOT NULL,
          class_name TEXT,
          created_at INTEGER NOT NULL,
          UNIQUE (database_id, batch_id)
        )`,
        `CREATE INDEX IF NOT EXISTS idx_${T.livy_batches}_user_db ON ${T.livy_batches}(database_id, user_id, created_at)`,
        `CREATE INDEX IF NOT EXISTS idx_${T.livy_batches}_created ON ${T.livy_batches}(created_at)`,
      ].join(';\n'),
    },
    {
      // Livy single-flight: at most one non-terminal batch job per Spark database.
      //
      // `status` is the durable copy of the job state the single-flight gate reads. It defaults to
      // 'starting' (the value POST /batches writes) so a row inserted before this migration reads
      // as in-flight until the next list/detail refresh writes the live state back. The partial
      // unique index is the authoritative gate: the INSERT on submit is what rejects a concurrent
      // second submission atomically — a pre-existing non-terminal row makes the INSERT fail, so
      // two simultaneous submits can never both register.
      name: 'schema_v9',
      sql: [
        `ALTER TABLE ${T.livy_batches} ADD COLUMN status TEXT NOT NULL DEFAULT 'starting'`,
        `CREATE UNIQUE INDEX IF NOT EXISTS idx_${T.livy_batches}_active ON ${T.livy_batches}(database_id) WHERE status NOT IN ('success','dead','killed','error','unknown')`,
      ].join(';\n'),
    },
    {
      // Spark History Server association: the application id is not available from the Livy batch
      // state (it is null in client mode), so it is parsed from the driver log and stored here when
      // found. Nullable: a batch whose log has not yielded the fixed "Connected to Spark cluster
      // with app ID app-…" line reads as null (no appId).
      name: 'schema_v10',
      sql: `ALTER TABLE ${T.livy_batches} ADD COLUMN app_id TEXT`,
    },
    {
      // Driver-log archive (log archiving): the driver text log is only held in Livy's memory, so a
      // Livy restart loses old jobs' logs. Once a batch reaches a terminal state Zeta fetches the
      // driver log and stores it here. `log_body` is the archived body (the tail when truncated);
      // `log_truncated` marks a body that was cut to the storage cap (see lib/log-archive.ts);
      // `log_archived_at` is the retention timestamp: the periodic cleanup clears `log_body` seven
      // days after archiving and leaves the registration row intact. All three columns are
      // nullable/defaulted so rows that predate the migration read as "not yet archived".
      name: 'schema_v11',
      sql: [
        `ALTER TABLE ${T.livy_batches} ADD COLUMN log_body TEXT`,
        `ALTER TABLE ${T.livy_batches} ADD COLUMN log_truncated INTEGER NOT NULL DEFAULT 0`,
        `ALTER TABLE ${T.livy_batches} ADD COLUMN log_archived_at INTEGER`,
      ].join(';\n'),
    },
    {
      // waker 回调 executionId 幂等账本（tech-scheme §8 冻结契约，see lib/waker.ts）。平台重试同
      // 一次执行带同一个 executionId，下游必须只跑一次：首次投递 claim 成功 → 跑业务 → complete；
      // 业务失败 release 占位让重试重跑；重复投递直接回 2xx + 首次响应回放。`execution_id` 是
      // 主键，认领的原子性由 `ON CONFLICT DO NOTHING` + `meta.changes` 保证。
      name: 'schema_v12',
      sql: [
        `CREATE TABLE IF NOT EXISTS ${T.waker_executions} (
          execution_id TEXT PRIMARY KEY,
          job_id TEXT NOT NULL,
          job_name TEXT NOT NULL,
          scheduled_for INTEGER NOT NULL,
          status TEXT NOT NULL,
          response_json TEXT,
          claimed_at INTEGER NOT NULL,
          completed_at INTEGER
        )`,
      ].join(';\n'),
    },
    {
      // Spark 作业 jar 本地上传登记（#58）。浏览器直传 R2 后 Zeta 登记：`key` 是 R2 对象键（唯一，
      // 支撑 complete 重试幂等）；`size_bytes` 以 R2 HEAD 返回为准；`sha256` 为客户端计算值，用于
      // 同账号同哈希复用判定；`expires_at` 为 7 天保留期，到期由清理任务删 R2 对象与登记行。
      // `user_id` 隔离账号，他人不可见。
      name: 'schema_v13',
      sql: [
        `CREATE TABLE IF NOT EXISTS ${T.spark_jar_uploads} (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES ${T.users}(id) ON DELETE CASCADE,
          key TEXT NOT NULL UNIQUE,
          filename TEXT NOT NULL,
          size_bytes INTEGER NOT NULL,
          sha256 TEXT NOT NULL,
          expires_at INTEGER NOT NULL,
          created_at INTEGER NOT NULL
        )`,
        `CREATE INDEX IF NOT EXISTS idx_${T.spark_jar_uploads}_user_sha ON ${T.spark_jar_uploads}(user_id, sha256, expires_at)`,
        `CREATE INDEX IF NOT EXISTS idx_${T.spark_jar_uploads}_expires ON ${T.spark_jar_uploads}(expires_at)`,
      ].join(';\n'),
    },
  ]
}
