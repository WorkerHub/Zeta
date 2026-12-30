// Fills the *_PLACEHOLDER values in wrangler.toml from environment variables. Used by
// .github/workflows/deploy.yml.
//
// Values are written as escaped TOML strings, so characters such as `"`, `\`, `/`, `&` or
// newlines in a variable can never break out of the string or inject extra TOML.
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const PLACEHOLDERS = [
  ['CLOUDFLARE_ACCOUNT_ID_PLACEHOLDER', 'CLOUDFLARE_ACCOUNT_ID'],
  ['D1_DATABASE_NAME_PLACEHOLDER', 'D1_DATABASE_NAME'],
  ['D1_DATABASE_ID_PLACEHOLDER', 'D1_DATABASE_ID'],
  ['KV_NAMESPACE_ID_PLACEHOLDER', 'KV_NAMESPACE_ID'],
  ['CF_ACCOUNT_ID_PLACEHOLDER', 'CLOUDFLARE_ACCOUNT_ID'],
  ['ZETA_APP_DB_ID_PLACEHOLDER', 'D1_DATABASE_ID'],
]

// Optional placeholders never fail the build: an unset or blank GitHub repo Variable is
// injected as its default instead. `ALLOW_APP_DB_AS_TARGET` is read-only and off by default, so
// a deployment that never configures it must still deploy — with the switch clearly off rather
// than an error; its case-insensitive `true` parse belongs to the runtime helper
// (`appDbTargetAllowed` in src/lib/d1-http.ts), so any other value is injected verbatim and
// stays off at runtime. `LIVY_JARS_DIR` defaults to `/data/jars` and is consumed verbatim by
// `livy.ts`; it is a plain var, not a secret.
const OPTIONAL_PLACEHOLDERS = [
  ['ALLOW_APP_DB_AS_TARGET_PLACEHOLDER', 'ALLOW_APP_DB_AS_TARGET', 'false'],
  ['LIVY_JARS_DIR_PLACEHOLDER', 'LIVY_JARS_DIR', '/data/jars'],
  ['SPARK_ALLOWED_LOCATION_PREFIXES_PLACEHOLDER', 'SPARK_ALLOWED_LOCATION_PREFIXES', '/data/spark/external'],
  // R2 bucket name defaults to `zeta` (the project name, non-sensitive): both the [[r2_buckets]]
  // binding and [vars] R2_JAR_BUCKET fall back to it so the binding and the presign path stay in
  // sync. An explicit R2_JAR_BUCKET GitHub Secret overrides both; [vars] is left empty when
  // unset and the runtime falls back to `zeta` (see lib/r2-presign.ts).
  ['R2_BUCKET_NAME_PLACEHOLDER', 'R2_JAR_BUCKET', 'zeta'],
  ['R2_JAR_BUCKET_VAR_PLACEHOLDER', 'R2_JAR_BUCKET', ''],
]

// JSON string escapes (\" \\ \n \uXXXX ...) are all valid in TOML basic strings.
export const tomlString = (value) => JSON.stringify(value)

// tech-scheme §8 three-state scheduling. The committed wrangler.toml always ships `crons = []`;
// at deploy the schedule is materialised from the CRON_SCHEDULE repo Variable depending on
// WAKER_SIGNING_KEY:
//   * signing key unset/empty → official Cron Trigger with the CRON_SCHEDULE entries;
//   * signing key 'false'     → no scheduling (crons stays []);
//   * signing key truthy      → waker owns scheduling, crons stays [].
const CRON_LINE_RE = /^(\s*)crons\s*=\s*\[\s*\]\s*$/m

// Mirrors lib/waker.ts normalizeKey(): non-string / trim-empty / `*_PLACEHOLDER` → null
// (unconfigured). The reserved value `false` is kept verbatim and treated as "disabled".
function normalizeWakerSigningKey(raw) {
  if (typeof raw !== 'string') return null
  const key = raw.trim()
  if (key.length === 0) return null
  if (key.endsWith('_PLACEHOLDER')) return null
  return key
}

export function materializeCrons(toml, env) {
  const schedule = (env.CRON_SCHEDULE ?? '').trim()
  const signingKey = normalizeWakerSigningKey(env.WAKER_SIGNING_KEY)
  const useOfficialCron = signingKey === null && schedule !== ''
  const entries = useOfficialCron
    ? schedule
        .split(',')
        .map((entry) => entry.trim())
        .filter((entry) => entry !== '')
        .map(tomlString)
    : []
  return toml.replace(CRON_LINE_RE, (_match, indent) => `${indent}crons = [${entries.join(', ')}]`)
}

function fillPlaceholder(toml, placeholder, value) {
  const quoted = `"${placeholder}"`
  const parts = toml.split(quoted)
  if (parts.length !== 2) throw new Error(`Expected exactly one ${quoted} in wrangler.toml`)
  // split/join instead of String#replace, which would interpret `$&`, `$'` etc. in the value
  return parts.join(tomlString(value))
}

/**
 * @param {string} template wrangler.toml contents
 * @param {Record<string, string | undefined>} env
 * @returns {{ toml: string }}
 */
export function patchWrangler(template, env) {
  let toml = template
  for (const [placeholder, name] of PLACEHOLDERS) {
    const value = env[name]?.trim()
    if (!value) throw new Error(`${name} is not set`)
    toml = fillPlaceholder(toml, placeholder, value)
  }
  for (const [placeholder, name, fallback] of OPTIONAL_PLACEHOLDERS) {
    toml = fillPlaceholder(toml, placeholder, env[name]?.trim() || fallback)
  }
  return { toml: materializeCrons(toml, env) }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const file = process.argv[2] ?? 'wrangler.toml'
  try {
    const { toml } = patchWrangler(readFileSync(file, 'utf8'), process.env)
    writeFileSync(file, toml)
  } catch (err) {
    console.error(`::error::patch-wrangler: ${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
  }
}
