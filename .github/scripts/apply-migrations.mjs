// Deploy auto-upgrade step (WorkerHub tech-scheme §9 item 4): after `wrangler deploy`, this
// script applies the D1 schema migrations by calling the Worker's own POST /api/setup endpoint over
// its *.workers.dev URL, and fails the Deploy run (fail closed) unless every migration the deployed
// source defines is reported back as applied or skipped. It is idempotent: an up-to-date database
// simply returns every migration as "skipped".
//
// Nothing here re-implements the schema: `worker/src/lib/migrations.ts` is the single source of
// truth, and this script only parses the `name: 'schema_vN'` entries out of it to know what to
// assert. The setup secret travels only in the X-Setup-Secret header and is never printed.
import { readFileSync } from 'node:fs'

const CF_API = 'https://api.cloudflare.com/client/v4'
const MAX_ATTEMPTS = 5
const REQUEST_TIMEOUT_MS = 20_000
const SETUP_TIMEOUT_MS = 15_000

function fail(message) {
  console.error(`::error::apply-migrations: ${message}`)
  process.exit(1)
}

function requiredEnv(name) {
  const value = process.env[name]?.trim()
  if (!value) fail(`${name} is not set`)
  return value
}

const accountId = requiredEnv('CLOUDFLARE_ACCOUNT_ID')
const apiToken = requiredEnv('CLOUDFLARE_API_TOKEN')
const setupSecret = requiredEnv('SETUP_SECRET')

// ── Expected migration names, parsed from the deployed source (never hardcoded) ──────────────
const migrationsSource = readFileSync(new URL('../../worker/src/lib/migrations.ts', import.meta.url), 'utf8')
const expectedMigrations = [
  ...new Set([...migrationsSource.matchAll(/name:\s*['"](schema_v\d+)['"]/g)].map((m) => m[1])),
].sort((a, b) => Number(a.replace(/^schema_v/, '')) - Number(b.replace(/^schema_v/, '')))

if (expectedMigrations.length === 0) fail('no schema_vN migrations found in worker/src/lib/migrations.ts')

// ── Worker name, read from the same wrangler.toml that wrangler deploy just published ─────────
const wranglerToml = readFileSync(new URL('../../worker/wrangler.toml', import.meta.url), 'utf8')
const workerName = wranglerToml.match(/^\s*name\s*=\s*"([^"]+)"/m)?.[1]
if (!workerName) fail('could not read the Worker name from worker/wrangler.toml')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// Cloudflare API client, modelled on worker/src/lib/d1-http.ts. Resource IDs and the token are
// pre-registered as GitHub secret masks, but this function still never echoes them.
async function cfFetch(path, init = {}) {
  const res = await fetch(`${CF_API}${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiToken}`,
      ...(init.headers ?? {}),
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  })
  const body = await res.json().catch(() => null)
  if (!res.ok || body?.success === false) {
    const message = body?.errors?.[0]?.message ?? `HTTP ${res.status}`
    throw new Error(message)
  }
  return body
}

async function main() {
  // §9 item 4 (1)(2): resolve the account's workers.dev subdomain, then make sure the Worker is
  // published on it. Both are required for the setup call to reach the just-deployed Worker.
  const subdomainBody = await cfFetch(`/accounts/${accountId}/workers/subdomain`).catch((err) =>
    fail(`could not resolve the account workers.dev subdomain: ${err.message}`)
  )
  const subdomain = subdomainBody.result?.subdomain
  if (!subdomain) fail('this Cloudflare account has no workers.dev subdomain')

  await cfFetch(`/accounts/${accountId}/workers/scripts/${encodeURIComponent(workerName)}/subdomain`, {
    method: 'POST',
    body: JSON.stringify({ enabled: true }),
  }).catch((err) => fail(`could not enable the ${workerName}.${subdomain}.workers.dev route: ${err.message}`))

  const setupUrl = `https://${workerName}.${subdomain}.workers.dev/api/setup`
  console.log(`Applying D1 migrations via ${setupUrl}`)

  // §9 item 4 (3)(4): POST the setup endpoint with the secret in the header only. Network errors, 429
  // and 5xx retry with backoff (5 attempts, well under a minute); 403 fails immediately.
  let lastStatus = null
  let lastBody = null
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    if (attempt > 1) await sleep(2 ** (attempt - 1) * 1000)

    let res
    try {
      res = await fetch(setupUrl, {
        method: 'POST',
        headers: { 'X-Setup-Secret': setupSecret },
        signal: AbortSignal.timeout(SETUP_TIMEOUT_MS),
      })
    } catch (err) {
      console.log(`attempt ${attempt}/${MAX_ATTEMPTS}: network error (${err instanceof Error ? err.name : 'unknown'})`)
      continue
    }

    lastStatus = res.status
    lastBody = await res.json().catch(() => null)

    if (res.status === 403) {
      fail('POST /api/setup returned 403 (SETUP_SECRET rejected or misconfigured); not retrying.')
    }
    if (res.status === 200) {
      // §9 item 4 (5): every migration the deployed source defines must be present, applied or skipped.
      const migrations = Array.isArray(lastBody?.migrations) ? lastBody.migrations : []
      const present = new Set(migrations.map((m) => m?.name))
      const missing = expectedMigrations.filter((name) => !present.has(name))
      const detail = migrations.map((m) => `${m?.name}=${m?.status}`).join(', ')
      if (missing.length > 0) {
        fail(`setup response is missing migrations: ${missing.join(', ')}`)
      }
      console.log(`D1 migrations applied: ${expectedMigrations.length} present, ${detail}`)
      return
    }
    if (res.status === 429 || res.status >= 500) {
      console.log(`attempt ${attempt}/${MAX_ATTEMPTS}: HTTP ${res.status}, retrying`)
      continue
    }
    fail(`POST /api/setup returned HTTP ${res.status}: ${JSON.stringify(lastBody)}`)
  }

  fail(
    `POST /api/setup did not succeed after ${MAX_ATTEMPTS} attempts (last status: ${lastStatus ?? 'network error'}, body: ${JSON.stringify(lastBody)})`
  )
}

await main()
