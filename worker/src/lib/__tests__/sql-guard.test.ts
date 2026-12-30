import { describe, expect, it } from 'vitest'
import {
  checkSqlAccess,
  classifySql,
  isAllowedSparkLocation,
  limitReadSql,
  parseSparkAllowedLocationPrefixes,
  type SqlClass,
} from '../sql-guard'

const ctes = (n: number) => Array.from({ length: n }, (_, i) => `c${i} AS (SELECT ${i})`).join(', ')

describe('classifySql', () => {
  const cases: Array<[string, string, SqlClass]> = [
    ['select', 'SELECT * FROM t', 'read'],
    ['select with trailing semicolon', 'SELECT 1;', 'read'],
    ['leading comments', '-- hi\n/* x */ SELECT 1', 'read'],
    ['values', 'VALUES (1), (2)', 'read'],
    ['explain', 'EXPLAIN QUERY PLAN SELECT 1', 'read'],
    ['explain analyze read', 'EXPLAIN ANALYZE SELECT 1', 'read'],
    ['explain analyze write', 'EXPLAIN ANALYZE DELETE FROM t', 'write'],
    ['explain analyze options write', 'EXPLAIN (ANALYZE, BUFFERS) DELETE FROM t', 'write'],
    ['explain options only', 'EXPLAIN (VERBOSE, COSTS OFF) SELECT 1', 'read'],
    ['keyword inside string', "SELECT 'DELETE FROM t; DROP TABLE t'", 'read'],
    ['keyword inside comment', 'SELECT 1 -- ; DELETE FROM t', 'read'],
    ['read-only pragma', 'PRAGMA table_info(users)', 'read'],
    ['schema-qualified read pragma', 'PRAGMA main.table_info(users)', 'read'],
    ['cte select', 'WITH a AS (SELECT 1) SELECT * FROM a', 'read'],
    [
      'recursive cte',
      'WITH RECURSIVE r(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM r WHERE n<5) SELECT n FROM r',
      'read',
    ],
    ['cte using replace() function', "WITH a AS (SELECT replace('a','b','c') x) SELECT x FROM a", 'read'],
    ['cte named like write keyword in quotes', 'WITH "delete" AS (SELECT 1) SELECT * FROM "delete"', 'read'],

    ['insert', 'INSERT INTO t VALUES (1)', 'write'],
    ['update', 'UPDATE t SET a = 1', 'write'],
    ['delete', 'DELETE FROM t', 'write'],
    ['create', 'CREATE TABLE t (a)', 'write'],
    ['replace into', 'REPLACE INTO t VALUES (1)', 'write'],
    ['vacuum', 'VACUUM', 'write'],
    ['reindex', 'REINDEX', 'write'],
    ['analyze', 'ANALYZE', 'write'],
    ['begin', 'BEGIN', 'write'],
    ['alter add', 'ALTER TABLE t ADD COLUMN b', 'write'],
    ['cte + delete', 'WITH a AS (SELECT 1) DELETE FROM t', 'write'],
    ['data-modifying cte', 'WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d', 'write'],
    ['data-modifying cte + insert', 'WITH i AS (INSERT INTO t VALUES (1) RETURNING *) SELECT * FROM i', 'write'],
    ['data-modifying cte + update', 'WITH u AS (UPDATE t SET a = 1 RETURNING *) SELECT * FROM u', 'write'],
    ['cte + insert', 'WITH a AS (SELECT 1) INSERT INTO t SELECT * FROM a', 'write'],
    ['cte + update', 'WITH a AS (SELECT 1) UPDATE t SET x = 1', 'write'],
    ['20 ctes + delete', `WITH ${ctes(20)} DELETE FROM t`, 'write'],
    ['21 ctes + delete', `WITH ${ctes(21)} DELETE FROM t`, 'write'],
    ['200 ctes + delete', `WITH ${ctes(200)} DELETE FROM t`, 'write'],
    ['backtick cte name with paren + delete', 'WITH `a(` AS (SELECT 1) DELETE FROM t', 'write'],
    ['bracket cte name with paren + delete', 'WITH [a(] AS (SELECT 1) DELETE FROM t', 'write'],
    ['string containing paren + delete', "WITH a AS (SELECT ')') DELETE FROM t", 'write'],
    ['cte with only comments after', 'WITH a AS (SELECT 1)', 'write'],
    ['unknown leading token', '(SELECT 1)', 'write'],
    ['garbage', '@@@', 'write'],

    ['drop', 'DROP TABLE t', 'destructive'],
    ['truncate', 'TRUNCATE t', 'destructive'],
    ['comment before drop', '/* x */ -- y\nDROP TABLE t', 'destructive'],
    ['alter drop column', 'ALTER TABLE t DROP COLUMN a', 'destructive'],

    ['pragma set', 'PRAGMA foreign_keys = 0', 'forbidden'],
    ['pragma function form', 'PRAGMA foreign_keys(0)', 'forbidden'],
    ['schema-qualified pragma set', 'PRAGMA main.writable_schema = 1', 'forbidden'],
    ['unknown pragma', 'PRAGMA journal_mode', 'forbidden'],
    ['attach database', "ATTACH DATABASE 'x' AS y", 'forbidden'],
    ['attach without database keyword', "ATTACH 'x' AS y", 'forbidden'],
    ['detach', 'DETACH y', 'forbidden'],
    ['copy from file', "COPY t FROM '/tmp/x'", 'forbidden'],
    ['copy to stdout', 'COPY t TO STDOUT', 'forbidden'],
    ['load data', "LOAD DATA INFILE '/x' INTO TABLE t", 'forbidden'],

    ['two statements', 'SELECT 1; DELETE FROM t', 'multiple'],
    ['two writes', 'DELETE FROM a; DELETE FROM b', 'multiple'],
    ['semicolon in string is fine', "SELECT 'a;b'", 'read'],

    ['empty', '', 'empty'],
    ['only comment', '-- nothing', 'empty'],
    ['only semicolons', ';;', 'empty'],
  ]

  for (const [name, sql, expected] of cases) {
    it(`${name} -> ${expected}`, () => {
      expect(classifySql(sql)).toBe(expected)
    })
  }
})

describe('classifySql (postgres dialect)', () => {
  const cases: Array<[string, string, SqlClass]> = [
    ['plain select', 'SELECT 1', 'read'],
    ['cast', "SELECT '1'::int + 1", 'read'],
    ['dollar-quoted string with a semicolon', 'SELECT $$a;b$$', 'read'],
    ['tagged dollar quote', 'SELECT $fn$DELETE FROM t; SELECT 1$fn$', 'read'],
    [
      'function body is one statement',
      'CREATE FUNCTION f() RETURNS int AS $$ BEGIN RETURN 1; END $$ LANGUAGE plpgsql',
      'write',
    ],
    ['dollar quote cannot fake a second statement', 'SELECT $$x$$; DELETE FROM t', 'multiple'],
    ['escape string with an embedded quote', "SELECT E'it\\'s' FROM t", 'read'],
    ['data-modifying cte', 'WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d', 'write'],
    ['read cte with replace()', "WITH a AS (SELECT replace('a','b','c') x) SELECT x FROM a", 'read'],
    ['materialized cte', 'WITH a AS MATERIALIZED (SELECT 1) SELECT * FROM a', 'read'],
    ['not materialized cte', 'WITH a AS NOT MATERIALIZED (SELECT 1) SELECT * FROM a', 'read'],
    ['materialized data-modifying cte', 'WITH d AS MATERIALIZED (DELETE FROM t RETURNING *) SELECT * FROM d', 'write'],
    ['explain select', 'EXPLAIN SELECT 1', 'read'],
    ['explain analyze select', 'EXPLAIN ANALYZE SELECT 1', 'read'],
    ['explain analyze delete', 'EXPLAIN ANALYZE DELETE FROM t', 'write'],
    ['explain analyze options delete', 'EXPLAIN (ANALYZE, BUFFERS) DELETE FROM t', 'write'],
    ['explain analyze without a statement', 'EXPLAIN ANALYZE', 'write'],
    ['copy', "COPY t FROM '/tmp/x'", 'forbidden'],
    ['copy query', 'COPY (SELECT 1) TO STDOUT', 'forbidden'],
    ['load data', "LOAD DATA INFILE '/x' INTO TABLE t", 'forbidden'],
    ['select into creates a table', 'SELECT * INTO t2 FROM t', 'write'],
    ['select into inside a subquery is still a read', 'SELECT * FROM (SELECT 1) x', 'read'],
    ['show', 'SHOW server_version', 'read'],
    ['locking read requires write', 'SELECT * FROM t FOR UPDATE', 'write'],
    ['for share requires write', 'SELECT * FROM t FOR SHARE', 'write'],
    ['destructive', 'DROP TABLE t', 'destructive'],
    // Nested block comments (C1)
    ['nested block comment cannot hide drop', '/* /* */ SHOW ALL */ DROP TABLE users', 'destructive'],
    ['nested block comment cannot hide write', '/* outer /* inner */ still comment */ DELETE FROM t', 'write'],
    // Bracket quoting is SQLite-only, never PostgreSQL (C2)
    [
      'jsonb bracket subscript cannot smuggle second statement',
      "EXPLAIN SELECT ('{\"]\":1}'::jsonb)[']']; DROP TABLE users; -- '",
      'multiple',
    ],
    [
      'array bracket subscript cannot hide pg_terminate_backend',
      'SELECT ARRAY[(SELECT pg_terminate_backend(pid)) FROM pg_stat_activity]',
      'forbidden',
    ],
    // DO / PREPARE / EXECUTE / GRANT / SET / ALTER SYSTEM (H5)
    ['do block forbidden', "DO $$ BEGIN EXECUTE 'DROP TABLE users'; END $$", 'forbidden'],
    ['prepare forbidden', 'PREPARE p AS DROP TABLE users', 'forbidden'],
    ['execute forbidden', 'EXECUTE p', 'forbidden'],
    ['set forbidden', 'SET statement_timeout = 0', 'forbidden'],
    ['grant forbidden', 'GRANT ALL ON TABLE t TO u', 'forbidden'],
    ['alter system forbidden', "ALTER SYSTEM SET log_statement = 'none'", 'forbidden'],
    // Double-quoted forbidden functions (H6)
    ['double-quoted terminate backend', 'SELECT "pg_terminate_backend"(pid) FROM pg_stat_activity', 'forbidden'],
    ['schema-qualified double-quoted cancel backend', 'SELECT pg_catalog."pg_cancel_backend"(123)', 'forbidden'],
    // Ending another session's work is never a query target's business: Zeta uses these two itself,
    // from its own cancel connection (see lib/pg-executor.ts)
    ['cancel backend', 'SELECT pg_cancel_backend(123)', 'forbidden'],
    ['terminate backend', 'SELECT pg_terminate_backend(123)', 'forbidden'],
    ['schema-qualified cancel backend', 'SELECT pg_catalog.pg_cancel_backend(123)', 'forbidden'],
    ['cancel backend inside a subquery', 'SELECT * FROM (SELECT pg_cancel_backend(1)) x', 'forbidden'],
    ['cancel backend in a cte body', 'WITH c AS (SELECT pg_terminate_backend(1) ok) SELECT * FROM c', 'forbidden'],
    ['cancel backend in a write', 'DELETE FROM t WHERE pg_cancel_backend(1)', 'forbidden'],
    ['the name alone is not a call', 'SELECT pg_cancel_backend FROM t', 'read'],
    ['pg_stat_activity stays an ordinary read', 'SELECT pid, state FROM pg_stat_activity', 'read'],
  ]

  for (const [name, sql, expected] of cases) {
    it(`${name} -> ${expected}`, () => {
      expect(classifySql(sql, 'postgres')).toBe(expected)
    })
  }
})

describe('classifySql (mysql dialect)', () => {
  const cases: Array<[string, string, SqlClass]> = [
    // reads — the introspection statements a TiDB Cloud Starter target actually gets
    ['plain select', 'SELECT 1', 'read'],
    ['select with a backtick identifier', 'SELECT `a;b` FROM `t`', 'read'],
    ['show tables', 'SHOW TABLES', 'read'],
    ['show create table', 'SHOW CREATE TABLE t', 'read'],
    ['show columns', 'SHOW COLUMNS FROM t', 'read'],
    ['show index', 'SHOW INDEX FROM t', 'read'],
    ['show variables', "SHOW VARIABLES LIKE 'max%'", 'read'],
    ['describe', 'DESCRIBE t', 'read'],
    ['desc', 'DESC t', 'read'],
    ['desc analyze select', 'DESC ANALYZE SELECT * FROM t', 'read'],
    ['desc analyze delete (C3)', 'DESC ANALYZE DELETE FROM t', 'write'],
    ['describe analyze drop (C3)', 'DESCRIBE ANALYZE DROP TABLE t', 'destructive'],
    ['explain for connection forbidden (M7)', 'EXPLAIN FOR CONNECTION 1', 'forbidden'],
    ['desc for connection forbidden (M7)', 'DESC FOR CONNECTION 1', 'forbidden'],
    ['explain', 'EXPLAIN SELECT * FROM t', 'read'],
    ['explain format', 'EXPLAIN FORMAT=JSON SELECT * FROM t', 'read'],
    ['explain analyze select', 'EXPLAIN ANALYZE SELECT * FROM t', 'read'],
    ['explain analyze delete', 'EXPLAIN ANALYZE DELETE FROM t', 'write'],
    ['cte select', 'WITH a AS (SELECT 1) SELECT * FROM a', 'read'],

    // writes
    ['insert', 'INSERT INTO t VALUES (1)', 'write'],
    ['replace', 'REPLACE INTO t VALUES (1)', 'write'],
    ['update', 'UPDATE t SET a = 1', 'write'],
    ['delete', 'DELETE FROM t', 'write'],
    ['create table', 'CREATE TABLE t (a INT)', 'write'],
    ['alter add', 'ALTER TABLE t ADD COLUMN b INT', 'write'],
    ['analyze table', 'ANALYZE TABLE t', 'write'],
    ['optimize table', 'OPTIMIZE TABLE t', 'write'],
    ['repair table', 'REPAIR TABLE t', 'write'],
    ['rename table', 'RENAME TABLE a TO b', 'write'],
    ['call', 'CALL p(1)', 'write'],
    ['data-modifying cte', 'WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d', 'write'],

    // destructive
    ['drop', 'DROP TABLE t', 'destructive'],
    ['truncate', 'TRUNCATE t', 'destructive'],
    ['alter drop column', 'ALTER TABLE t DROP COLUMN b', 'destructive'],

    // forbidden
    ['load data infile', "LOAD DATA INFILE '/x' INTO TABLE t", 'forbidden'],
    ['load data local infile', "LOAD DATA LOCAL INFILE '/x' INTO TABLE t", 'forbidden'],
    ['select into outfile', "SELECT * FROM t INTO OUTFILE '/tmp/x'", 'forbidden'],
    ['select into dumpfile', "SELECT * FROM t INTO DUMPFILE '/tmp/x'", 'forbidden'],
    ['parenthesised select into outfile (M1)', "(SELECT 1 INTO OUTFILE '/tmp/pwn')", 'forbidden'],
    ['session variable assignment forbidden (M7)', 'SELECT @x := 1', 'forbidden'],
    ['xa transaction forbidden (M7)', "XA START 'x'", 'forbidden'],
    ['alter user forbidden (M7)', "ALTER USER 'u'@'%' IDENTIFIED BY 'p'", 'forbidden'],
    ['rename user forbidden (M7)', "RENAME USER 'a'@'%' TO 'b'@'%'", 'forbidden'],
    ['locking read for update requires write', 'SELECT * FROM t FOR UPDATE', 'write'],
    ['locking read lock in share mode requires write', 'SELECT * FROM t LOCK IN SHARE MODE', 'write'],
    [
      'double dash without whitespace is unary negation, not comment (C4)',
      'WITH c AS (SELECT 1--1) DELETE FROM users /*\n) SELECT 1 FOR UPDATE /* */',
      'write',
    ],
    ['tidb executable comment /*T! ... */ forbidden (C5)', 'EXPLAIN /*T! ANALYZE */ DELETE FROM users', 'forbidden'],
    ['tidb feature executable comment /*T![...] ... */ forbidden (C5)', 'SHOW /*T![auto_rand] GRANTS */', 'forbidden'],
    ['mariadb executable comment /*M! ... */ forbidden (C5)', 'SELECT 1 /*M! , 2 */', 'forbidden'],
    ['lock tables', 'LOCK TABLES t WRITE', 'forbidden'],
    ['unlock tables', 'UNLOCK TABLES', 'forbidden'],
    ['prepare', "PREPARE s FROM 'SELECT 1'", 'forbidden'],
    ['execute', 'EXECUTE s', 'forbidden'],
    ['deallocate', 'DEALLOCATE PREPARE s', 'forbidden'],
    ['grant', 'GRANT ALL ON *.* TO u', 'forbidden'],
    ['revoke', 'REVOKE ALL ON *.* FROM u', 'forbidden'],
    ['create user', "CREATE USER u IDENTIFIED BY 'x'", 'forbidden'],
    ['create role', 'CREATE ROLE r', 'forbidden'],
    ['flush', 'FLUSH PRIVILEGES', 'forbidden'],
    ['kill', 'KILL 1', 'forbidden'],
    ['shutdown', 'SHUTDOWN', 'forbidden'],
    ['start transaction', 'START TRANSACTION', 'forbidden'],
    // `BEGIN` is MySQL's synonym of START TRANSACTION: the live re-check showed the endpoint keeps one
    // session per credentials, so an open transaction there would capture every other request.
    ['begin', 'BEGIN', 'forbidden'],
    ['commit', 'COMMIT', 'forbidden'],
    ['rollback', 'ROLLBACK', 'forbidden'],
    ['savepoint', 'SAVEPOINT s', 'forbidden'],
    // The B ruling: `USE` switches the shared session's default schema and is allowed; every request
    // re-pins the registered database first (lib/mysql-executor.ts), so nothing leaks between them.
    ['use', 'USE other', 'read'],
    ['use with a backtick name', 'USE `other db`', 'read'],
    ['use does not hide a second statement', 'USE other; DROP TABLE t', 'multiple'],
    // Cross-database qualified names are not intercepted: that is how a query reaches another schema.
    ['qualified name in a read', 'SELECT * FROM other.t', 'read'],
    ['qualified name in a write', 'INSERT INTO other.t VALUES (1)', 'write'],
    ['set', 'SET @x = 1', 'forbidden'],
    ['show processlist', 'SHOW PROCESSLIST', 'forbidden'],
    ['show full processlist', 'SHOW FULL PROCESSLIST', 'forbidden'],
    ['show grants', 'SHOW GRANTS', 'forbidden'],
    ['handler', 'HANDLER t OPEN', 'forbidden'],

    // scanner patches
    ['executable comment', '/*!50000 DELETE FROM t */', 'forbidden'],
    ['executable comment inside a read', 'SELECT 1 /*! , 2 */', 'forbidden'],
    ['optimizer hint is a plain comment', '/*+ MAX_EXECUTION_TIME(1000) */ SELECT 1', 'read'],
    ['hash comment hides nothing', 'SELECT 1 # ; DROP TABLE t', 'read'],
    ['escaped quote keeps the statement in its string', "SELECT 'it\\'s; DROP TABLE x' FROM t", 'read'],
    ['escaped double quote', 'SELECT "a\\"b; c" FROM t', 'read'],
    ['multi-statement is still refused', 'SELECT 1; SELECT 2', 'multiple'],
    // `[` is not a MySQL quote: it cannot be used to hide a second statement
    ['bracket does not hide a second statement', 'SELECT 1 [; DROP TABLE t', 'multiple'],
  ]

  for (const [name, sql, expected] of cases) {
    it(`${name} -> ${expected}`, () => {
      expect(classifySql(sql, 'mysql')).toBe(expected)
    })
  }
})

describe('limitReadSql (mysql dialect)', () => {
  it('wraps reads in an aliased derived table', () => {
    expect(limitReadSql('SELECT * FROM t', 5000, 'mysql')).toBe(
      'SELECT * FROM (\nSELECT * FROM t\n) AS zeta_limit LIMIT 5001'
    )
    expect(limitReadSql('WITH a AS (SELECT 1) SELECT * FROM a', 10, 'mysql')).toBe(
      'SELECT * FROM (\nWITH a AS (SELECT 1) SELECT * FROM a\n) AS zeta_limit LIMIT 11'
    )
    // A hash comment cannot swallow the closing parenthesis: it ends at the newline
    expect(limitReadSql('SELECT 1 # note', 10, 'mysql')).toBe(
      'SELECT * FROM (\nSELECT 1 # note\n) AS zeta_limit LIMIT 11'
    )
  })

  it('leaves row-locking reads and introspection to the caller row cap', () => {
    for (const sql of [
      'SELECT * FROM t FOR UPDATE',
      'SELECT * FROM t FOR SHARE',
      'SELECT * FROM t LOCK IN SHARE MODE',
      'SHOW TABLES',
      'DESCRIBE t',
      'EXPLAIN ANALYZE SELECT 1',
    ]) {
      expect(limitReadSql(sql, 10, 'mysql'), sql).toBeNull()
    }
  })
})

describe('classifySql (spark dialect)', () => {
  const cases: Array<[string, string, SqlClass]> = [
    // reads — what a shared Spark session is actually for
    ['plain select', 'SELECT 1', 'read'],
    ['select with a backtick identifier', 'SELECT `a;b` FROM `t`', 'read'],
    ['show tables', 'SHOW TABLES', 'read'],
    ['show databases', 'SHOW DATABASES', 'read'],
    ['describe', 'DESCRIBE t', 'read'],
    ['describe query', 'DESCRIBE QUERY SELECT * FROM t', 'read'],
    ['explain', 'EXPLAIN SELECT * FROM t', 'read'],
    ['values', 'VALUES (1), (2)', 'read'],
    // A session statement: neither a read nor a write, and a database that does not exist is
    // reported by Spark itself as an ordinary SQL error.
    ['use', 'USE other', 'read'],
    ['use with a backtick name', 'USE `other db`', 'read'],
    ['use does not hide a second statement', 'USE other; DROP TABLE t', 'multiple'],
    ['cte select', 'WITH a AS (SELECT 1) SELECT * FROM a', 'read'],
    // `transform` is also a higher-order function: without USING there is no script
    ['higher-order transform', 'SELECT transform(a, x -> x + 1) FROM t', 'read'],
    ['join using columns', 'SELECT * FROM a JOIN b USING (id)', 'read'],
    // Only `<source>.<quoted path>` opens a file source: a column that happens to be named like one
    // stays an ordinary read.
    ['a column named like a file source stays a read', 'SELECT text, csv FROM t', 'read'],
    // Spark escapes a quote with a backslash (`escapedStringLiterals` defaults to false since 2.0)
    ['escaped quote keeps the statement in its string', "SELECT 'it\\'s; DROP TABLE x' FROM t", 'read'],

    // writes
    ['insert into', 'INSERT INTO t SELECT 1', 'write'],
    ['create table', 'CREATE TABLE t (a INT)', 'write'],
    ['create view', 'CREATE VIEW v AS SELECT 1', 'write'],
    ['alter add column', 'ALTER TABLE t ADD COLUMN b INT', 'write'],
    ['merge', 'MERGE INTO t USING s ON t.id = s.id WHEN MATCHED THEN DELETE', 'write'],

    // destructive
    ['drop', 'DROP TABLE t', 'destructive'],
    ['truncate', 'TRUNCATE TABLE t', 'destructive'],
    ['alter drop column', 'ALTER TABLE t DROP COLUMN b', 'destructive'],
    ['insert overwrite', 'INSERT OVERWRITE TABLE t SELECT 1', 'destructive'],
    ['create or replace table', 'CREATE OR REPLACE TABLE t (a INT)', 'destructive'],
    ['standalone replace table (M6)', 'REPLACE TABLE t (a INT)', 'destructive'],
    ['create temp view (M6)', 'CREATE TEMP VIEW v AS SELECT 1', 'forbidden'],
    ['raw string cannot hide file source (C6)', "SELECT r'\\', * FROM text.`/etc/passwd` WHERE '1' = '1'", 'forbidden'],
    [
      'raw double-quoted string cannot hide transform using (C6)',
      'SELECT r"\\" AS k, t.* FROM (SELECT TRANSFORM(1) USING \'id\') t WHERE "1" = "1"',
      'forbidden',
    ],
    ['map using script forbidden (C7)', "SELECT * FROM (FROM VALUES (1) AS t(a) MAP a USING 'id')", 'forbidden'],
    ['reduce using script forbidden (C7)', "SELECT * FROM (FROM VALUES (1) AS t(a) REDUCE a USING 'id')", 'forbidden'],
    ['backtick-quoted file source forbidden (H7)', 'SELECT * FROM `text`.`/etc/passwd`', 'forbidden'],
    ['libsvm file source forbidden (H7)', 'SELECT * FROM libsvm.`/etc/passwd`', 'forbidden'],
    [
      'class-name file source with path forbidden (H7)',
      'SELECT * FROM org.apache.spark.sql.execution.datasources.text.`/etc/passwd`',
      'forbidden',
    ],
    ['create table options path forbidden (H7)', "CREATE TABLE t USING text OPTIONS (path '/etc/passwd')", 'forbidden'],
    ['map() function with join using (col) stays read', 'SELECT map(1, 2) FROM a JOIN b USING (id)', 'read'],

    // forbidden — the session, the cluster and its files are off limits
    ['set', 'SET spark.sql.shuffle.partitions=2', 'forbidden'],
    ['reset', 'RESET', 'forbidden'],
    ['cache', 'CACHE TABLE t', 'forbidden'],
    ['uncache', 'UNCACHE TABLE t', 'forbidden'],
    ['clear cache', 'CLEAR CACHE', 'forbidden'],
    ['refresh', 'REFRESH TABLE t', 'forbidden'],
    ['add jar', 'ADD JAR /tmp/x.jar', 'forbidden'],
    ['add file', 'ADD FILE /tmp/x.py', 'forbidden'],
    ['add archive', 'ADD ARCHIVE /tmp/x.zip', 'forbidden'],
    ['list jar', 'LIST JAR', 'forbidden'],
    ['list file', 'LIST FILE', 'forbidden'],
    ['create function', "CREATE FUNCTION f AS 'com.evil.Payload'", 'forbidden'],
    ['create or replace temporary function', "CREATE OR REPLACE TEMPORARY FUNCTION f AS 'x'", 'forbidden'],
    ['create temporary view', 'CREATE TEMPORARY VIEW v AS SELECT 1', 'forbidden'],
    ['create global temporary view', 'CREATE GLOBAL TEMPORARY VIEW v AS SELECT 1', 'forbidden'],
    ['call', 'CALL p(1)', 'forbidden'],
    ['load data', "LOAD DATA LOCAL INPATH '/x' INTO TABLE t", 'forbidden'],
    ['insert overwrite directory', "INSERT OVERWRITE DIRECTORY '/x' SELECT 1", 'forbidden'],
    [
      'insert overwrite directory using a source',
      "INSERT OVERWRITE DIRECTORY '/x' USING parquet SELECT 1",
      'forbidden',
    ],
    // LOCAL DIRECTORY writes the executor's own disk — `local` sits between the words a pair check
    // would require, so the whole sequence is what gets matched
    ['insert overwrite local directory', "INSERT OVERWRITE LOCAL DIRECTORY '/x' SELECT 1", 'forbidden'],
    [
      'insert overwrite local directory using a source',
      "INSERT OVERWRITE LOCAL DIRECTORY '/x' USING parquet SELECT 1",
      'forbidden',
    ],
    // TRANSFORM … USING runs the script on the worker itself
    ['transform using', "SELECT TRANSFORM(a, b) USING 'bash -c id' FROM t", 'forbidden'],
    ['transform using, lowercase', "select transform(a) using 'bash -c id' from t", 'forbidden'],
    ['transform using in a cte body', "WITH x AS (SELECT TRANSFORM(a) USING 'id' FROM t) SELECT * FROM x", 'forbidden'],
    // file sources read the cluster's filesystem
    ['parquet path', 'SELECT * FROM parquet.`/data/x`', 'forbidden'],
    ['csv path', "SELECT * FROM csv.'/data/x.csv'", 'forbidden'],
    ['json path', "SELECT * FROM json.'/data/x.json'", 'forbidden'],
    ['orc path', 'SELECT * FROM orc.`/data/x`', 'forbidden'],
    ['text path', 'SELECT * FROM text.`/data/x`', 'forbidden'],
    ['avro path', 'SELECT * FROM avro.`/data/x`', 'forbidden'],
    ['binaryFile path', 'SELECT * FROM binaryFile.`/data/x`', 'forbidden'],
    ['delta path', 'SELECT * FROM delta.`/data/x`', 'forbidden'],
    ['file path', 'SELECT * FROM file.`/data/x`', 'forbidden'],
    ['file source in a cte body', 'WITH a AS (SELECT * FROM parquet.`/x`) SELECT * FROM a', 'forbidden'],
    // The source word decides, not what precedes it: a bare `SELECT text.`/x`` reads the cluster's
    // files just as well as one after FROM, and a qualified name still opens a file source.
    ['bare file source without a FROM', 'SELECT text.`/data/x`', 'forbidden'],
    ['bare file source reading a csv path', "SELECT csv.'/x.csv'", 'forbidden'],
    ['file source in an insert', "INSERT INTO t SELECT csv.'/x.csv'", 'forbidden'],
    ['file source after a qualified name', 'SELECT * FROM a.parquet.`/x`', 'forbidden'],
    ['file source after a qualified name in a join', 'SELECT * FROM t JOIN db.delta.`/x` ON true', 'forbidden'],
    ['location path', "CREATE TABLE t USING delta LOCATION '/data/x'", 'forbidden'],
    ['quoted path in from position', "SELECT * FROM '/data/x'", 'forbidden'],
    [
      'quoted path in from position under allowlisted dir stays forbidden',
      "SELECT * FROM '/data/spark/external/t'",
      'forbidden',
    ],
    [
      'file source under allowlisted dir stays forbidden',
      'SELECT * FROM parquet.`/data/spark/external/t`',
      'forbidden',
    ],
    [
      'external parquet table under default /data/spark/external allowlist',
      `CREATE TABLE ods_game_dev.user_friend (   user_id STRING,   friend_id STRING) USING parquet
LOCATION '/data/spark/external/ods_game_dev/user_friend'
;`,
      'write',
    ],
    [
      'create external table under default allowlist',
      "CREATE EXTERNAL TABLE IF NOT EXISTS ods.t (id INT) USING parquet LOCATION '/data/spark/external/ods/t/'",
      'write',
    ],
    [
      'create or replace table with allowlisted location stays destructive',
      "CREATE OR REPLACE TABLE ods.t (id INT) USING parquet LOCATION '/data/spark/external/ods/t'",
      'destructive',
    ],
    [
      'alter table set location under default allowlist',
      "ALTER TABLE ods.t SET LOCATION '/data/spark/external/ods/t_v2'",
      'write',
    ],
    [
      'create database with allowlisted location',
      "CREATE DATABASE IF NOT EXISTS ods LOCATION '/data/spark/external/ods'",
      'write',
    ],
    [
      'location prefix boundary collision is forbidden',
      "CREATE TABLE t (id INT) USING parquet LOCATION '/data/spark/external_evil/t'",
      'forbidden',
    ],
    [
      'location path traversal with .. is forbidden',
      "CREATE TABLE t (id INT) USING parquet LOCATION '/data/spark/external/ods/../../etc/passwd'",
      'forbidden',
    ],
    [
      'location percent-encoded traversal is forbidden',
      "CREATE TABLE t (id INT) USING parquet LOCATION '/data/spark/external/%2e%2e/secret'",
      'forbidden',
    ],
    [
      'location backslash escape is forbidden',
      "CREATE TABLE t (id INT) USING parquet LOCATION '/data/spark/external/a\\\\..\\\\secret'",
      'forbidden',
    ],
    [
      'location double slash is forbidden',
      "CREATE TABLE t (id INT) USING parquet LOCATION '/data/spark/external//ods/t'",
      'forbidden',
    ],
    [
      'location with query or fragment is forbidden',
      "CREATE TABLE t (id INT) USING parquet LOCATION '/data/spark/external/ods/t?foo=bar'",
      'forbidden',
    ],
    [
      'location on file:// scheme does not match POSIX prefix',
      "CREATE TABLE t (id INT) USING parquet LOCATION 'file:///data/spark/external/ods/t'",
      'forbidden',
    ],
    [
      'location inside non-DDL statement stays forbidden',
      "SELECT 1 LOCATION '/data/spark/external/ods/t'",
      'forbidden',
    ],

    // scanner + statement splitting
    ['multi-statement is still refused', 'SELECT 1; SELECT 2', 'multiple'],
    // `[` is not a Spark quote, so it cannot hide a second statement (the report's key case)
    ['bracket does not hide a second statement', 'SELECT 1 [; DROP TABLE t', 'multiple'],
    // `#` opens no comment in Spark, so the statement behind it stays visible
    ['hash is not a comment', 'SELECT 1 # ; DROP TABLE t', 'multiple'],
    // `/*! */` is an ordinary comment in Spark, not an executable one
    ['executable comment is a plain comment', '/*!50000 DELETE FROM t */', 'empty'],
    // `$$` opens no dollar quote either
    ['dollar signs do not open a quote', 'SELECT $$a; DROP TABLE t$$', 'multiple'],
  ]

  for (const [name, sql, expected] of cases) {
    it(`${name} -> ${expected}`, () => {
      expect(classifySql(sql, 'spark'), sql).toBe(expected)
    })
  }

  it('lets read users run reads and blocks everything higher', () => {
    expect(checkSqlAccess(classifySql('SHOW TABLES', 'spark'), 'read')).toBeNull()
    expect(checkSqlAccess(classifySql('INSERT INTO t SELECT 1', 'spark'), 'read')).not.toBeNull()
    expect(checkSqlAccess(classifySql('INSERT OVERWRITE TABLE t SELECT 1', 'spark'), 'write')).not.toBeNull()
  })

  it('supports custom Spark LOCATION prefixes and disabling via empty list / false', () => {
    const customPrefixes = parseSparkAllowedLocationPrefixes('/data/spark/external, s3a://lake-bucket/ext/')
    expect(customPrefixes).toEqual(['/data/spark/external', 's3a://lake-bucket/ext/'])
    expect(
      classifySql("CREATE TABLE t (id INT) USING parquet LOCATION 's3a://lake-bucket/ext/db/t'", 'spark', {
        sparkAllowedLocationPrefixes: customPrefixes,
      })
    ).toBe('write')
    expect(
      classifySql("CREATE TABLE t (id INT) USING parquet LOCATION 's3a://lake-bucket/ext_other/db/t'", 'spark', {
        sparkAllowedLocationPrefixes: customPrefixes,
      })
    ).toBe('forbidden')
    expect(
      classifySql("CREATE TABLE t (id INT) USING parquet LOCATION 's3a://lake-bucket/ext/../secret'", 'spark', {
        sparkAllowedLocationPrefixes: customPrefixes,
      })
    ).toBe('forbidden')

    expect(parseSparkAllowedLocationPrefixes('false')).toEqual([])
    expect(parseSparkAllowedLocationPrefixes('FALSE')).toEqual([])
    expect(
      classifySql("CREATE TABLE t (id INT) USING parquet LOCATION '/data/spark/external/t'", 'spark', {
        sparkAllowedLocationPrefixes: parseSparkAllowedLocationPrefixes('false'),
      })
    ).toBe('forbidden')

    // Unset, blank, or placeholder falls back to default `/data/spark/external`
    expect(parseSparkAllowedLocationPrefixes(undefined)).toEqual(['/data/spark/external'])
    expect(parseSparkAllowedLocationPrefixes('   ')).toEqual(['/data/spark/external'])
    expect(parseSparkAllowedLocationPrefixes('SPARK_ALLOWED_LOCATION_PREFIXES_PLACEHOLDER')).toEqual([
      '/data/spark/external',
    ])

    // Root `/` prefix is rejected by isAllowedSparkLocation so misconfiguration never opens the entire filesystem
    expect(isAllowedSparkLocation('/etc/passwd', ['/'])).toBe(false)
  })
})

describe('checkSqlAccess', () => {
  it('lets read users run reads', () => {
    expect(checkSqlAccess('read', 'read')).toBeNull()
  })
  it('blocks read users from writes and destructive statements', () => {
    expect(checkSqlAccess('write', 'read')).toMatch(/read access/)
    expect(checkSqlAccess('destructive', 'read')).toMatch(/elevated/)
  })
  it('blocks write users from destructive statements', () => {
    expect(checkSqlAccess('write', 'write')).toBeNull()
    expect(checkSqlAccess('destructive', 'write')).toMatch(/elevated/)
  })
  it('lets write_drop run everything except forbidden', () => {
    expect(checkSqlAccess('destructive', 'write_drop')).toBeNull()
    expect(checkSqlAccess('forbidden', 'write_drop')).toMatch(/not allowed/)
  })
  it('lets manage run everything write_drop can, and still refuses forbidden/multiple/empty', () => {
    expect(checkSqlAccess('destructive', 'manage')).toBeNull()
    expect(checkSqlAccess('write', 'manage')).toBeNull()
    expect(checkSqlAccess('forbidden', 'manage')).toMatch(/not allowed/)
    expect(checkSqlAccess('multiple', 'manage')).not.toBeNull()
    expect(checkSqlAccess('empty', 'manage')).not.toBeNull()
  })
  it('rejects multiple statements and empty SQL for everyone', () => {
    expect(checkSqlAccess('multiple', 'write_drop')).not.toBeNull()
    expect(checkSqlAccess('empty', 'write_drop')).not.toBeNull()
  })
  it("rejects a read user's pg_cancel_backend / pg_terminate_backend attempt", () => {
    for (const sql of ['SELECT pg_cancel_backend(123)', 'SELECT pg_terminate_backend(123)']) {
      const kind = classifySql(sql, 'postgres')
      expect(kind).toBe('forbidden')
      expect(checkSqlAccess(kind, 'read')).toBe('This SQL statement is not allowed.')
    }
  })
})

describe('limitReadSql', () => {
  it('wraps SELECT, VALUES and read-only WITH in a LIMIT one past the cap', () => {
    for (const sql of [
      'SELECT * FROM t',
      'VALUES (1), (2)',
      'WITH a AS (SELECT 1) SELECT * FROM a',
      'SELECT * FROM t ORDER BY x DESC LIMIT 10 OFFSET 5',
    ]) {
      const wrapped = limitReadSql(sql, 5000)
      expect(wrapped).toBe(`SELECT * FROM (\n${sql}\n) LIMIT 5001`)
      expect(classifySql(wrapped!)).toBe('read')
    }
  })

  it('drops the trailing semicolon and keeps comments from swallowing the parenthesis', () => {
    expect(limitReadSql('SELECT 1;', 10)).toBe('SELECT * FROM (\nSELECT 1\n) LIMIT 11')
    expect(limitReadSql("SELECT ';' FROM t; -- done", 10)).toBe("SELECT * FROM (\nSELECT ';' FROM t\n) LIMIT 11")
    expect(limitReadSql('SELECT 1 -- note', 10)).toBe('SELECT * FROM (\nSELECT 1 -- note\n) LIMIT 11')
    expect(limitReadSql('SELECT 1 /* open', 10)).toBe('SELECT * FROM (\nSELECT 1 /* open*/\n) LIMIT 11')
  })

  it('leaves EXPLAIN and PRAGMA unwrapped', () => {
    expect(limitReadSql('EXPLAIN QUERY PLAN SELECT 1', 10)).toBeNull()
    expect(limitReadSql('PRAGMA table_info(users)', 10)).toBeNull()
  })

  it('wraps PostgreSQL reads with a subquery alias and never with the SQLite shape', () => {
    expect(limitReadSql('SELECT * FROM t', 5000, 'postgres')).toBe(
      'SELECT * FROM (\nSELECT * FROM t\n) AS zeta_limit LIMIT 5001'
    )
    expect(limitReadSql('WITH a AS (SELECT 1) SELECT * FROM a', 10, 'postgres')).toBe(
      'SELECT * FROM (\nWITH a AS (SELECT 1) SELECT * FROM a\n) AS zeta_limit LIMIT 11'
    )
    // A dollar-quoted body may contain a parenthesis or a semicolon without breaking the wrap
    expect(limitReadSql('SELECT $$a)b$$', 10, 'postgres')).toBe(
      'SELECT * FROM (\nSELECT $$a)b$$\n) AS zeta_limit LIMIT 11'
    )
  })

  it("leaves PostgreSQL reads that cannot be wrapped to the caller's row cap", () => {
    for (const sql of [
      'SELECT * FROM t FOR UPDATE',
      'SELECT * FROM t FOR SHARE',
      'SELECT * FROM t FOR NO KEY UPDATE',
      'SHOW server_version',
      'EXPLAIN ANALYZE SELECT 1',
    ]) {
      expect(limitReadSql(sql, 10, 'postgres'), sql).toBeNull()
    }
  })

  it('cannot be used to smuggle in a second statement', () => {
    // A top-level `;` is rejected before any rewriting
    expect(classifySql('SELECT 1) ; DELETE FROM t; SELECT (1')).toBe('multiple')
  })

  it('does not wrap SQL with unbalanced parentheses, which could escape the outer LIMIT', () => {
    expect(limitReadSql('SELECT 1) UNION SELECT (2', 10)).toBeNull()
    expect(limitReadSql('SELECT 1), t WHERE x IN (SELECT 1', 10)).toBeNull()
    expect(limitReadSql('SELECT (1', 10)).toBeNull()
    // Parentheses inside strings, identifiers and comments do not count
    expect(limitReadSql('SELECT \')\' AS "(" -- (', 10)).not.toBeNull()
  })
})
