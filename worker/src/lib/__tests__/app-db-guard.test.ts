import { describe, expect, it } from 'vitest'
import type { Env } from '../../types'
import { appDbWriteTargetError, appInternalTables, capAppDbPermission } from '../app-db-guard'
import { migrationsTable } from '../db'
import { checkSqlAccess, classifySql, isWriteClass, type Permission } from '../sql-guard'

const env = (overrides: Partial<Env> = {}) =>
  ({ TABLE_PREFIX: undefined, ...overrides }) as unknown as Pick<Env, 'TABLE_PREFIX'>

// The three TABLE_PREFIX resolution states, as internal-table sets:
//   unset → DEFAULT_TABLE_PREFIX ('zeta_'),  non-empty → `${value}_`,  '' → unprefixed
const T = appInternalTables(env()) // unset: the zeta_-prefixed default
const U = appInternalTables(env({ TABLE_PREFIX: '' })) // '': unprefixed
const TP = appInternalTables(env({ TABLE_PREFIX: 'kp' })) // 'kp': kp_-prefixed

describe('appInternalTables', () => {
  it('is every table tables(env) resolves to, zeta_-prefixed by default', () => {
    expect([...T].sort()).toEqual(
      [
        'zeta_users',
        'zeta_totp_credentials',
        'zeta_passkey_credentials',
        'zeta_d1_databases',
        'zeta_user_database_permissions',
        'zeta_query_history',
        'zeta_settings',
        'zeta_audit_logs',
        'zeta_notebooks',
        'zeta_notebook_runs',
        'zeta_rate_limits',
        'zeta_executions',
        'zeta_spark_config_profiles',
        'zeta_spark_instance_configs',
        'zeta_livy_batches',
        'zeta_waker_executions',
        'zeta_spark_jar_uploads',
        // The schema-migration ledger is internal too (ONE-352)
        '_zeta_schema_migrations',
      ].sort()
    )
  })

  it('follows TABLE_PREFIX — no hardcoded names', () => {
    expect(TP.has('kp_users')).toBe(true)
    expect(TP.has('users')).toBe(false)
    expect(TP.size).toBe(T.size)
  })

  it('protects the schema-migration ledger under the effective prefix, case-folded', () => {
    expect(T.has('_zeta_schema_migrations')).toBe(true)
    expect(TP.has('_kp_schema_migrations')).toBe(true)
    expect(U.has('_schema_migrations')).toBe(true)
    // `_ZETA_schema_migrations` resolves to those same tables in SQLite
    expect(appInternalTables(env({ TABLE_PREFIX: 'ZETA' })).has('_zeta_schema_migrations')).toBe(true)
    // ... and nothing else sneaks in with it
    expect(TP.size).toBe(T.size)
    expect(U.size).toBe(TP.size)
  })
})

describe('capAppDbPermission', () => {
  it('caps write_drop and manage at write and leaves read/write alone', () => {
    expect(capAppDbPermission('manage')).toBe('write')
    expect(capAppDbPermission('write_drop')).toBe('write')
    expect(capAppDbPermission('write')).toBe('write')
    expect(capAppDbPermission('read')).toBe('read')
  })
})

describe('appDbWriteTargetError', () => {
  // Internal-table writes are rejected, with a message naming the protection
  const internal = (sql: string, set: ReadonlySet<string> = U) => {
    const err = appDbWriteTargetError(sql, set)
    expect(err).toBeTypeOf('string')
    expect(err).toMatch(/application internal table/i)
  }
  // Writes to tables outside the set pass
  const allowed = (sql: string, set: ReadonlySet<string> = U) => {
    expect(appDbWriteTargetError(sql, set)).toBeNull()
  }
  // Statements whose target table cannot be pinned down are rejected fail-closed
  const unresolvable = (sql: string, set: ReadonlySet<string> = U) => {
    const err = appDbWriteTargetError(sql, set)
    expect(err).toBeTypeOf('string')
    expect(err).toMatch(/cannot be determined/i)
  }

  it('rejects writes against internal tables across statement forms', () => {
    internal('INSERT INTO users (email) VALUES (1)')
    internal('INSERT OR IGNORE INTO users VALUES (1)')
    internal('REPLACE INTO users VALUES (1)')
    internal('UPDATE users SET name = 1')
    internal('UPDATE OR ROLLBACK users SET name = 1')
    internal('DELETE FROM users')
    internal('CREATE TABLE users (a)')
    internal('CREATE TABLE IF NOT EXISTS users (a)')
    internal('CREATE TEMP TABLE users (a)')
    internal('CREATE UNIQUE INDEX i ON users (email)')
    internal('CREATE INDEX IF NOT EXISTS i ON users (email)')
    internal('ALTER TABLE users ADD COLUMN b')
    internal('ALTER TABLE users RENAME TO users2')
    internal('WITH a AS (SELECT 1) DELETE FROM users')
    internal('WITH a AS (SELECT 1) INSERT INTO users SELECT * FROM a')
    internal('WITH RECURSIVE r(n) AS (SELECT 1) UPDATE users SET a = 1')
  })

  it('allows writes against non-internal tables in the same forms', () => {
    allowed('INSERT INTO logs (a) VALUES (1)')
    allowed('REPLACE INTO logs VALUES (1)')
    allowed('UPDATE logs SET a = 1')
    allowed('UPDATE OR IGNORE logs SET a = 1')
    allowed('DELETE FROM logs')
    allowed('CREATE TABLE logs (a)')
    allowed('CREATE TABLE IF NOT EXISTS logs (a)')
    allowed('CREATE INDEX i ON logs (a)')
    allowed('ALTER TABLE logs ADD COLUMN b')
    allowed('WITH a AS (SELECT 1) DELETE FROM logs')
    // A statement whose target table only collides by prefix is fine
    allowed('INSERT INTO users_archive (a) VALUES (1)')
  })

  it('matches case-insensitively and follows TABLE_PREFIX', () => {
    internal('INSERT INTO USERS VALUES (1)')
    internal('delete from Notebook_Runs')
    // The prefixed set protects the prefixed names only
    internal('INSERT INTO kp_users VALUES (1)', TP)
    allowed('INSERT INTO users VALUES (1)', TP)
    allowed('INSERT INTO kp_other VALUES (1)', TP)
  })

  it('resolves schema-qualified target tables', () => {
    internal('INSERT INTO main.users VALUES (1)')
    internal('DELETE FROM main.users')
    allowed('INSERT INTO main.logs VALUES (1)')
  })

  it('rejects writes whose target table cannot be determined, fail closed', () => {
    // Quoted identifiers are opaque to the tokenizer
    unresolvable('INSERT INTO "users" VALUES (1)')
    unresolvable('INSERT INTO `users` VALUES (1)')
    unresolvable('DELETE FROM [users]')
    unresolvable('INSERT INTO main."users" VALUES (1)')
    // Statement forms with no target table
    unresolvable('VACUUM')
    unresolvable('REINDEX')
    unresolvable('ANALYZE')
    unresolvable('BEGIN')
    unresolvable('CREATE VIEW v AS SELECT 1')
    // CREATE TRIGGER fails closed like CREATE VIEW: its body can write any table when the
    // trigger fires, so the attached table is not the statement's only target — a trigger
    // created on a non-internal table must not be able to mutate internal tables later.
    unresolvable('CREATE TRIGGER bypass AFTER INSERT ON logs BEGIN DELETE FROM users END')
    unresolvable('CREATE TRIGGER bypass AFTER INSERT ON logs BEGIN DELETE FROM users; END')
    unresolvable('CREATE TEMP TRIGGER IF NOT EXISTS bypass AFTER INSERT ON logs BEGIN UPDATE users SET name = 1 END')
    // WITH that ends after its CTE list, or an unparseable CTE prefix
    unresolvable('WITH a AS (SELECT 1)')
    unresolvable('WITH a (SELECT 1) DELETE FROM logs')
    // Malformed heads
    unresolvable('INSERT logs VALUES (1)') // INTO missing
    unresolvable('CREATE TABLE')
    unresolvable('CREATE INDEX')
    // Unknown leading token / garbage (classification rates these write)
    unresolvable('(SELECT 1)')
    unresolvable('@@@')
  })

  it('ignores trailing statement terminators and comments before the head', () => {
    allowed('INSERT INTO logs VALUES (1);')
    allowed('INSERT INTO logs VALUES (1);;')
    internal('INSERT INTO users VALUES (1);')
    internal('INSERT INTO users VALUES (1);;')
    internal('-- note\n/* x */ DELETE FROM users')
    internal("INSERT INTO users VALUES ('DELETE FROM logs; DROP TABLE logs')")
  })
})

// ── ONE-352: the schema-migration ledger on the application database ──────────────────────────
// The ledger is part of appInternalTables(), so it is readable but read-only on the app database,
// exactly like the business tables. Measured end to end through the query route's actual decision
// path: classifySql → capped permission (app DB) → checkSqlAccess → appDbWriteTargetError.
describe('migration ledger as a query target on the application database', () => {
  const APP = env({ TABLE_PREFIX: 'ZETA' })
  const LEDGER = migrationsTable(APP) // _ZETA_schema_migrations
  // The effective guard outcome for a statement on the app DB; null means "runs".
  const outcome = (sql: string, permission: Permission = 'write_drop') => {
    const kind = classifySql(sql)
    const denied = checkSqlAccess(kind, capAppDbPermission(permission))
    if (denied !== null) return denied
    return isWriteClass(kind) ? appDbWriteTargetError(sql, appInternalTables(APP)) : null
  }

  it('is part of the internal-table set, lowercase like every entry', () => {
    expect(LEDGER).toBe('_ZETA_schema_migrations')
    expect(appInternalTables(APP).has(LEDGER.toLowerCase())).toBe(true)
  })

  it('stays readable', () => {
    expect(outcome(`SELECT * FROM ${LEDGER}`)).toBeNull()
    expect(outcome(`SELECT * FROM ${LEDGER}`, 'read')).toBeNull()
  })

  it('is read-only for every write class, admin included', () => {
    for (const sql of [
      `INSERT INTO ${LEDGER} (name) VALUES ('schema_v1')`,
      `UPDATE ${LEDGER} SET name = 'x' WHERE name = 'schema_v1'`,
      `DELETE FROM ${LEDGER}`,
      `ALTER TABLE ${LEDGER} ADD COLUMN forged TEXT`,
    ]) {
      expect(outcome(sql)).toMatch(/application internal table/i)
      expect(outcome(sql, 'write')).toMatch(/application internal table/i)
    }
  })

  it('does not leak protection to another prefix’s ledger or to the business tables’ rules', () => {
    // A sibling project's ledger in the same shared D1 stays a normal target table
    expect(outcome('DELETE FROM _SL_schema_migrations')).toBeNull()
    // The business tables keep their own protection, and destructive statements stay capped
    expect(outcome('DELETE FROM ZETA_users')).toMatch(/application internal table/i)
    expect(outcome(`DROP TABLE ${LEDGER}`)).toMatch(/elevated permissions/i)
    // A trigger body is unresolvable and therefore rejected fail-closed
    expect(outcome(`CREATE TRIGGER t AFTER INSERT ON t1 BEGIN DELETE FROM ${LEDGER}; END`)).not.toBeNull()
  })
})
