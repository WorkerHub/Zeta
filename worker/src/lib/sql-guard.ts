export type SqlClass = 'read' | 'write' | 'destructive' | 'forbidden' | 'multiple' | 'empty'
export type Permission = 'read' | 'write' | 'write_drop' | 'manage'
export type SqlDialect = 'sqlite' | 'postgres' | 'mysql' | 'spark'

// The permission ladder: read < write < write_drop < manage. `manage` is a strict superset of
// `write_drop` for statement access (see checkSqlAccess below); the extra instance-config
// capability it grants (§6) is enforced in its own routes, not here.
const PERMISSION_RANK: Record<Permission, number> = { read: 0, write: 1, write_drop: 2, manage: 3 }

export function permissionRank(p: Permission): number {
  return PERMISSION_RANK[p]
}

export interface Token {
  type: 'word' | 'quoted' | 'punct'
  value: string
  start: number // offset in the source SQL
  end: number // offset just past the token in the source SQL
}

// PostgreSQL dollar-quoted string: $$…$$ or $tag$…$tag$. Sticky so the scan stays linear.
const DOLLAR_QUOTE = /\$(?:[A-Za-z_\u0080-\uffff][A-Za-z0-9_\u0080-\uffff]*)?\$/y

// The offset just past the closing delimiter of a dollar-quoted string starting at `start`, or
// null when this `$` does not open one (e.g. the `$1` of a positional parameter, `$` inside an
// identifier). The tag is an optional identifier that may not start with a digit.
function dollarQuoteEnd(sql: string, start: number): number | null {
  DOLLAR_QUOTE.lastIndex = start
  const match = DOLLAR_QUOTE.exec(sql)
  if (!match) return null
  const end = sql.indexOf(match[0], start + match[0].length)
  return end === -1 ? sql.length : end + match[0].length
}

// Comments are dropped and quoted strings/identifiers become opaque tokens, so
// keywords or parentheses hidden inside them can never influence classification.
// `openComment` reports a trailing /* comment that is never closed (SQLite lets it run to the end).
//
// In the postgres dialect the two string forms SQLite does not have are opaque as well, otherwise
// their contents (a `;`, a keyword, a `)`) would leak into the token stream:
//   * dollar-quoted bodies ($$…$$, $tag$…$tag$) — function bodies and quoted SQL text,
//   * E'…' escape strings — backslash escapes make a doubled quote the wrong terminator.
//
// The mysql dialect differs in three places, all of them in the dangerous direction (we would treat
// as a comment/inside-a-string what the server executes as SQL):
//   * `/*! … */` is an executable comment — it is reported as `executableComment`, never dropped,
//   * `#` starts a comment that runs to the end of the line,
//   * backslash escapes inside '…' and "…" (MySQL's default sql_mode), so \' does not close the string.
//
// The spark dialect keeps MySQL's backslash escapes (Spark's `escapedStringLiterals` has defaulted to
// false since 2.0, so \' does not close a string there either) but none of MySQL's comment forms, and
// it has no bracket quoting: `[` is an ordinary character, so it must stay visible to the tokenizer
// — otherwise an unterminated `[` could hide a `;` from the multi-statement check.
function scan(
  sql: string,
  dialect: SqlDialect
): { tokens: Token[]; openComment: boolean; openCommentDepth: number; executableComment: boolean } {
  const tokens: Token[] = []
  let openCommentDepth = 0
  let executableComment = false
  const n = sql.length
  let i = 0
  while (i < n) {
    const ch = sql[i]!
    const start = i
    // Only `$` can open a dollar-quoted string; the lookup runs once per token.
    const dollarEnd = dialect === 'postgres' && ch === '$' ? dollarQuoteEnd(sql, i) : null
    if (dollarEnd !== null) {
      i = dollarEnd
      tokens.push({ type: 'quoted', value: '', start, end: i })
    } else if (/\s/.test(ch)) {
      i++
    } else if (
      ch === '-' &&
      sql[i + 1] === '-' &&
      (dialect !== 'mysql' || i + 2 >= n || sql.charCodeAt(i + 2) <= 0x20 || /\s/.test(sql[i + 2]!))
    ) {
      // MySQL/TiDB only treat `--` as a line comment when followed by whitespace/control or EOF;
      // `--1` is unary negation `-(-1)` and must stay visible as punctuation tokens.
      while (i < n && sql[i] !== '\n') i++
    } else if (dialect === 'mysql' && ch === '#') {
      while (i < n && sql[i] !== '\n') i++
    } else if (ch === '/' && sql[i + 1] === '*') {
      // MySQL executes `/*! … */`, TiDB executes `/*T! … */`, MariaDB executes `/*M! … */`;
      // `/*+ … */` is a plain optimizer hint and is dropped.
      if (dialect === 'mysql' && (sql[i + 2] === '!' || (/[A-Za-z]/.test(sql[i + 2] ?? '') && sql[i + 3] === '!'))) {
        executableComment = true
      }
      if (dialect === 'postgres') {
        // PostgreSQL implements SQL-standard nested block comments (`/* /* */ still comment */`).
        let depth = 1
        i += 2
        while (i < n && depth > 0) {
          if (sql[i] === '/' && sql[i + 1] === '*') {
            depth++
            i += 2
          } else if (sql[i] === '*' && sql[i + 1] === '/') {
            depth--
            i += 2
          } else {
            i++
          }
        }
        if (depth > 0) openCommentDepth = depth
      } else {
        const end = sql.indexOf('*/', i + 2)
        if (end === -1) openCommentDepth = 1
        i = end === -1 ? n : end + 2
      }
    } else if (dialect === 'spark' && (ch === 'r' || ch === 'R') && (sql[i + 1] === "'" || sql[i + 1] === '"')) {
      // Spark raw string literals (`r'…'`, `R"…"`): backslashes are literal and never escape the closing quote.
      const quote = sql[i + 1]!
      i += 2
      while (i < n && sql[i] !== quote) i++
      if (i < n) i++
      tokens.push({ type: 'quoted', value: '', start, end: i })
    } else if ((dialect === 'mysql' || dialect === 'spark') && ch !== '`' && (ch === "'" || ch === '"')) {
      i++
      while (i < n) {
        if (sql[i] === '\\') {
          i += 2
        } else if (sql[i] === ch) {
          if (sql[i + 1] === ch) i += 2
          else break
        } else i++
      }
      if (i < n) i++
      tokens.push({ type: 'quoted', value: '', start, end: Math.min(i, n) })
    } else if (dialect === 'postgres' && (ch === 'e' || ch === 'E') && sql[i + 1] === "'") {
      i += 2
      while (i < n) {
        if (sql[i] === '\\') {
          i += 2
        } else if (sql[i] === "'") {
          if (sql[i + 1] === "'") i += 2
          else {
            i++
            break
          }
        } else i++
      }
      tokens.push({ type: 'quoted', value: '', start, end: Math.min(i, n) })
    } else if (ch === "'" || ch === '"' || ch === '`') {
      i++
      while (i < n) {
        if (sql[i] === ch) {
          if (sql[i + 1] === ch) i += 2
          else break
        } else i++
      }
      if (i < n) i++
      tokens.push({ type: 'quoted', value: '', start, end: Math.min(i, n) })
    } else if (ch === '[' && dialect === 'sqlite') {
      // SQLite (and T-SQL) bracket quoting; PostgreSQL uses `[` for array/JSONB subscripts and
      // MySQL/Spark have no bracket quoting, so `[` must stay visible as punctuation outside SQLite.
      const end = sql.indexOf(']', i + 1)
      i = end === -1 ? n : end + 1
      tokens.push({ type: 'quoted', value: '', start, end: i })
    } else if (/[A-Za-z0-9_$\u0080-\uffff]/.test(ch)) {
      while (i < n && /[A-Za-z0-9_$\u0080-\uffff]/.test(sql[i]!)) i++
      tokens.push({ type: 'word', value: sql.slice(start, i).toLowerCase(), start, end: i })
    } else {
      tokens.push({ type: 'punct', value: ch, start, end: i + 1 })
      i++
    }
  }
  return { tokens, openComment: openCommentDepth > 0, openCommentDepth, executableComment }
}

// Decodes a quoted token's inner content (lowercased) for targeted pattern checks without making
// quoted tokens visible as ordinary `word` tokens to statement classifiers or app-db-guard.
function unquoteToken(sql: string, token: Token): string {
  const raw = sql.slice(token.start, token.end)
  if (
    (raw.startsWith("r'") || raw.startsWith("R'") || raw.startsWith('r"') || raw.startsWith('R"')) &&
    raw.length >= 2
  ) {
    const quote = raw[1]!
    const inner = raw.endsWith(quote) && raw.length >= 3 ? raw.slice(2, -1) : raw.slice(2)
    return inner.toLowerCase()
  }
  const quote = raw[0]
  if (quote === '`' || quote === '"' || quote === "'") {
    const inner = raw.endsWith(quote) && raw.length >= 2 ? raw.slice(1, -1) : raw.slice(1)
    return inner.replaceAll(`${quote}${quote}`, quote).toLowerCase()
  }
  return raw.toLowerCase()
}

// Exported for the app-DB guardrail (lib/app-db-guard.ts), which reuses the same tokens so the
// two modules can never disagree about what counts as a word/quoted/punct token.
export function tokenize(sql: string, dialect: SqlDialect = 'sqlite'): Token[] {
  return scan(sql, dialect).tokens
}

const READ_PRAGMAS = new Set([
  'table_info',
  'table_xinfo',
  'table_list',
  'index_list',
  'index_info',
  'index_xinfo',
  'foreign_key_list',
  'foreign_key_check',
  'database_list',
  'collation_list',
  'function_list',
  'module_list',
  'pragma_list',
  'compile_options',
  'integrity_check',
  'quick_check',
])

// Statements that read a file or load data into/out of the server (COPY … FROM/TO a file,
// MySQL's LOAD DATA): forbidden on every engine.
const FILE_STATEMENTS = new Set(['copy', 'load'])

const CTE_WRITE_KEYWORDS = new Set(['insert', 'update', 'delete', 'replace', 'merge'])

// MySQL statements that name no data but change the connection, the server or the caller's
// privileges. `CREATE USER/ROLE` is caught separately (it starts with `create`).
//
// Live re-check (2026-11-13, plan §10-7): the endpoint keeps **one** session per set of credentials,
// shared by every request of the app (same `CONNECTION_ID` from a fresh process, `SET @x` and `USE`
// both visible to the next request). `SET` therefore does work — it would silently rewrite the
// session for every other user's query, which is worse than the earlier "they do nothing" reading.
// `USE` is allowed by the B ruling (a session statement, neither a read nor a write) and is safe only
// because every request re-pins the registered database before its statements run — see
// lib/mysql-executor.ts. `BEGIN` is MySQL's synonym of the already-forbidden `START TRANSACTION`: an
// open transaction in the shared session would capture other requests' statements.
const MYSQL_FORBIDDEN_KEYWORDS = new Set([
  'lock',
  'unlock',
  'prepare',
  'execute',
  'deallocate',
  'grant',
  'revoke',
  'flush',
  'kill',
  'shutdown',
  'start',
  'begin',
  'commit',
  'rollback',
  'savepoint',
  'set',
  'handler',
  'xa',
  'reset',
  'admin',
])

const POSTGRES_FORBIDDEN_KEYWORDS = new Set([
  'do',
  'call',
  'prepare',
  'execute',
  'deallocate',
  'set',
  'reset',
  'grant',
  'revoke',
  'listen',
  'notify',
])

function mysqlForbiddenPattern(tokens: Token[]): boolean {
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!
    const next = tokens[i + 1]
    // `INTO OUTFILE` / `INTO DUMPFILE` anywhere (including inside parenthesised `(SELECT 1 INTO OUTFILE …)`).
    if (
      t.type === 'word' &&
      t.value === 'into' &&
      next?.type === 'word' &&
      (next.value === 'outfile' || next.value === 'dumpfile')
    ) {
      return true
    }
    // `:=` assigns user variables (`@x := 1`) in the shared TiDB session.
    if (t.type === 'punct' && t.value === ':' && next?.type === 'punct' && next.value === '=') {
      return true
    }
  }
  return false
}

// `SHOW` variants that leak other sessions' SQL or the server's grants to any member with read
// access. Everything else SHOW returns (`TABLES`, `CREATE`, `INDEX`, `VARIABLES`, `COLUMNS`, …) is
// introspection and read-only.
const MYSQL_FORBIDDEN_SHOW = new Set(['processlist', 'grants'])

// Index just past the balanced parenthesis group that starts at tokens[open] (a `(`), or
// tokens.length when it never closes.
function skipBalanced(tokens: Token[], open: number): number {
  let depth = 0
  for (let i = open; i < tokens.length; i++) {
    const t = tokens[i]!
    if (t.type !== 'punct') continue
    if (t.value === '(') depth++
    else if (t.value === ')') {
      depth--
      if (depth === 0) return i + 1
    }
  }
  return tokens.length
}

// Strips a WITH [RECURSIVE] cte [(cols)] AS (body), … prefix and returns the tokens of the main
// statement. `fail` covers everything unparseable, including a WITH that ends after its CTE list
// (no main statement at all). Shared with the app-DB guardrail, which needs the same split.
export function stripCte(tokens: Token[]): { main: Token[] } | { fail: true } {
  let i = 1
  const second = tokens[1]
  if (second?.type === 'word' && second.value === 'recursive') i = 2
  for (;;) {
    if (!tokens[i]) return { fail: true } // missing CTE name
    i++ // CTE name (one token; its form is irrelevant here)
    if (tokens[i]?.type === 'punct' && tokens[i]!.value === '(') i = skipBalanced(tokens, i) // column list
    const as = tokens[i]
    if (as?.type !== 'word' || as.value !== 'as') return { fail: true }
    i++
    // PostgreSQL's WITH … AS [NOT] MATERIALIZED (…)
    if (tokens[i]?.type === 'word' && tokens[i]!.value === 'not') i++
    if (tokens[i]?.type === 'word' && tokens[i]!.value === 'materialized') i++
    if (tokens[i]?.type !== 'punct' || tokens[i]!.value !== '(') return { fail: true }
    i = skipBalanced(tokens, i) // CTE body
    if (tokens[i]?.type === 'punct' && tokens[i]!.value === ',') {
      i++
      continue // another CTE follows
    }
    return { main: tokens.slice(i) }
  }
}

// True when a data-modifying keyword appears inside any parenthesis group. CTE bodies always live
// in parentheses while the CTE names and the main statement sit at depth 0, so a CTE that is
// merely named like a keyword cannot trigger this — a body such as
// `WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d` does.
function cteBodyWrites(tokens: Token[]): boolean {
  let depth = 0
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!
    if (t.type === 'punct') {
      if (t.value === '(') depth++
      else if (t.value === ')') depth = Math.max(0, depth - 1)
      continue
    }
    if (depth === 0 || t.type !== 'word') continue
    if (t.value === 'replace' && tokens[i + 1]?.value === '(') continue // replace() function
    if (CTE_WRITE_KEYWORDS.has(t.value)) return true
  }
  return false
}

// The first word token with `value` at parenthesis depth 0 at or after `i`.
function hasTopLevelWord(tokens: Token[], i: number, value: string): boolean {
  let depth = 0
  for (; i < tokens.length; i++) {
    const t = tokens[i]!
    if (t.type === 'punct') {
      if (t.value === '(') depth++
      else if (t.value === ')') depth = Math.max(0, depth - 1)
      continue
    }
    if (depth === 0 && t.type === 'word' && t.value === value) return true
  }
  return false
}

// A row-locking read (`FOR UPDATE` / `FOR SHARE` / `FOR NO KEY UPDATE` …) cannot be wrapped in a
// subquery, so callers cap its output after the fact instead.
function hasTopLevelLock(tokens: Token[]): boolean {
  let depth = 0
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!
    if (t.type === 'punct') {
      if (t.value === '(') depth++
      else if (t.value === ')') depth = Math.max(0, depth - 1)
      continue
    }
    if (depth !== 0 || t.type !== 'word' || t.value !== 'for') continue
    const next = tokens[i + 1]
    if (next?.type === 'word' && ['update', 'share', 'no', 'key'].includes(next.value)) return true
  }
  return false
}

// MySQL's other row-locking form, `LOCK IN SHARE MODE`, plus `FOR UPDATE`/`FOR SHARE`.
function hasMySqlTopLevelLock(tokens: Token[]): boolean {
  return hasTopLevelLock(tokens) || hasTopLevelWord(tokens, 1, 'lock')
}

// ── postgres ────────────────────────────────────────────────────────────────────────────────
// The two functions that end *other* sessions' work. Zeta cancels its own executions with them
// (lib/pg-executor.ts), from its own connection — but a query target may be a shared database, and a
// caller who could call them could stop statements of connections that are not theirs (including
// other Zeta users' executions and the app's own service connections). A statement that names
// either as a call is refused outright, at any nesting depth and schema-qualified (`pg_catalog.…`);
// nothing else about the dialect changes — reading `pg_stat_activity` stays an ordinary read.
const POSTGRES_FORBIDDEN_FUNCTIONS = new Set(['pg_cancel_backend', 'pg_terminate_backend'])

function postgresForbiddenPattern(sql: string, tokens: Token[]): boolean {
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!
    const name = t.type === 'word' ? t.value : t.type === 'quoted' && sql[t.start] === '"' ? unquoteToken(sql, t) : null
    if (!name || !POSTGRES_FORBIDDEN_FUNCTIONS.has(name)) continue
    const next = tokens[i + 1]
    if (next?.type === 'punct' && next.value === '(') return true
  }
  return false
}

// ── spark ────────────────────────────────────────────────────────────────────────────────────
// SparkSQL runs on one long-lived SparkSession that every request shares (the service serialises on
// a global lock), so a statement that rewrites the session, loads code or resources, or reaches the
// cluster's filesystem is not a query about data. See the phase-3 spike, §3.2. `USE` is not on this
// list: it is a session statement, classified as a read below.
const SPARK_FORBIDDEN_KEYWORDS = new Set([
  'set', // SET/RESET rewrite the shared session's configuration
  'reset',
  'cache', // CACHE/UNCACHE/CLEAR CACHE/REFRESH mutate the shared session's cache
  'uncache',
  'clear',
  'refresh',
  'add', // ADD JAR/FILE/ARCHIVE loads resources into the cluster
  'list', // LIST JAR/FILE/ARCHIVE enumerates them
  'call', // reserved from Spark 4 on; refused before it can matter
])

// Spark names a file on the cluster as `<source>.<quoted path>` — the docs' parquet.`/data/x` form,
// csv.'/data/x.csv', and the same after a qualified table name (a.parquet.`/x`) — and a quoted path
// after FROM or LOCATION does the same. All of them read the cluster's filesystem.
const SPARK_FILE_SOURCES = new Set([
  'parquet',
  'csv',
  'json',
  'orc',
  'text',
  'avro',
  'binaryfile',
  'delta',
  'file',
  'libsvm',
  'jdbc',
  'hive',
  'kafka',
  'socket',
  'rate',
])

const SPARK_FORBIDDEN_OPTIONS = new Set(['path', 'paths', 'basepath'])

// True when these words appear in order, next to each other, at parenthesis depth 0. Quoted tokens and
// nested parentheses are skipped, so `INSERT OVERWRITE [LOCAL] DIRECTORY` matches while
// `INSERT OVERWRITE TABLE t … WHERE directory = 1` does not. A repeated first word restarts the run,
// so `overwrite overwrite directory` still matches.
function hasTopLevelSequence(tokens: Token[], words: string[]): boolean {
  let matched = 0
  let depth = 0
  for (const t of tokens) {
    if (t.type === 'punct') {
      if (t.value === '(') depth++
      else if (t.value === ')') depth = Math.max(0, depth - 1)
      continue
    }
    if (depth !== 0 || t.type !== 'word') continue
    if (t.value === words[matched]) {
      matched++
      if (matched === words.length) return true
    } else {
      matched = t.value === words[0] ? 1 : 0
    }
  }
  return false
}

// A quoted token that opened with ' or " is a string literal — a path here. A backtick opens an
// identifier, which a path never is.
function isStringLiteral(sql: string, token: Token | undefined): boolean {
  return token?.type === 'quoted' && sql[token.start] !== '`'
}

export const DEFAULT_SPARK_ALLOWED_LOCATION_PREFIXES = ['/data/spark/external'] as const

export interface ClassifySqlOptions {
  /**
   * Allowed directory/URI prefixes for SparkSQL DDL `LOCATION '<path>'` clauses.
   * Defaults to `DEFAULT_SPARK_ALLOWED_LOCATION_PREFIXES` (`/data/spark/external`).
   * Pass an empty array to forbid all `LOCATION` clauses.
   */
  sparkAllowedLocationPrefixes?: readonly string[]
}

/**
 * Parses `SPARK_ALLOWED_LOCATION_PREFIXES` (comma-separated directory/URI prefixes).
 * - Unset, blank, or unpatched `*_PLACEHOLDER` → `['/data/spark/external']`
 * - `'false'` (case-insensitive) → `[]` (forbid all `LOCATION` clauses)
 * - Otherwise → trimmed non-empty comma-separated entries
 */
export function parseSparkAllowedLocationPrefixes(raw?: string | null): string[] {
  if (typeof raw !== 'string') return [...DEFAULT_SPARK_ALLOWED_LOCATION_PREFIXES]
  const trimmed = raw.trim()
  if (!trimmed || trimmed.endsWith('_PLACEHOLDER')) return [...DEFAULT_SPARK_ALLOWED_LOCATION_PREFIXES]
  if (trimmed.toLowerCase() === 'false') return []
  return trimmed
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
}

const URI_PREFIX_RE = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]+/i

function extractSafeStringLiteral(sql: string, token: Token): string | null {
  if (token.type !== 'quoted') return null
  const raw = sql.slice(token.start, token.end)
  if (raw.length < 2) return null
  const quote = raw[0]
  if (quote !== "'" && quote !== '"') return null
  if (raw[raw.length - 1] !== quote) return null
  const inner = raw.slice(1, -1)
  // Reject backslashes so Spark escape sequences (`\..`, `\x2e`, `\\`) cannot disguise traversal.
  if (inner.includes('\\')) return null
  return inner.replaceAll(`${quote}${quote}`, quote)
}

function hasControlChars(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

function stripSingleTrailingSlash(s: string): string {
  return s.length > 1 && s.endsWith('/') ? s.slice(0, -1) : s
}

function hasUnsafePathSegments(pathPart: string): boolean {
  const normalized = stripSingleTrailingSlash(pathPart)
  const segments = normalized.split('/')
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!
    if (seg === '.' || seg === '..') return true
    // Disallow empty internal segments (`//`) on paths; index 0 is empty for leading `/`.
    if (i > 0 && seg === '') return true
  }
  return false
}

function matchesPrefixBoundary(candidate: string, prefix: string): boolean {
  return candidate === prefix || candidate.startsWith(`${prefix}/`)
}

/**
 * Validates that a SparkSQL `LOCATION` string literal sits strictly within one of the configured
 * allowlisted directory or URI prefixes, rejecting path traversal, percent-encoded escapes,
 * backslashes, control characters, query/fragment components, and prefix-name collisions
 * (e.g. `/data/spark/external_other`).
 */
export function isAllowedSparkLocation(rawLocation: string, allowedPrefixes: readonly string[]): boolean {
  if (allowedPrefixes.length === 0) return false
  if (!rawLocation || rawLocation !== rawLocation.trim()) return false
  if (hasControlChars(rawLocation)) return false
  if (rawLocation.includes('\\') || rawLocation.includes('?') || rawLocation.includes('#')) return false

  let decoded = rawLocation
  if (rawLocation.includes('%')) {
    try {
      decoded = decodeURIComponent(rawLocation)
    } catch {
      return false
    }
    if (hasControlChars(decoded)) return false
    if (decoded.includes('\\') || decoded.includes('?') || decoded.includes('#')) return false
  }

  for (const rawPrefix of allowedPrefixes) {
    const trimmedPrefix = rawPrefix.trim()
    if (!trimmedPrefix || hasControlChars(trimmedPrefix)) continue

    const prefixUriMatch = URI_PREFIX_RE.exec(trimmedPrefix)
    if (prefixUriMatch) {
      const normPrefix = trimmedPrefix.replace(/\/+$/, '')
      const cand = stripSingleTrailingSlash(rawLocation)
      const decodedCand = stripSingleTrailingSlash(decoded)
      if (!matchesPrefixBoundary(cand, normPrefix) || !matchesPrefixBoundary(decodedCand, normPrefix)) continue
      const candPath = cand.slice(prefixUriMatch[0].length)
      const decodedPath = decodedCand.slice(prefixUriMatch[0].length)
      if (candPath && hasUnsafePathSegments(candPath)) continue
      if (decodedPath && hasUnsafePathSegments(decodedPath)) continue
      return true
    }

    // POSIX directory prefix: must start with a single `/` and name a real directory (not root `/`).
    if (!trimmedPrefix.startsWith('/') || trimmedPrefix.startsWith('//')) continue
    const normPrefix = trimmedPrefix.replace(/\/+$/, '')
    if (!normPrefix || hasUnsafePathSegments(normPrefix)) continue

    if (!rawLocation.startsWith('/') || rawLocation.startsWith('//') || rawLocation.includes('://')) continue
    if (!decoded.startsWith('/') || decoded.startsWith('//') || decoded.includes('://')) continue

    const cand = stripSingleTrailingSlash(rawLocation)
    const decodedCand = stripSingleTrailingSlash(decoded)
    if (!matchesPrefixBoundary(cand, normPrefix) || !matchesPrefixBoundary(decodedCand, normPrefix)) continue
    if (hasUnsafePathSegments(cand) || hasUnsafePathSegments(decodedCand)) continue
    return true
  }

  return false
}

// Statement shapes that may hide anywhere in a Spark statement — a CTE body, a subquery — and that
// no query target may run, whatever the statement's first word says.
// Top-level DDL `LOCATION '<path>'` (`CREATE ... LOCATION ...` / `ALTER ... LOCATION ...`) is
// permitted only when the literal path sits inside `allowedLocationPrefixes`.
function sparkForbiddenPattern(sql: string, tokens: Token[], allowedLocationPrefixes: readonly string[]): boolean {
  const firstWord = tokens[0]?.type === 'word' ? tokens[0].value : null
  const isLocationDdl = firstWord === 'create' || firstWord === 'alter' || firstWord === 'replace'
  let depth = 0
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!
    if (t.type === 'punct') {
      if (t.value === '(') depth++
      else if (t.value === ')') depth = Math.max(0, depth - 1)
      continue
    }
    const next = tokens[i + 1]
    if (t.type === 'word') {
      // `FROM '/path'`: a quoted path where a relation belongs is always forbidden.
      if (t.value === 'from' && isStringLiteral(sql, next)) return true
      // `LOCATION '<path>'`: allowed only at top level of CREATE/ALTER/REPLACE DDL and inside the allowlist.
      if (t.value === 'location' && isStringLiteral(sql, next)) {
        if (!isLocationDdl || depth !== 0) return true
        const literal = extractSafeStringLiteral(sql, next!)
        if (!literal || !isAllowedSparkLocation(literal, allowedLocationPrefixes)) return true
      }
      // `TRANSFORM(...) USING 'script'`, `MAP ... USING 'script'`, `REDUCE ... USING 'script'`:
      // any `USING <string_literal>` invokes an external script on Spark workers (valid `JOIN … USING (col)`
      // takes `(` and `CREATE TABLE … USING parquet` takes a word, never a string literal).
      if (t.value === 'using' && isStringLiteral(sql, next)) return true
      if (
        t.value === 'transform' &&
        next?.type === 'punct' &&
        next.value === '(' &&
        hasTopLevelWord(tokens, i, 'using')
      ) {
        return true
      }
      // `CREATE TABLE t USING text OPTIONS (path '/etc/passwd')`: binds a cluster path via OPTIONS.
      if (t.value === 'options' && next?.type === 'punct' && next.value === '(') {
        const close = skipBalanced(tokens, i + 1) - 1
        for (let j = i + 2; j < close; j++) {
          const opt = tokens[j]!
          const key = opt.type === 'word' ? opt.value : opt.type === 'quoted' ? unquoteToken(sql, opt) : null
          if (key && SPARK_FORBIDDEN_OPTIONS.has(key)) return true
        }
      }
    }
    // A file source with a quoted path: `parquet.`/data/x``, `` `text`.`/etc/passwd` ``, `csv.'/data/x.csv'`,
    // or a full DataSource class name with a path/URI like `org.apache.spark...text.`/etc/passwd``.
    if (t.type === 'word' || (t.type === 'quoted' && sql[t.start] === '`')) {
      const sourceName = t.type === 'word' ? t.value : unquoteToken(sql, t)
      const rhs = tokens[i + 2]
      if (next?.type === 'punct' && next.value === '.' && rhs?.type === 'quoted') {
        if (SPARK_FILE_SOURCES.has(sourceName)) return true
        const target = unquoteToken(sql, rhs)
        if (target.includes('/') || target.includes(':')) return true
      }
    }
  }
  return false
}

// EXPLAIN only plans, so it reads nothing — except EXPLAIN ANALYZE, which executes the statement
// it explains (`EXPLAIN ANALYZE DELETE …` deletes). Both the `EXPLAIN ANALYZE …` and the
// `EXPLAIN (ANALYZE, …) …` forms are handled; anything unparseable fails closed as a write.
function classifyExplain(tokens: Token[], dialect: SqlDialect): SqlClass {
  // MySQL/TiDB `EXPLAIN FOR CONNECTION <id>` / `DESC FOR CONNECTION <id>` leaks other sessions' plans.
  if (dialect === 'mysql' && hasTopLevelSequence(tokens, ['for', 'connection'])) return 'forbidden'
  let i = 1
  let analyzed = false
  const next = tokens[i]
  if (next?.type === 'word' && (next.value === 'analyze' || next.value === 'analyse')) {
    analyzed = true
    i++
  } else if (next?.type === 'punct' && next.value === '(') {
    const close = skipBalanced(tokens, i) - 1
    analyzed = tokens
      .slice(i + 1, close)
      .some((t) => t.type === 'word' && (t.value === 'analyze' || t.value === 'analyse'))
    i = close + 1
  }
  if (!analyzed) return 'read'
  const inner = tokens.slice(i)
  if (inner.length === 0) return 'write'
  return classifyStatement(inner, dialect)
}

// A WITH statement classifies as the class of its main statement, raised to `write` when any CTE
// body modifies data: `WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d` deletes rows even
// though the main statement is a plain SELECT.
function classifyWith(tokens: Token[], dialect: SqlDialect): SqlClass {
  const stripped = stripCte(tokens)
  if ('fail' in stripped) return 'write'
  if (stripped.main.length === 0) return 'write'
  const main = classifyStatement(stripped.main, dialect)
  if (main === 'read' && cteBodyWrites(tokens)) return 'write'
  return main
}

function classifyStatement(tokens: Token[], dialect: SqlDialect): SqlClass {
  const first = tokens[0]
  if (first?.type !== 'word') return 'write'

  if (dialect === 'mysql' && MYSQL_FORBIDDEN_KEYWORDS.has(first.value)) return 'forbidden'
  if (dialect === 'postgres' && POSTGRES_FORBIDDEN_KEYWORDS.has(first.value)) return 'forbidden'
  if (dialect === 'spark' && SPARK_FORBIDDEN_KEYWORDS.has(first.value)) return 'forbidden'

  switch (first.value) {
    case 'select':
      // PostgreSQL's `SELECT … INTO new_table` creates (and fills) a table: a write, not a read.
      if (dialect === 'postgres' && hasTopLevelWord(tokens, 1, 'into')) return 'write'
      // Row-locking reads (`FOR UPDATE` / `FOR SHARE` / `LOCK IN SHARE MODE`) acquire locks and
      // bypass `limitReadSql`; require write permission rather than allowing read-only users to lock rows.
      if (dialect === 'postgres' && hasTopLevelLock(tokens)) return 'write'
      if (dialect === 'mysql' && hasMySqlTopLevelLock(tokens)) return 'write'
      // MySQL/PostgreSQL `SELECT … INTO OUTFILE/DUMPFILE` writes a server-side file.
      if (dialect === 'mysql' && (hasTopLevelWord(tokens, 1, 'outfile') || hasTopLevelWord(tokens, 1, 'dumpfile'))) {
        return 'forbidden'
      }
      return 'read'

    case 'values':
      return 'read'

    case 'explain':
      return classifyExplain(tokens, dialect)

    // SHOW is introspection on PostgreSQL and MySQL; on SQLite it only reaches here unrecognised.
    case 'show': {
      if (dialect === 'sqlite') return 'write'
      if (dialect === 'mysql') {
        const target = tokens[1]?.type === 'word' && tokens[1]!.value === 'full' ? tokens[2] : tokens[1]
        if (target?.type === 'word' && MYSQL_FORBIDDEN_SHOW.has(target.value)) return 'forbidden'
      }
      return 'read'
    }

    case 'describe':
    case 'desc':
      // MySQL/TiDB `DESC`/`DESCRIBE` is a parser synonym for `EXPLAIN`, including `DESC ANALYZE <DML>`
      // (which executes the inner statement) and `DESC FOR CONNECTION <id>`.
      if (dialect === 'mysql') return classifyExplain(tokens, dialect)
      // Spark introspection (`DESCRIBE t`, `DESC t`, `DESCRIBE QUERY …`) is a read;
      // nowhere else is it SQL we run.
      return dialect === 'spark' ? 'read' : 'write'

    case 'use':
      // `USE` switches the session's default schema. The B ruling allows it on MySQL — a session
      // statement, neither a read nor a write — and every request re-pins a database before its own
      // statements run (lib/mysql-executor.ts), so one request's pick never reaches the next. Spark
      // classifies it the same way: a session statement, neither a read nor a write, with a database
      // that does not exist reported by Spark itself as an ordinary SQL error. The statements that
      // rewrite the shared session's configuration or cache stay forbidden above.
      return dialect === 'mysql' || dialect === 'spark' ? 'read' : 'write'

    case 'insert':
      // Spark's INSERT OVERWRITE replaces the target's data; both DIRECTORY forms write a filesystem
      // instead of a table — the LOCAL one the executor's own disk — so neither is a data write at all.
      if (dialect === 'spark') {
        if (hasTopLevelSequence(tokens, ['overwrite', 'directory'])) return 'forbidden'
        if (hasTopLevelSequence(tokens, ['overwrite', 'local', 'directory'])) return 'forbidden'
        if (hasTopLevelWord(tokens, 1, 'overwrite')) return 'destructive'
      }
      return 'write'

    case 'with':
      return classifyWith(tokens, dialect)

    case 'pragma': {
      if (tokens.some((t) => t.type === 'punct' && t.value === '=')) return 'forbidden'
      const nameIdx = tokens[2]?.value === '.' ? 3 : 1
      const name = tokens[nameIdx]
      return name?.type === 'word' && READ_PRAGMAS.has(name.value) ? 'read' : 'forbidden'
    }

    case 'attach':
    case 'detach':
      return 'forbidden'

    case 'drop':
    case 'truncate':
      return 'destructive'

    case 'alter':
      if (dialect === 'postgres' && tokens[1]?.type === 'word' && tokens[1]!.value === 'system') return 'forbidden'
      if (dialect === 'mysql' && (tokens[1]?.value === 'user' || tokens[1]?.value === 'role')) return 'forbidden'
      return tokens.some((t) => t.type === 'word' && t.value === 'drop') ? 'destructive' : 'write'

    case 'rename':
      if (dialect === 'mysql' && tokens[1]?.value === 'user') return 'forbidden'
      return 'write'

    case 'replace':
      if (dialect === 'spark' && hasTopLevelWord(tokens, 1, 'table')) return 'destructive'
      return 'write'

    case 'create':
      // MySQL's `CREATE USER`/`CREATE ROLE` grants access to the server itself, not a table.
      if (dialect === 'mysql' && (tokens[1]?.value === 'user' || tokens[1]?.value === 'role')) return 'forbidden'
      if (dialect === 'spark') {
        // `CREATE FUNCTION` loads arbitrary JVM code, a temporary view lands in the shared session's
        // namespace, and `CREATE OR REPLACE TABLE` replaces a table together with its data.
        if (hasTopLevelWord(tokens, 1, 'function')) return 'forbidden'
        if (
          (hasTopLevelWord(tokens, 1, 'temporary') || hasTopLevelWord(tokens, 1, 'temp')) &&
          hasTopLevelWord(tokens, 1, 'view')
        ) {
          return 'forbidden'
        }
        if (hasTopLevelWord(tokens, 1, 'replace') && hasTopLevelWord(tokens, 1, 'table')) return 'destructive'
      }
      return 'write'

    default:
      return FILE_STATEMENTS.has(first.value) ? 'forbidden' : 'write'
  }
}

export function classifySql(sql: string, dialect: SqlDialect = 'sqlite', options?: ClassifySqlOptions): SqlClass {
  const { tokens: all, executableComment } = scan(sql, dialect)
  // MySQL/TiDB executes `/*! … */` and `/*T! … */`; a statement carrying one is refused outright.
  if (dialect === 'mysql' && executableComment) return 'forbidden'
  if (dialect === 'mysql' && mysqlForbiddenPattern(all)) return 'forbidden'
  // Spark's file sources and TRANSFORM … USING can sit in a CTE body or a subquery, so they are
  // checked over the whole token stream before the statement's first word decides the rest.
  const allowedLocations = options?.sparkAllowedLocationPrefixes ?? DEFAULT_SPARK_ALLOWED_LOCATION_PREFIXES
  if (dialect === 'spark' && sparkForbiddenPattern(sql, all, allowedLocations)) return 'forbidden'
  // Ending another session's statement is refused on PostgreSQL wherever the call hides.
  if (dialect === 'postgres' && postgresForbiddenPattern(sql, all)) return 'forbidden'
  const statements: Token[][] = [[]]
  for (const t of all) {
    if (t.type === 'punct' && t.value === ';') statements.push([])
    else statements[statements.length - 1]!.push(t)
  }
  const nonEmpty = statements.filter((s) => s.length > 0)
  if (nonEmpty.length === 0) return 'empty'
  if (nonEmpty.length > 1) return 'multiple'
  return classifyStatement(nonEmpty[0]!, dialect)
}

export function isWriteClass(kind: SqlClass): boolean {
  return kind === 'write' || kind === 'destructive'
}

// Returns an error message when the statement must be rejected, otherwise null.
export function checkSqlAccess(kind: SqlClass, permission: Permission): string | null {
  if (kind === 'forbidden') return 'This SQL statement is not allowed.'
  if (kind === 'multiple') return 'Only one statement is allowed per request.'
  if (kind === 'empty') return 'SQL is empty.'
  if (kind === 'destructive' && permissionRank(permission) < permissionRank('write_drop')) {
    return 'This statement requires elevated permissions (level 3: write & drop).'
  }
  if (isWriteClass(kind) && permissionRank(permission) < permissionRank('write')) {
    return 'You only have read access to this database.'
  }
  return null
}

// Statements that can be used as a subquery, so a LIMIT around them caps the rows the database
// produces. EXPLAIN, PRAGMA and SHOW cannot be wrapped; callers cap their (small) output afterwards.
const WRAPPABLE_READS = new Set(['select', 'values', 'with'])

// Rewrites a read statement as `SELECT * FROM (<sql>) LIMIT maxRows + 1`, so the database stops
// after one row more than the caller keeps (that extra row tells it the result was cut off). A
// LIMIT/OFFSET, ORDER BY or WITH inside the statement keeps its meaning in the subquery. Returns
// null for reads that cannot be wrapped. Only call it for SQL that classifySql() rated 'read' and
// that passed checkSqlAccess(): a statement with a second `;`-separated statement never gets here.
export function limitReadSql(sql: string, maxRows: number, dialect: SqlDialect = 'sqlite'): string | null {
  const { tokens } = scan(sql, dialect)
  const first = tokens[0]
  if (first?.type !== 'word' || !WRAPPABLE_READS.has(first.value)) return null
  // Unbalanced parentheses could move the closing `) LIMIT` into a subquery of the user's (e.g.
  // `SELECT 1), t WHERE x IN (SELECT 1`), leaving the outer query uncapped. Such SQL is invalid
  // anyway: run it as is and let the database reject it.
  let depth = 0
  for (const t of tokens) {
    if (t.type !== 'punct') continue
    if (t.value === '(') depth++
    else if (t.value === ')' && --depth < 0) return null
  }
  if (depth !== 0) return null
  // PostgreSQL and MySQL both refuse a row-locking read inside a subquery; its output is capped
  // afterwards instead (MySQL's extra form: `LOCK IN SHARE MODE`).
  if (dialect === 'postgres' && hasTopLevelLock(tokens)) return null
  if (dialect === 'mysql' && hasMySqlTopLevelLock(tokens)) return null
  // A single statement can only have a `;` at its end: drop it so the statement fits in parentheses
  const semicolon = tokens.find((t) => t.type === 'punct' && t.value === ';')
  let body = semicolon ? sql.slice(0, semicolon.start) : sql
  // Close any trailing /* comment(s), and end a trailing -- comment with the newline, so neither can
  // swallow the closing parenthesis
  const bodyScan = scan(body, dialect)
  if (bodyScan.openCommentDepth > 0) body += '*/'.repeat(bodyScan.openCommentDepth)
  // PostgreSQL before 16 and every MySQL require an alias on a FROM subquery.
  const alias = dialect === 'sqlite' ? '' : ' AS zeta_limit'
  return `SELECT * FROM (\n${body}\n)${alias} LIMIT ${maxRows + 1}`
}
