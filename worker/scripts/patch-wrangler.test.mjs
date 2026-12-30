import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
// The runtime parser, so the injection layer is checked against the code that actually decides
// whether the switch is on instead of a re-implementation of it.
import { appDbTargetAllowed } from '../src/lib/d1-http.ts'
import { patchWrangler } from './patch-wrangler.mjs'

// Line-level view of the output: escaped values never contain a raw newline, so every
// `key = value` line and `[[table]]` header seen here is real TOML structure.
function lines(toml) {
  const tables = []
  const entries = []
  for (const line of toml.split('\n')) {
    const header = line.match(/^\s*\[\[?([^\]]+)\]\]?\s*$/)
    if (header) tables.push(header[1])
    const kv = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+)$/)
    if (kv) entries.push([kv[1], kv[2].startsWith('"') ? JSON.parse(kv[2]) : kv[2]])
  }
  const values = (key) => entries.filter(([k]) => k === key).map(([, v]) => v)
  return { tables, values }
}

const template = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8')
const base = {
  CLOUDFLARE_ACCOUNT_ID: '0123456789abcdef0123456789abcdef',
  D1_DATABASE_NAME: 'zeta-db',
  D1_DATABASE_ID: '11111111-2222-3333-4444-555555555555',
  KV_NAMESPACE_ID: 'fedcba9876543210fedcba9876543210',
  R2_JAR_BUCKET: 'my-jar-bucket',
}

describe('patchWrangler', () => {
  it('fills every placeholder', () => {
    const { toml } = patchWrangler(template, base)
    expect(toml).not.toContain('PLACEHOLDER')
    const { values } = lines(toml)
    expect(values('account_id')).toEqual([base.CLOUDFLARE_ACCOUNT_ID])
    expect(values('database_name')).toEqual(['zeta-db'])
    expect(values('database_id')).toEqual([base.D1_DATABASE_ID])
    expect(values('id')).toEqual([base.KV_NAMESPACE_ID])
    expect(values('CF_ACCOUNT_ID')).toEqual([base.CLOUDFLARE_ACCOUNT_ID])
    expect(values('ZETA_APP_DB_ID')).toEqual([base.D1_DATABASE_ID])
    expect(values('R2_JAR_BUCKET')).toEqual(['my-jar-bucket'])
    expect(values('bucket_name')).toEqual(['my-jar-bucket'])
    expect(values('binding')).toEqual(['ASSETS', 'DB', 'KV', 'SPARK_JARS'])
    // Optional placeholder falls back to its fail-closed default when unset
    expect(values('ALLOW_APP_DB_AS_TARGET')).toEqual(['false'])
    expect(values('LIVY_JARS_DIR')).toEqual(['/data/jars'])
    expect(values('SPARK_ALLOWED_LOCATION_PREFIXES')).toEqual(['/data/spark/external'])
  })

  it('keeps hostile values inside their TOML strings', () => {
    const evil = 'a/b&c\\d$&$\'"\nmain = "evil.js"\n[[d1_databases]]\nbinding = "X'
    const { toml } = patchWrangler(template, { ...base, D1_DATABASE_NAME: evil })
    const { tables, values } = lines(toml)
    expect(values('main')).toEqual(['src/index.ts'])
    expect(tables.filter((t) => t === 'd1_databases')).toHaveLength(1)
    expect(values('binding')).toEqual(['ASSETS', 'DB', 'KV', 'SPARK_JARS'])
    expect(values('database_name')).toEqual([evil])
    expect(values('database_id')).toEqual([base.D1_DATABASE_ID])
  })

  it('fails when a required variable is missing', () => {
    expect(() => patchWrangler(template, { ...base, D1_DATABASE_ID: ' ' })).toThrow(/D1_DATABASE_ID/)
  })

  it('fails when the template has already been patched', () => {
    const { toml } = patchWrangler(template, base)
    expect(() => patchWrangler(toml, base)).toThrow(/Expected exactly one/)
  })
})

// ALLOW_APP_DB_AS_TARGET is optional: unlike the other placeholders, a missing value must not
// fail the deploy. It is injected as "false" (fail closed) and the runtime helper keeps the
// final say — so the four runtime scenarios are asserted end-to-end, injected value included.
describe('ALLOW_APP_DB_AS_TARGET injection', () => {
  const injected = (allow) => {
    const { toml } = patchWrangler(template, { ...base, ALLOW_APP_DB_AS_TARGET: allow })
    return lines(toml).values('ALLOW_APP_DB_AS_TARGET')
  }
  const allowed = (allow) => appDbTargetAllowed({ ALLOW_APP_DB_AS_TARGET: injected(allow)[0] })

  it('injects "false" when the variable is unset', () => {
    expect(injected(undefined)).toEqual(['false'])
    expect(allowed(undefined)).toBe(false)
    // The rest of the placeholders are still filled, i.e. the deploy does not fail
    expect(patchWrangler(template, base).toml).not.toContain('PLACEHOLDER')
  })

  it('injects "false" when the variable is blank', () => {
    expect(injected('')).toEqual(['false'])
    expect(injected('   ')).toEqual(['false'])
    expect(allowed('   ')).toBe(false)
  })

  it('injects "true" as-is and the runtime turns the switch on', () => {
    expect(injected('true')).toEqual(['true'])
    expect(allowed('true')).toBe(true)
  })

  it('trims but does not lowercase, so " TRUE " is still on at runtime', () => {
    expect(injected(' TRUE ')).toEqual(['TRUE'])
    expect(allowed(' TRUE ')).toBe(true)
  })

  it('injects any other value verbatim, which the runtime reads as off', () => {
    expect(injected('1')).toEqual(['1'])
    expect(allowed('1')).toBe(false)
    expect(injected('yes')).toEqual(['yes'])
    expect(allowed('yes')).toBe(false)
    expect(injected('false')).toEqual(['false'])
    expect(allowed('false')).toBe(false)
    expect(injected('true-ish')).toEqual(['true-ish'])
    expect(allowed('true-ish')).toBe(false)
  })

  it('still fails when a required variable is missing', () => {
    const { D1_DATABASE_ID: _omitted, ...withoutDbId } = base
    expect(() => patchWrangler(template, withoutDbId)).toThrow(/D1_DATABASE_ID/)
  })
})

// LIVY_JARS_DIR is optional like ALLOW_APP_DB_AS_TARGET, but its default is a team-level path
// rather than an off switch: an unset/blank Variable injects "/data/jars", and any set value is
// injected verbatim for the runtime (src/routes/livy.ts) to use.
describe('LIVY_JARS_DIR injection', () => {
  const injected = (value) => {
    const { toml } = patchWrangler(template, { ...base, LIVY_JARS_DIR: value })
    return lines(toml).values('LIVY_JARS_DIR')
  }

  it('injects "/data/jars" when the variable is unset', () => {
    expect(injected(undefined)).toEqual(['/data/jars'])
  })

  it('injects "/data/jars" when the variable is blank', () => {
    expect(injected('')).toEqual(['/data/jars'])
    expect(injected('   ')).toEqual(['/data/jars'])
  })

  it('injects a configured directory verbatim', () => {
    expect(injected('/team/jars')).toEqual(['/team/jars'])
    expect(injected('/team/jars/')).toEqual(['/team/jars/'])
  })

  it('still fills every other placeholder when only LIVY_JARS_DIR is set', () => {
    expect(patchWrangler(template, { ...base, LIVY_JARS_DIR: '/team/jars' }).toml).not.toContain('PLACEHOLDER')
  })
})

describe('SPARK_ALLOWED_LOCATION_PREFIXES injection', () => {
  const injected = (value) => {
    const { toml } = patchWrangler(template, { ...base, SPARK_ALLOWED_LOCATION_PREFIXES: value })
    return lines(toml).values('SPARK_ALLOWED_LOCATION_PREFIXES')
  }

  it('injects "/data/spark/external" when the variable is unset or blank', () => {
    expect(injected(undefined)).toEqual(['/data/spark/external'])
    expect(injected('')).toEqual(['/data/spark/external'])
    expect(injected('   ')).toEqual(['/data/spark/external'])
  })

  it('injects configured comma-separated prefixes or "false" verbatim', () => {
    expect(injected('/data/spark/external,s3a://bucket/ext')).toEqual(['/data/spark/external,s3a://bucket/ext'])
    expect(injected('false')).toEqual(['false'])
  })
})

// R2_JAR_BUCKET is optional with a non-secret default `zeta`: the [[r2_buckets]] binding and
// [vars] R2_JAR_BUCKET both fall back to `zeta` (or the empty var, resolved to `zeta` at runtime),
// so the binding and the presign path always target the same bucket.
describe('R2_JAR_BUCKET injection', () => {
  const injected = (value) => {
    const { toml } = patchWrangler(template, { ...base, R2_JAR_BUCKET: value })
    return lines(toml).values
  }

  it('injects the binding default "zeta" and an empty runtime var when unset', () => {
    const values = injected(undefined)
    expect(values('bucket_name')).toEqual(['zeta'])
    expect(values('R2_JAR_BUCKET')).toEqual([''])
  })

  it('injects the configured bucket name into both the binding and the runtime var', () => {
    const values = injected('my-jar-bucket')
    expect(values('bucket_name')).toEqual(['my-jar-bucket'])
    expect(values('R2_JAR_BUCKET')).toEqual(['my-jar-bucket'])
  })
})

describe('CRON_SCHEDULE / WAKER_SIGNING_KEY materialization', () => {
  it('materialises the official Cron Trigger when no signing key is set', () => {
    const { toml } = patchWrangler(template, { ...base, CRON_SCHEDULE: '0 0 * * *' })
    expect(toml).toContain('crons = ["0 0 * * *"]')
  })

  it('keeps crons empty when WAKER_SIGNING_KEY is "false" (no scheduling)', () => {
    const { toml } = patchWrangler(template, { ...base, CRON_SCHEDULE: '0 0 * * *', WAKER_SIGNING_KEY: 'false' })
    expect(toml).toContain('crons = []')
  })

  it('treats a placeholder signing key as unconfigured (official Cron)', () => {
    const { toml } = patchWrangler(template, {
      ...base,
      CRON_SCHEDULE: '0 0 * * *',
      WAKER_SIGNING_KEY: 'WAKER_SIGNING_KEY_PLACEHOLDER',
    })
    expect(toml).toContain('crons = ["0 0 * * *"]')
  })

  it('keeps crons empty when a signing key is set (waker owns scheduling)', () => {
    const { toml } = patchWrangler(template, { ...base, CRON_SCHEDULE: '0 0 * * *', WAKER_SIGNING_KEY: 'secret' })
    expect(toml).toContain('crons = []')
  })

  it('keeps crons empty when CRON_SCHEDULE is unset', () => {
    const { toml } = patchWrangler(template, base)
    expect(toml).toContain('crons = []')
  })

  it('supports multiple comma-separated schedules', () => {
    const { toml } = patchWrangler(template, { ...base, CRON_SCHEDULE: '0 0 * * *, 30 * * * *' })
    expect(toml).toContain('crons = ["0 0 * * *", "30 * * * *"]')
  })
})
