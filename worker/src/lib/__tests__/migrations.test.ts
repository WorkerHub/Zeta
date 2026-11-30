import type { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { fakeEnv } from '../../routes/__tests__/fakes'
import { sqliteD1 } from '../../routes/__tests__/sqlite-d1'
import type { Env } from '../../types'
import { tables } from '../db'
import { getMigrations } from '../migrations'
import { runMigrations } from '../migrations-runner'

// schema_v1 is the single schema definition (lib/migrations.ts). These tests apply it to a real
// SQLite database so they check actual SQL, not string patterns.

const env = (TABLE_PREFIX?: string) => ({ TABLE_PREFIX }) as Pick<Env, 'TABLE_PREFIX'>

const tableNames = (sqlite: DatabaseSync) =>
  (sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>)
    .map((r) => r.name)
    .sort()

const indexNames = (sqlite: DatabaseSync) =>
  (
    sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL").all() as Array<{
      name: string
    }>
  ).map((r) => r.name)

// Every statement in schema_v1, in order — the migration's SQL is generated from them.
const statements = (prefix: string | undefined) =>
  (getMigrations(env(prefix)).find((m) => m.name === 'schema_v1')!.sql as string).split(';\n')

describe('getMigrations', () => {
  it('appends the registry and saved-run migrations to the collapsed schema_v1, with no PRAGMA probing', () => {
    const migrations = getMigrations(env('ZETA'))
    expect(migrations.map((m) => m.name)).toEqual([
      'schema_v1',
      'schema_v2',
      'schema_v3',
      'schema_v4',
      'schema_v5',
      'schema_v6',
      'schema_v7',
      'schema_v8',
      'schema_v9',
      'schema_v10',
      'schema_v11',
      'schema_v12',
      'schema_v13',
    ])
    expect(migrations[0]!.sql).not.toMatch(/PRAGMA/)
    expect(migrations[0]!.sql).not.toMatch(/\bALTER TABLE\b/)
    // No SQL line comments: exec() collapses the SQL onto one line (see migrations-runner.ts)
    for (const migration of migrations) expect(migration.sql).not.toMatch(/--/)
  })

  it('adds the registry columns with a default that keeps every existing row a sqlite target', () => {
    const sql = getMigrations(env('ZETA')).find((m) => m.name === 'schema_v2')!.sql
    expect(sql).toContain("ALTER TABLE ZETA_d1_databases ADD COLUMN kind TEXT NOT NULL DEFAULT 'sqlite'")
    expect(sql).toContain('ALTER TABLE ZETA_d1_databases ADD COLUMN connection_secret TEXT')
    // Additive only: nothing is dropped, renamed or rewritten
    expect(sql).not.toMatch(/\b(DROP|RENAME)\b/i)
    expect(sql).not.toMatch(/UPDATE |DELETE /i)
  })

  it('adds the display-only provider column, nullable so every existing row keeps its current label', () => {
    const sql = getMigrations(env('ZETA')).find((m) => m.name === 'schema_v3')!.sql
    expect(sql).toBe('ALTER TABLE ZETA_d1_databases ADD COLUMN provider TEXT')
    // Additive only, and prefix-aware like every other statement
    expect(sql).not.toMatch(/\b(DROP|RENAME)\b/i)
    expect(sql).not.toMatch(/UPDATE |DELETE /i)
    expect(getMigrations(env('')).find((m) => m.name === 'schema_v3')!.sql).toBe(
      'ALTER TABLE d1_databases ADD COLUMN provider TEXT'
    )
  })

  it('adds the saved-run halted flag with a default that leaves every existing run unhalted', () => {
    const sql = getMigrations(env('ZETA')).find((m) => m.name === 'schema_v4')!.sql
    expect(sql).toBe('ALTER TABLE ZETA_notebook_runs ADD COLUMN halted INTEGER NOT NULL DEFAULT 0')
    // Additive only, and prefix-aware like every other statement
    expect(sql).not.toMatch(/\b(DROP|RENAME)\b/i)
    expect(sql).not.toMatch(/UPDATE |DELETE /i)
    expect(getMigrations(env('')).find((m) => m.name === 'schema_v4')!.sql).toBe(
      'ALTER TABLE notebook_runs ADD COLUMN halted INTEGER NOT NULL DEFAULT 0'
    )
  })

  it('creates the execution registry and the saved-run cancelled flag, both prefix-aware', () => {
    const sql = getMigrations(env('ZETA')).find((m) => m.name === 'schema_v5')!.sql
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS ZETA_executions (')
    expect(sql).toContain('CREATE INDEX IF NOT EXISTS idx_ZETA_executions_started ON ZETA_executions(started_at)')
    expect(sql).toContain('ALTER TABLE ZETA_notebook_runs ADD COLUMN cancelled INTEGER NOT NULL DEFAULT 0')
    expect(sql).toContain('REFERENCES ZETA_users(id)')
    expect(sql).toContain('REFERENCES ZETA_d1_databases(id)')
    // Additive only: nothing is dropped, renamed or rewritten (ON DELETE is the FK rule, not a query)
    expect(sql).not.toMatch(/\b(DROP|RENAME)\b/i)
    expect(sql).not.toMatch(/\bUPDATE\b|\bDELETE FROM\b/i)
    expect(getMigrations(env('')).find((m) => m.name === 'schema_v5')!.sql).toContain(
      'CREATE TABLE IF NOT EXISTS executions ('
    )
  })

  it('adds the theme-colour column to users, nullable and prefix-aware', () => {
    // One additive statement, no default and no backfill: a row that predates the migration was
    // never set, and reads as null (the default terracotta) either way.
    expect(getMigrations(env('ZETA')).find((m) => m.name === 'schema_v6')!.sql).toBe(
      'ALTER TABLE ZETA_users ADD COLUMN theme_color TEXT'
    )
    expect(getMigrations(env('SL')).find((m) => m.name === 'schema_v6')!.sql).toBe(
      'ALTER TABLE SL_users ADD COLUMN theme_color TEXT'
    )
    expect(getMigrations(env('')).find((m) => m.name === 'schema_v6')!.sql).toBe(
      'ALTER TABLE users ADD COLUMN theme_color TEXT'
    )
    // Additive only: nothing is dropped, renamed or rewritten
    const sql = getMigrations(env('ZETA')).find((m) => m.name === 'schema_v6')!.sql
    expect(sql).not.toMatch(/\b(DROP|RENAME)\b/i)
    expect(sql).not.toMatch(/\bUPDATE\b|\bDELETE\b/i)
  })

  it('parameterises every table and index name by the effective prefix', () => {
    const sql = getMigrations(env('ZETA')).find((m) => m.name === 'schema_v1')!.sql
    const T = tables(env('ZETA'))
    // Every table schema_v1 creates (executions arrives in schema_v5, the two Spark tables in schema_v7, livy_batches in schema_v8)
    for (const name of Object.values(T).filter(
      (n) =>
        !n.endsWith('_executions') &&
        !n.endsWith('_spark_config_profiles') &&
        !n.endsWith('_spark_instance_configs') &&
        !n.endsWith('_livy_batches') &&
        !n.endsWith('_spark_jar_uploads')
    )) {
      expect(sql).toContain(name)
    }
    expect(sql).toContain('idx_ZETA_notebook_runs_seq')
    expect(sql).toContain('REFERENCES ZETA_users(id)')
    // ... and creates nothing unprefixed
    for (const name of Object.values(tables(env(''))).filter((name) => !name.endsWith('executions'))) {
      expect(sql).not.toMatch(new RegExp(`CREATE TABLE IF NOT EXISTS ${name}\\b`))
    }
  })

  it('is prefix-aware for an unprefixed deployment and the default prefix', () => {
    expect(statements('').some((s) => s.includes('CREATE TABLE IF NOT EXISTS users ('))).toBe(true)
    expect(statements('').some((s) => s.includes('REFERENCES users(id)'))).toBe(true)
    expect(statements(undefined).some((s) => s.includes('CREATE TABLE IF NOT EXISTS zeta_users ('))).toBe(true)
  })

  it('adds the driver-log archive columns to livy_batches, additive and prefix-aware', () => {
    const sql = getMigrations(env('ZETA')).find((m) => m.name === 'schema_v11')!.sql
    expect(sql).toContain('ALTER TABLE ZETA_livy_batches ADD COLUMN log_body TEXT')
    expect(sql).toContain('ALTER TABLE ZETA_livy_batches ADD COLUMN log_truncated INTEGER NOT NULL DEFAULT 0')
    expect(sql).toContain('ALTER TABLE ZETA_livy_batches ADD COLUMN log_archived_at INTEGER')
    // Additive only: nothing is dropped, renamed or rewritten
    expect(sql).not.toMatch(/\b(DROP|RENAME)\b/i)
    expect(sql).not.toMatch(/UPDATE |DELETE /i)
    expect(getMigrations(env('')).find((m) => m.name === 'schema_v11')!.sql).toBe(
      [
        'ALTER TABLE livy_batches ADD COLUMN log_body TEXT',
        'ALTER TABLE livy_batches ADD COLUMN log_truncated INTEGER NOT NULL DEFAULT 0',
        'ALTER TABLE livy_batches ADD COLUMN log_archived_at INTEGER',
      ].join(';\n')
    )
  })

  it('creates the waker execution ledger, prefix-aware and idempotent', () => {
    const sql = getMigrations(env('ZETA')).find((m) => m.name === 'schema_v12')!.sql
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS ZETA_waker_executions (')
    expect(sql).toContain('execution_id TEXT PRIMARY KEY')
    // Additive only: nothing is dropped, renamed or rewritten
    expect(sql).not.toMatch(/\b(DROP|RENAME)\b/i)
    expect(sql).not.toMatch(/UPDATE |DELETE /i)
    expect(getMigrations(env('')).find((m) => m.name === 'schema_v12')!.sql).toContain(
      'CREATE TABLE IF NOT EXISTS waker_executions ('
    )
  })

  it('creates the spark jar uploads registry, prefix-aware and additive', () => {
    const sql = getMigrations(env('ZETA')).find((m) => m.name === 'schema_v13')!.sql
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS ZETA_spark_jar_uploads (')
    expect(sql).toContain('key TEXT NOT NULL UNIQUE')
    expect(sql).toContain('idx_ZETA_spark_jar_uploads_user_sha')
    expect(sql).toContain('idx_ZETA_spark_jar_uploads_expires')
    // Additive only: nothing is dropped, renamed or rewritten
    expect(sql).not.toMatch(/\b(DROP|RENAME)\b/i)
    expect(getMigrations(env('')).find((m) => m.name === 'schema_v13')!.sql).toContain(
      'CREATE TABLE IF NOT EXISTS spark_jar_uploads ('
    )
  })
})

describe('schema_v1 applied to a real database', () => {
  it('creates the 11 tables and their indexes', () => {
    const { sqlite } = sqliteD1()
    sqlite.exec(getMigrations(env('kp')).find((m) => m.name === 'schema_v1')!.sql)

    // The 11 tables of the collapsed baseline (schema_v5 adds executions, schema_v7 the two Spark tables)
    expect(tableNames(sqlite)).toEqual(
      Object.values(tables(env('kp')))
        .filter(
          (t) =>
            !t.endsWith('_executions') &&
            !t.endsWith('_spark_config_profiles') &&
            !t.endsWith('_spark_instance_configs') &&
            !t.endsWith('_livy_batches') &&
            !t.endsWith('_spark_jar_uploads')
        )
        .sort()
    )
    expect(indexNames(sqlite).sort()).toEqual(
      [
        'idx_kp_users_email',
        'idx_kp_totp_credentials_user',
        'idx_kp_passkey_credentials_user',
        'idx_kp_user_database_permissions_user',
        'idx_kp_user_database_permissions_db',
        'idx_kp_query_history_user',
        'idx_kp_query_history_db',
        'idx_kp_query_history_executed',
        'idx_kp_audit_logs_user',
        'idx_kp_audit_logs_created',
        'idx_kp_notebooks_user',
        'idx_kp_notebook_runs_user',
        'idx_kp_notebook_runs_seq',
        'idx_kp_rate_limits_expires',
      ].sort()
    )
  })

  it('points the permissions and history foreign keys at the prefixed tables, with the final cascade rules', () => {
    const { sqlite } = sqliteD1()
    sqlite.exec(getMigrations(env('ZETA')).find((m) => m.name === 'schema_v1')!.sql)

    const fks = (table: string) =>
      (
        sqlite.prepare(`PRAGMA foreign_key_list(${table})`).all() as Array<{
          from: string
          table: string
          on_delete: string
        }>
      )
        .map((fk) => `${fk.from}->${fk.table} ${fk.on_delete}`)
        .sort()

    expect(fks('ZETA_user_database_permissions')).toEqual([
      'database_id->ZETA_d1_databases CASCADE',
      'granted_by->ZETA_users NO ACTION',
      'user_id->ZETA_users CASCADE',
    ])
    expect(fks('ZETA_query_history')).toEqual([
      'database_id->ZETA_d1_databases SET NULL',
      'user_id->ZETA_users SET NULL',
    ])
  })

  it('does not seed settings (runSetup seeds them as a setup step)', () => {
    const { sqlite } = sqliteD1()
    sqlite.exec(getMigrations(env('')).find((m) => m.name === 'schema_v1')!.sql)
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM settings').all()).toEqual([{ n: 0 }])
  })
})

describe('schema_v2 applied after schema_v1', () => {
  it('backfills existing registrations as sqlite targets with no stored connection', () => {
    const { sqlite } = sqliteD1()
    for (const migration of getMigrations(env(''))) sqlite.exec(migration.sql)
    sqlite.exec(`
      INSERT INTO d1_databases (id, name, binding_name, cf_database_id, created_at)
      VALUES ('legacy', 'legacy', 'cf:uuid', 'uuid', 0);
      INSERT INTO d1_databases (id, name, binding_name, kind, connection_secret, created_at)
      VALUES ('pg', 'neon', 'pg:pg', 'postgres', 'enc:v1:sealed', 0);
    `)
    const rows = sqlite.prepare('SELECT id, kind, connection_secret FROM d1_databases ORDER BY id').all() as Array<{
      id: string
      kind: string
      connection_secret: string | null
    }>
    expect(rows).toEqual([
      { id: 'legacy', kind: 'sqlite', connection_secret: null },
      { id: 'pg', kind: 'postgres', connection_secret: 'enc:v1:sealed' },
    ])
  })
})

describe('schema_v3 applied after schema_v2', () => {
  it('upgrades a registry that already holds rows, and reads the new column back as null', async () => {
    const { db, sqlite } = sqliteD1()
    const env = fakeEnv({ DB: db, TABLE_PREFIX: '' })
    const migrations = getMigrations({ TABLE_PREFIX: '' })
    // The release that introduced v3: everything up to and including it
    const upToV3 = migrations.slice(0, migrations.findIndex((m) => m.name === 'schema_v3') + 1)
    expect(upToV3[upToV3.length - 1]!.name).toBe('schema_v3')

    // The state of a deployment that ran setup before this release: v1 + v2 recorded, rows present.
    const applied = await runMigrations(env, upToV3.slice(0, -1))
    expect(applied.migrations.map((m) => m.name)).toEqual(['schema_v1', 'schema_v2'])
    sqlite.exec(`
      INSERT INTO d1_databases (id, name, binding_name, kind, created_at)
      VALUES ('my', 'tidb', 'my:my', 'mysql', 0);
    `)

    // The admin panel's "check & upgrade" run: only the new entry is applied, and only then.
    const upgrade = await runMigrations(env, upToV3)
    expect(upgrade.migrations).toEqual([
      { name: 'schema_v1', status: 'skipped' },
      { name: 'schema_v2', status: 'skipped' },
      { name: 'schema_v3', status: 'applied' },
    ])
    expect(sqlite.prepare('SELECT id, kind, provider FROM d1_databases').all()).toEqual([
      { id: 'my', kind: 'mysql', provider: null },
    ])

    // The column takes a custom label and is cleared again by the edit path.
    sqlite.exec(`UPDATE d1_databases SET provider = 'Aiven' WHERE id = 'my'`)
    expect(sqlite.prepare('SELECT provider FROM d1_databases').all()).toEqual([{ provider: 'Aiven' }])
    sqlite.exec(`UPDATE d1_databases SET provider = NULL WHERE id = 'my'`)
    expect(sqlite.prepare('SELECT provider FROM d1_databases').all()).toEqual([{ provider: null }])
  })
})

describe('schema_v4 applied after schema_v3', () => {
  it('adds the halted flag to a runs table that already holds runs, rewriting none of them', async () => {
    const { db, sqlite } = sqliteD1()
    const env = fakeEnv({ DB: db, TABLE_PREFIX: '' })
    const migrations = getMigrations({ TABLE_PREFIX: '' })
    const upToV4 = migrations.slice(0, migrations.findIndex((m) => m.name === 'schema_v4') + 1)
    expect(upToV4[upToV4.length - 1]!.name).toBe('schema_v4')

    // A deployment whose saved runs predate the flag
    await runMigrations(env, upToV4.slice(0, -1))
    sqlite.exec(`
      INSERT INTO users (id, email, name, role, created_at, updated_at)
      VALUES ('u1', 'u@example.com', 'U', 'member', 0, 0);
      INSERT INTO d1_databases (id, name, binding_name, kind, created_at)
      VALUES ('db1', 'one', 'cf:db1', 'sqlite', 0);
      INSERT INTO notebooks (id, user_id, name, created_at, updated_at) VALUES ('nb1', 'u1', 'One', 0, 0);
      INSERT INTO notebook_runs (id, notebook_id, user_id, database_id, sql, statement_count, row_count,
        error_count, duration_ms, storage_truncated, results_bytes, executed_at, seq, results)
      VALUES ('r1', 'nb1', 'u1', 'db1', 'SELECT 1', 1, 1, 0, 1, 0, 10, 0, 1, '[]');
    `)

    const upgrade = await runMigrations(env, upToV4)
    expect(upgrade.migrations).toEqual([
      { name: 'schema_v1', status: 'skipped' },
      { name: 'schema_v2', status: 'skipped' },
      { name: 'schema_v3', status: 'skipped' },
      { name: 'schema_v4', status: 'applied' },
    ])
    // The run that existed before the upgrade reads as "ran to the end": nothing was backfilled
    expect(sqlite.prepare('SELECT id, halted FROM notebook_runs').all()).toEqual([{ id: 'r1', halted: 0 }])
  })
})

describe('schema_v6 applied after schema_v5', () => {
  it.each([
    ['no prefix', '', 'users'],
    ['the SL_ prefix', 'SL', 'SL_users'],
    ['the ZETA_ prefix', 'ZETA', 'ZETA_users'],
  ])('creates a nullable, writable theme_color under %s', async (_, prefix, usersTable) => {
    const { db, sqlite } = sqliteD1()
    await runMigrations(fakeEnv({ DB: db, TABLE_PREFIX: prefix }))

    const columns = sqlite.prepare(`PRAGMA table_info(${usersTable})`).all() as Array<{ name: string; notnull: number }>
    const themeColor = columns.find((c) => c.name === 'theme_color')
    expect(themeColor).toBeDefined()
    // Nullable: "no preset" is a value, not a default to seed
    expect(themeColor!.notnull).toBe(0)

    sqlite.exec(`
      INSERT INTO ${usersTable} (id, email, name, role, created_at, updated_at)
      VALUES ('u1', 'u@example.com', 'U', 'member', 0, 0)
    `)
    expect(sqlite.prepare(`SELECT theme_color FROM ${usersTable}`).all()).toEqual([{ theme_color: null }])
    sqlite.exec(`UPDATE ${usersTable} SET theme_color = 'ocean'`)
    expect(sqlite.prepare(`SELECT theme_color FROM ${usersTable}`).all()).toEqual([{ theme_color: 'ocean' }])
  })

  it('adds the theme-colour column to a users table that already holds users, changing no row', async () => {
    const { db, sqlite } = sqliteD1()
    const env = fakeEnv({ DB: db, TABLE_PREFIX: '' })
    const migrations = getMigrations({ TABLE_PREFIX: '' })
    const upToV6 = migrations.slice(0, migrations.findIndex((m) => m.name === 'schema_v6') + 1)
    expect(upToV6[upToV6.length - 1]!.name).toBe('schema_v6')

    // A deployment whose accounts predate the column
    await runMigrations(env, upToV6.slice(0, -1))
    sqlite.exec(`
      INSERT INTO users (id, email, name, role, created_at, updated_at, notebook_run_limit)
      VALUES ('u1', 'u@example.com', 'U', 'member', 11, 22, 5);
    `)

    const upgrade = await runMigrations(env, upToV6)
    expect(upgrade.migrations).toEqual([
      { name: 'schema_v1', status: 'skipped' },
      { name: 'schema_v2', status: 'skipped' },
      { name: 'schema_v3', status: 'skipped' },
      { name: 'schema_v4', status: 'skipped' },
      { name: 'schema_v5', status: 'skipped' },
      { name: 'schema_v6', status: 'applied' },
    ])
    // The existing account is untouched apart from the new column reading as unset
    expect(
      sqlite.prepare('SELECT id, name, created_at, updated_at, notebook_run_limit, theme_color FROM users').all()
    ).toEqual([{ id: 'u1', name: 'U', created_at: 11, updated_at: 22, notebook_run_limit: 5, theme_color: null }])

    // ... and it takes a preset once the column exists
    sqlite.exec(`UPDATE users SET theme_color = 'ocean' WHERE id = 'u1'`)
    expect(sqlite.prepare('SELECT theme_color FROM users').all()).toEqual([{ theme_color: 'ocean' }])
  })
})

describe('schema_v7 (Spark config tables + the manage permission)', () => {
  it('rebuilds the permissions table: keeps rows and FKs, accepts manage, still refuses garbage', async () => {
    const { db, sqlite } = sqliteD1()
    const env = fakeEnv({ DB: db, TABLE_PREFIX: '' })
    const migrations = getMigrations({ TABLE_PREFIX: '' })
    const upToV7 = migrations.slice(0, migrations.findIndex((m) => m.name === 'schema_v7') + 1)
    expect(upToV7[upToV7.length - 1]!.name).toBe('schema_v7')

    // A deployment whose grants predate the manage level. The seed runs BETWEEN the two
    // runMigrations calls on purpose: the v1–v6 ledger rows make the second call skip them and
    // apply only schema_v7, exactly like a real "check & upgrade" over an existing database.
    await runMigrations(env, upToV7.slice(0, -1))
    sqlite.exec(`
      INSERT INTO users (id, email, name, role, created_at, updated_at)
      VALUES ('u1', 'u1@example.com', 'U1', 'member', 0, 0), ('u2', 'u2@example.com', 'U2', 'member', 0, 0);
      INSERT INTO d1_databases (id, name, binding_name, created_at)
      VALUES ('db1', 'one', 'cf:db1', 0), ('db2', 'two', 'cf:db2', 0);
      INSERT INTO user_database_permissions (id, user_id, database_id, permission, granted_at)
      VALUES ('p1', 'u1', 'db1', 'write_drop', 0);
    `)

    const upgrade = await runMigrations(env, upToV7)
    expect(upgrade.migrations).toEqual([
      { name: 'schema_v1', status: 'skipped' },
      { name: 'schema_v2', status: 'skipped' },
      { name: 'schema_v3', status: 'skipped' },
      { name: 'schema_v4', status: 'skipped' },
      { name: 'schema_v5', status: 'skipped' },
      { name: 'schema_v6', status: 'skipped' },
      { name: 'schema_v7', status: 'applied' },
    ])

    // The existing grant survived the rebuild untouched
    expect(
      sqlite.prepare('SELECT id, user_id, database_id, permission, granted_at FROM user_database_permissions').all()
    ).toEqual([{ id: 'p1', user_id: 'u1', database_id: 'db1', permission: 'write_drop', granted_at: 0 }])

    // The rebuilt table kept its foreign keys and the UNIQUE (user_id, database_id) rule
    const fks = (
      sqlite.prepare('PRAGMA foreign_key_list(user_database_permissions)').all() as Array<{
        from: string
        table: string
        on_delete: string
      }>
    )
      .map((fk) => `${fk.from}->${fk.table} ${fk.on_delete}`)
      .sort()
    expect(fks).toEqual(['database_id->d1_databases CASCADE', 'granted_by->users NO ACTION', 'user_id->users CASCADE'])

    // The new level is accepted, and the CHECK still refuses anything outside the enum
    sqlite.exec(
      `INSERT INTO user_database_permissions (id, user_id, database_id, permission, granted_at) VALUES ('p2', 'u1', 'db2', 'manage', 0)`
    )
    expect(sqlite.prepare("SELECT permission FROM user_database_permissions WHERE id = 'p2'").all()).toEqual([
      { permission: 'manage' },
    ])

    expect(() =>
      sqlite.exec(
        `INSERT INTO user_database_permissions (id, user_id, database_id, permission, granted_at) VALUES ('p3', 'u2', 'db1', 'superuser', 0)`
      )
    ).toThrow()
  })

  it('creates the two Spark config tables, prefix-aware, with the profile composite index', async () => {
    const { db, sqlite } = sqliteD1()
    const env = fakeEnv({ DB: db, TABLE_PREFIX: '' })
    await runMigrations(env)

    const columns = (table: string) =>
      (sqlite.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name)

    expect(columns('spark_config_profiles')).toEqual([
      'id',
      'user_id',
      'database_id',
      'name',
      'entries',
      'created_at',
      'updated_at',
    ])
    expect(columns('spark_instance_configs')).toEqual(['database_id', 'entries', 'jars', 'updated_by', 'updated_at'])

    const indexes = (
      sqlite
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'spark_config_profiles'")
        .all() as Array<{ name: string }>
    ).map((r) => r.name)
    expect(indexes).toContain('idx_spark_config_profiles_user_db')
  })
})

describe('schema_v8 (Livy batch job registrations)', () => {
  it('creates the livy_batches table, prefix-aware, with unique constraint and indexes', async () => {
    const { db, sqlite } = sqliteD1()
    const env = fakeEnv({ DB: db, TABLE_PREFIX: '' })
    await runMigrations(env)

    const columns = (table: string) =>
      (sqlite.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name)

    expect(columns('livy_batches')).toEqual([
      'id',
      'database_id',
      'batch_id',
      'user_id',
      'file',
      'class_name',
      'created_at',
      'status',
      'app_id',
      'log_body',
      'log_truncated',
      'log_archived_at',
    ])

    const indexes = (
      sqlite
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'livy_batches'")
        .all() as Array<{ name: string }>
    ).map((r) => r.name)
    expect(indexes).toContain('idx_livy_batches_user_db')
    expect(indexes).toContain('idx_livy_batches_created')
    expect(indexes).toContain('idx_livy_batches_active')

    // Seed prerequisite rows
    sqlite.exec(`
      INSERT INTO users (id, email, name, role, created_at, updated_at)
      VALUES ('u1', 'u1@example.com', 'U1', 'member', 0, 0);
      INSERT INTO d1_databases (id, name, binding_name, created_at)
      VALUES ('db1', 'one', 'spark:db1', 0);
      INSERT INTO livy_batches (id, database_id, batch_id, user_id, file, class_name, created_at)
      VALUES ('b1', 'db1', 101, 'u1', 'hdfs:///app.jar', 'org.example.Main', 1000);
    `)

    // Enforces unique constraint on (database_id, batch_id)
    expect(() =>
      sqlite.exec(`
        INSERT INTO livy_batches (id, database_id, batch_id, user_id, file, class_name, created_at)
        VALUES ('b2', 'db1', 101, 'u1', 'hdfs:///other.jar', NULL, 1001);
      `)
    ).toThrow()

    // Different batch_id on the same database succeeds when the earlier job is terminal — the
    // single-flight index (schema_v9) admits only one non-terminal row per database.
    sqlite.exec(`
      INSERT INTO livy_batches (id, database_id, batch_id, user_id, file, class_name, created_at, status)
      VALUES ('b2', 'db1', 102, 'u1', 'hdfs:///app.jar', NULL, 1002, 'success');
    `)
    expect(sqlite.prepare('SELECT COUNT(*) as n FROM livy_batches').all()).toEqual([{ n: 2 }])
  })
})

describe('schema_v9 (Livy single-flight gate)', () => {
  it('adds the status column and enforces one non-terminal row per database', async () => {
    const { db, sqlite } = sqliteD1()
    const env = fakeEnv({ DB: db, TABLE_PREFIX: '' })
    await runMigrations(env)

    const columns = (table: string) =>
      (sqlite.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name)
    expect(columns('livy_batches')).toContain('status')

    sqlite.exec(`
      INSERT INTO users (id, email, name, role, created_at, updated_at)
      VALUES ('u1', 'u1@example.com', 'U1', 'member', 0, 0);
      INSERT INTO d1_databases (id, name, binding_name, created_at)
      VALUES ('db1', 'one', 'spark:db1', 0);
      INSERT INTO livy_batches (id, database_id, batch_id, user_id, file, class_name, created_at)
      VALUES ('b1', 'db1', 101, 'u1', 'hdfs:///app.jar', NULL, 1000);
    `)

    // A second non-terminal row on the same database violates the partial unique index.
    expect(() =>
      sqlite.exec(`
        INSERT INTO livy_batches (id, database_id, batch_id, user_id, file, class_name, created_at)
        VALUES ('b2', 'db1', 102, 'u1', 'hdfs:///other.jar', NULL, 1001);
      `)
    ).toThrow(/unique/i)

    // Settling the first job to a terminal state frees the slot; another database is unaffected.
    sqlite.exec(`UPDATE livy_batches SET status = 'success' WHERE id = 'b1'`)
    sqlite.exec(`
      INSERT INTO livy_batches (id, database_id, batch_id, user_id, file, class_name, created_at)
      VALUES ('b2', 'db1', 102, 'u1', 'hdfs:///other.jar', NULL, 1001);
    `)
    sqlite.exec(`
      INSERT INTO d1_databases (id, name, binding_name, created_at)
      VALUES ('db2', 'two', 'spark:db2', 0);
      INSERT INTO livy_batches (id, database_id, batch_id, user_id, file, class_name, created_at)
      VALUES ('b3', 'db2', 201, 'u1', 'hdfs:///db2.jar', NULL, 1002);
    `)
    expect(sqlite.prepare('SELECT COUNT(*) as n FROM livy_batches').all()).toEqual([{ n: 3 }])
  })
})
