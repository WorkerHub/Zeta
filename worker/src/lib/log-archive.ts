import type { Env } from '../types'
import { now, tables } from './db'

// ── Driver-log archive (storage cap + 7-day cleanup) ──────────────────────────────────────────
// The archived driver log body lives in livy_batches.log_body (schema_v11). This module owns the
// two body-level decisions: the size cap (how much of a terminal batch's driver log is kept) and
// the retention window (when the body is cleared while the registration row stays).

// Body cap, on the order of the spec's ≤1MB / ≤10000 lines. 512 KB matches the per-run budget
// used for saved notebook results (lib/runs.ts), so an archived log costs at most one run's worth
// of storage.
export const MAX_LOG_BYTES = 512 * 1024
export const MAX_LOG_LINES = 10000

// How long a log body is kept after archiving, matching the History event-log lifetime. The
// periodic cleanup only clears log_body/log_truncated; the livy_batches row itself stays.
export const LOG_RETENTION_SECONDS = 7 * 24 * 60 * 60

// Keeps the tail of `lines` within both caps, on whole-line boundaries so UTF-8 is never split.
// The line cap applies first, then lines are dropped from the front until the joined body fits the
// byte cap. At least one line is always kept: a single line larger than maxBytes is an extreme
// case that would otherwise force an empty (and useless) body.
export function truncateLogTail(
  lines: string[],
  maxBytes: number = MAX_LOG_BYTES,
  maxLines: number = MAX_LOG_LINES
): { lines: string[]; truncated: boolean } {
  if (lines.length === 0) return { lines: [], truncated: false }

  let kept = lines.slice(-maxLines)
  const truncatedByLines = kept.length !== lines.length

  const encoder = new TextEncoder()
  // Byte length of each kept line plus one separator byte per line (except the last): joining the
  // whole kept body once per loop was O(n²) on near-cap logs. Compute per-line lengths once, then
  // walk the prefix to find how many front lines to drop in a single O(n) pass.
  const lineBytes = kept.map((line) => encoder.encode(line).byteLength)
  let totalBytes = lineBytes.reduce((sum, n) => sum + n, 0) + (kept.length - 1)

  let drop = 0
  while (drop < kept.length - 1 && totalBytes > maxBytes) {
    totalBytes -= lineBytes[drop]! + 1
    drop += 1
  }

  kept = kept.slice(drop)
  return { lines: kept, truncated: truncatedByLines || drop > 0 }
}

// Clears archived log bodies older than the retention window, leaving every registration row and
// its status/app_id untouched. Called by the scheduled cleanup (worker/src/index.ts) and the waker
// callback; best-effort so a failed cleanup never fails the caller.
export async function pruneArchivedLogs(env: Env): Promise<void> {
  const T = tables(env)
  await env.DB.prepare(
    `UPDATE ${T.livy_batches} SET log_body = NULL, log_truncated = 0 WHERE log_body IS NOT NULL AND log_archived_at < ?1`
  )
    .bind(now() - LOG_RETENTION_SECONDS)
    .run()
}
