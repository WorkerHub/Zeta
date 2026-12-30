# Zeta — Dev Guide

## Commands

```bash
# Worker
cd worker && pnpm dev           # start local dev server (port 8787)
cd worker && pnpm type-check    # check types

# Web
cd web && pnpm dev              # Vite dev server (port 5173, proxies /api → 8787)
cd web && pnpm build            # build SPA to web/dist/
cd web && pnpm type-check

# Deploy (from root)
pnpm run deploy   # builds web then deploys worker (which embeds the SPA)

# Formatting (from root)
pnpm format        # format the codebase with biome
pnpm format:check  # verify formatting without writing (also enforced in CI)
```

The repo keeps a `.git-blame-ignore-revs` file listing pure-formatting commits. Opt in locally so `git blame` skips them:

```bash
git config blame.ignoreRevsFile .git-blame-ignore-revs
```

GitHub's blame view reads the file automatically.

## Key Files

- `worker/wrangler.toml` — CF bindings (DB, KV, domain)
- `worker/src/lib/migrations.ts` — the schema, defined once: prefix-parameterised `{ name, sql }` list (`schema_v1` = current schema; append `schema_v2`, … — see **Schema migrations** below)
- `worker/src/lib/migrations-runner.ts` — applies pending migrations and records them in the ledger table `_<prefix>_schema_migrations`, with the anti-silent-switch guard; shared by `POST /api/setup` and `POST /api/admin/setup` (both via `lib/setup.ts`)
- `worker/src/lib/d1-http.ts` — Cloudflare D1 HTTP API client (list account databases, run a query); query targets reach D1 over the REST API instead of bindings
- `worker/src/lib/runs.ts` — saved notebook runs: 512 KB per run, per-notebook run limit and per-user storage quota pruning; fixed per-notebook run numbers (`seq`, taken from `notebooks.last_run_seq`, never reused)
- `worker/src/lib/sql-guard.ts` — SQL classification / permission checks per dialect (`sqlite`, `postgres`, `mysql`, `spark`); `limitReadSql` caps reads at 5000 rows in the SQL itself (never used for `spark`, whose service caps and reports `truncated` itself)
- `worker/src/lib/pg-url.ts` / `worker/src/lib/pg-executor.ts` — PostgreSQL query targets: connection-string normalisation and one connection per request (postgres.js)
- `worker/src/lib/mysql-url.ts` / `worker/src/lib/mysql-executor.ts` — MySQL query targets, which mean **TiDB Cloud Starter only** (host whitelist on `*.tidbcloud.com`): connection-string normalisation and the official `@tidbcloud/serverless` driver over HTTPS, one driver connection per request. A plain MySQL/MariaDB server cannot be registered. The endpoint pins one server-side session per credentials, so every request first runs `USE \`<db>\`` — the database the request chose for its session (`sessionDatabase` in the body of `POST /api/query` and `/batch`, MySQL targets only), else the registered one. `USE` is allowed for users (and classified as a session statement on SparkSQL too), `SET` and transaction control are not.
- `worker/src/lib/provider.ts` — the display-only provider label of a registered target: `provider` (schema_v3, nullable) names its own when a registration has one, otherwise it is derived from `kind` (D1 / Neon / TiDB / none for Spark). No execution or permission path reads it.
- `worker/src/lib/spark-access.ts` / `worker/src/lib/spark-executor.ts` — SparkSQL query targets: the published port of a Spark machine, reached over its own JSON contract (`GET /health`, `POST /query`) with a platform token (`Authorization: Bearer`, checked by the publish proxy). The sealed payload is `{url, platform_token}`; there is no driver and no npm dependency — a thin `fetch` client carrying the classification, the health-retry budget (3 attempts for a query, 5 within 20 s for a connection check) and the 300 s statement timeout. Its failure sentences travel with a stable `code` for the UI (`spark_stopped`, `spark_not_ready`, `spark_publish_token`). Every `POST /query` body carries the caller's `session` — `sparkSessionKey(userId, config)` from `worker/src/lib/spark-profile.ts`: an identifier only, never a credential (`SparkOpenOptions.session`) — sent by the query, batch, probe and admin test-connection paths. The key is the caller *plus* the effective config, because the service applies `config` per request and never resets what an earlier one set: a session keyed by the user alone keeps a profile's values even after switching back to the default configuration (`:default` vs `:p<hash>`). The registered execution's `handle` is that key, which is what a cancel addresses (job group = session + execution id); `/health` and the failure classification are untouched.
- `worker/src/lib/bindings.ts` — `resolveQueryTarget()`: the registry row's `kind` decides the execution target (`sqlite` → D1 HTTP API, `postgres` → wire connection, `mysql` → TiDB Cloud HTTPS endpoint, `spark` → published Spark port)
- `worker/src/lib/executions.ts` — the cancellation registry (schema_v5, application D1): one row per `POST /api/query` and `/batch` call that carried an `executionId`, written before the first statement runs. `cancel_requested_at` is the flag the running request reads at every statement boundary (the only stop channel D1 and TiDB have, and the decider for PostgreSQL's 57014 and Spark's killed-job stack); `handle` is the engine-side address a kill needs (the PostgreSQL `application_name` marker, Spark's `sparkSessionKey` session key). `POST /api/query/cancel` is initiator-only by user_id, and its conditional UPDATE is what keeps a late cancel from killing a later execution
- `worker/src/index.ts` — Hono app entry, SPA fallback
- `worker/src/routes/` — auth, profile, databases, query (including `POST /api/query/probe`, the read-only reachability check behind the UI's connection button: no history row, no run number), admin
- `web/src/pages/Query.tsx` — main SQL editor page
- `web/src/pages/admin/` — admin panel pages

## First-Run Setup

1. Create D1 + KV namespaces in Cloudflare dashboard
2. Fill real IDs into `wrangler.toml` (replace `*_PLACEHOLDER`)
3. Set these CI secrets as GitHub repo secrets (the deploy workflow injects them via `wrangler deploy --secrets-file`; `R2_JAR_BUCKET` is injected by `patch-wrangler.mjs` into `[[r2_buckets]]` and `[vars]`):
   - `JWT_SECRET` — random 64-char string
   - `ENCRYPTION_KEY` — 64-char hex (32 bytes) for AES-GCM TOTP and target credential encryption (keep stable across deploys — rotating it makes stored TOTP credentials and encrypted config undecryptable)
   - `SETUP_SECRET` — random string that protects the setup endpoint
   - `CLOUDFLARE_API_TOKEN` — the same Cloudflare API token used for `wrangler deploy` authentication, so give it `D1 → Edit` permission (account-scoped); at runtime it is the credential that lists and queries the D1 databases added in the admin panel
   - `R2_JAR_BUCKET` — optional R2 bucket name for Spark jar uploads; defaults to `zeta` when unset (create a bucket named `zeta`, or set this to a custom name)
   - `R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY` — a dedicated R2 API token with **Object Read & Write**, used only to presign S3 SigV4 upload/download URLs (see `worker/src/lib/r2-presign.ts`)
   - `WAKER_SIGNING_KEY` — *(optional)* the HMAC-SHA256 signing key for the Waker static task `log-archive-cleanup` (see **Scheduled cleanup (Waker task)** below). Three-state: unset/empty → the deploy materialises `CRON_SCHEDULE` into the official Cron Trigger; `false` (verbatim, case-sensitive) → no scheduling; any other value → the Waker task owns scheduling and the callback is verified against this key. Static tasks use only this key — no project token.

   The `SPARK_JARS` R2 binding in `wrangler.toml` serves server-side `head`/`delete`; the bucket also needs a CORS rule for the browser's direct `PUT`.
4. Set Worker vars:
   - `APP_URL` — your custom domain (e.g. `https://zeta.example.com`); must be the `https://` URL users open (sole CORS origin, passkey RP ID, JWT `iss`/`aud` — changing it signs everybody out). This is a Dashboard **Worker Variable** — **not a GitHub Secret**.
   - `TABLE_PREFIX` — (optional) prefix for all internal tables. Three states: **unset** → default prefix `zeta`; **set to a value** → that value verbatim, case preserved, with `_` appended (`kp` → `kp_users`, `ZETA` → `ZETA_users`); **set to an empty string** → no prefix. Must be set **before** running setup. Cannot be changed after initialisation. **Upgrade warning:** a deployment that never set `TABLE_PREFIX` used **no prefix** before the three-state change; after upgrading, an unset prefix resolves to `zeta` (different tables). Set it explicitly before upgrading to keep your existing tables (an empty string keeps the old unprefixed tables) or rely on the startup/setup guard, which aborts instead of silently switching — and the guard only matches Zeta's own table family, never other projects' tables in a shared D1 (`SL_*`, `eNotify_*`, `TP_*`, `YL_*`, `TEMP_*`, …).
   - `ALLOW_APP_DB_AS_TARGET` — (optional, default off) managed as a **GitHub repo Variable** and injected into `wrangler.toml`'s `[vars]` at deploy time by `scripts/patch-wrangler.mjs`; changing it needs a redeploy, not a dashboard edit. Set it to exactly `true` to allow the app's own database as a query target (shared-database deployments); any other value keeps it excluded. Missing or blank fails closed: the patch step injects `"false"` instead of failing the deploy (every other placeholder still fails when its variable is missing). While on, the app DB is guarded: effective permission capped at `write` (destructive statements always rejected, `write_drop` cannot be granted on it) and internal tables (everything `TABLE_PREFIX` resolves to, plus the `_<prefix>_schema_migrations` migration ledger) are read-only, admin included; writes whose target table cannot be determined are rejected.
   - `LIVY_JARS_DIR` — (optional, default `/data/jars`) managed as a **GitHub repo Variable** (plain text, **not a secret**) and injected into `wrangler.toml`'s `[vars]` at deploy time by `scripts/patch-wrangler.mjs`; changing it needs a redeploy, not a dashboard edit. The whitelist directory under which a bare Livy submit `file` (a jar name with no `://` scheme and no leading `/`) is resolved before forwarding (see `livyJarsDir()` in `worker/src/routes/livy.ts`). Missing or blank falls back to `/data/jars`.
   - `CF_ACCOUNT_ID` / `ZETA_APP_DB_ID` are injected automatically at deploy from the GitHub Secrets `CLOUDFLARE_ACCOUNT_ID` / `D1_DATABASE_ID` via `wrangler.toml`'s `[vars]` — not set here
5. `pnpm run deploy` to build & deploy
6. The deploy workflow applies the schema automatically after every deploy: `.github/scripts/apply-migrations.mjs` calls `POST /api/setup` over the Worker's `*.workers.dev` URL with the secret in the `X-Setup-Secret` header, and fails the Deploy if any migration the deployed source defines is not reported back. Re-running is idempotent — pending migrations are applied and recorded in the ledger `_<prefix>_schema_migrations`, already-applied ones are skipped. Manual fallback: `curl -X POST https://<your-domain>/api/setup -H 'X-Setup-Secret: <SETUP_SECRET>'` (the old `GET /api/setup/<secret>` form returns 405). The `/setup` page is the less-technical first-time path (its hide switch is the `setup_page_enabled` setting, on by default, and only affects the page); `POST /api/setup` is rate-limited to 3 attempts per 10 minutes per IP. A signed-in admin can also run the same check-and-upgrade from **Admin → Settings** (the **Check & upgrade database** button) via `POST /api/admin/setup`.
7. Register at `/register` — first user automatically becomes admin. On new installs registration then stays closed (`registration_enabled = false`); open it or create users in the Admin Panel

## Scheduled cleanup (Waker task)

Zeta's periodic cleanup runs as a **Waker static task**, registered **by hand in the Waker task-management UI** — CI/deploy never calls a registration API, and the repo does not declare a `CRON_SCHEDULE` Variable. Do not look for the job in CI: it is not created there.

- **Job name:** `log-archive-cleanup` — Zeta's only Waker job (`WAKER_CLEANUP_JOB_NAME` in `worker/src/lib/waker.ts`).
- **Schedule expression:** `0 0 * * *` (Cloudflare's 5-field cron dialect — minute hour day month weekday) at UTC, i.e. 08:00 Beijing time.
- **What it does:** one job runs both 7-day retention cleanups:
  - `pruneArchivedLogs` (`worker/src/lib/log-archive.ts`) — clears archived driver-log bodies (`livy_batches.log_body`) older than 7 days, leaving each registration row and its status untouched.
  - `pruneExpiredJarUploads` (`worker/src/lib/jar-uploads.ts`) — deletes expired Spark jar uploads (R2 object plus its `spark_jar_uploads` row).
- **Credentials:** the static task uses **only** the `WAKER_SIGNING_KEY` GitHub Secret — no project token. The platform signs each callback (`X-Waker-Signature: v2=<hex>` over `X-Waker-Timestamp`, `X-Waker-Execution-Id`, `X-Waker-Job-Id` and the raw body) and the Worker verifies it at `POST /_waker/execute` before running anything. Fail closed: no key → `500 signing_key_missing`; bad/stale signature → `401`.

The `WAKER_SIGNING_KEY` Secret is three-state (tech-scheme §8), and the decision lives in exactly one place — `wakerGateState()` in `worker/src/lib/waker.ts`:

| State | Meaning | Scheduling |
|-------|---------|-----------|
| unset / empty / `*_PLACEHOLDER` | not configured | deploy materialises `CRON_SCHEDULE` (Variable) into the official Cron Trigger; `scheduled()` runs the cleanup |
| `false` (verbatim, case-sensitive) | disabled | no scheduling anywhere |
| any other value | configured | the Waker task owns scheduling; `scheduled()` yields to the callback |

Zeta's own deployment runs in the **configured** state (`WAKER_SIGNING_KEY` set, `CRON_SCHEDULE` unset).

## Schema migrations

The schema lives in exactly one place: `worker/src/lib/migrations.ts`, an ordered list of
`{ name, sql }` entries parameterised by the effective `TABLE_PREFIX`. `lib/setup.ts` hands it to
`lib/migrations-runner.ts`, which creates the ledger table, skips what it already records, applies
the rest in order and records each entry only after its SQL succeeded (first failure stops the run
and leaves that entry unrecorded). Both `POST /api/setup` and `POST /api/admin/setup` go through
that one runner, and the deploy workflow calls `POST /api/setup` automatically after every deploy
(`.github/scripts/apply-migrations.mjs`), so a version that adds a migration upgrades the database
without a manual step.

- Ledger table: `_` + prefix core + `_schema_migrations` — `_ZETA_schema_migrations` for
  `TABLE_PREFIX=ZETA`, `_zeta_schema_migrations` for the default prefix, `_schema_migrations` for
  none. Always through `migrationsTable()` in `worker/src/lib/db.ts`; never build the name by hand.
- History was collapsed: Zeta has no production data, so the old `worker/migrations/0001–0006`
  files and the PRAGMA probing upgrades are gone, replaced by `schema_v1` = the current schema. The
  wrangler `d1 migrations apply` path (`pnpm migrate:*`) is gone too — the setup ledger is the only
  schema path.
- Adding a migration: append at the end (`schema_v2`, `schema_v3`, …); never edit, reorder or rename
  a merged entry (databases that recorded it will not run it again). Keep migrations additive
  (`CREATE TABLE/INDEX IF NOT EXISTS`, `ALTER TABLE … ADD COLUMN`, `INSERT OR IGNORE`) — no drops,
  renames or data rewrites; destructive changes need their own spec.
- Keep migration SQL free of `--` line comments: `exec()` collapses it onto one line (see the runner).
- The guard refuses to migrate when the D1 database already holds a Zeta schema under another prefix,
  and when the resolved prefix's ledger recorded migrations while its tables are missing (drop the
  ledger as well to re-initialise).
- Old, pre-ledger deployments are not upgraded in place: delete their own prefixed tables and the
  ledger table, then run setup again (or stay on the old version). Documented as breaking for
  external self-hosted copies.

## Adding a Queryable D1 Database

1. In the Admin Panel → Databases, click **Add database** and pick a D1 database from the account's list (the app's own database is excluded by default; set the `ALLOW_APP_DB_AS_TARGET` GitHub repo Variable and redeploy to add it — its internal tables then stay read-only and destructive operations are disabled on it)
2. Optionally set a display name and description
3. Grant users access in Admin → Databases → Permissions

No binding or redeploy is required: query targets run over the Cloudflare D1 HTTP API using the `CLOUDFLARE_API_TOKEN` secret and `CF_ACCOUNT_ID` variable. A database registered by the old binding method has no `cf_database_id` and can't be queried until re-linked — use **Link** on the row in Admin → Databases to switch it to the HTTP API (permissions, history and saved runs are kept).
