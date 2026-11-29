// ── Spark batch-job submission helpers (SPEC 2026-11-29, frontend side) ───────
// Pure derivations for the new two-page Livy batch flow: comma-list parsing,
// Spark memory sizes, and the conf keys that belong in the Resources section
// instead of the free-form conf editor.

/** Split a comma-separated list of URLs / allowlisted file names; blanks are dropped. */
export function parseCsvList(value: string): string[] {
  return value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
}

const MEMORY_RE = /^([0-9]+(?:\.[0-9]+)?)([kKmMgGtT]?)$/
const MEMORY_UNITS: Record<string, number> = {
  '': 1,
  k: 1024,
  m: 1024 ** 2,
  g: 1024 ** 3,
  t: 1024 ** 4,
}

/** Parse a Spark memory size like `4g` into bytes; null when it is not a valid size. */
export function parseSparkMemory(value: string): number | null {
  const match = MEMORY_RE.exec(value.trim())
  if (!match) return null
  const number = Number(match[1])
  const unit = (match[2] ?? '').toLowerCase()
  return number * (MEMORY_UNITS[unit] ?? 1)
}

/** The executor-memory ceiling the submit form enforces on the client (§资源区). */
export const EXECUTOR_MEMORY_LIMIT = parseSparkMemory('1.5g')

/** conf keys the Resources section owns; the advanced editor must not accept them. */
export const RESERVED_CONF_KEYS = ['spark.driver.memory', 'spark.executor.memory'] as const

/** The History Server application page for a parsed Spark appId, opened in a new tab. */
export function historyServerAppUrl(appId: string): string {
  return `/spark-history/history/${encodeURIComponent(appId)}/`
}
