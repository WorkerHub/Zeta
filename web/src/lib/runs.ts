import type { NotebookRunSummary, StatementResult } from '../types'

// ── Per-notebook state of the saved runs and of the run in flight ────────────
// (see hooks/useNotebookRuns.ts)

export const RUN_PAGE_SIZE = 50
// Run results kept in memory; older ones are fetched again when selected
export const RESULT_CACHE_SIZE = 20

export interface NotebookRunsState {
  list: NotebookRunSummary[] // newest (highest number) first
  hasMore: boolean
  loaded: boolean
  loading: boolean
  loadError: boolean
  selectedRunId: string | null
}

export const emptyRunsState: NotebookRunsState = {
  list: [],
  hasMore: false,
  loaded: false,
  loading: false,
  loadError: false,
  selectedRunId: null,
}

const withSelection = (s: NotebookRunsState): NotebookRunsState =>
  s.selectedRunId && s.list.some((r) => r.id === s.selectedRunId) ? s : { ...s, selectedRunId: s.list[0]?.id ?? null }

// A page from the server. The first page replaces the list but keeps runs made here that the
// server has not stored yet (they are saved in the background); later pages are appended. Selects
// the newest run when none is selected.
export function receivePage(
  s: NotebookRunsState,
  page: NotebookRunSummary[],
  hasMore: boolean,
  append: boolean
): NotebookRunsState {
  const known = new Set(page.map((r) => r.id))
  let list: NotebookRunSummary[]
  if (append) {
    list = [...s.list, ...page.filter((r) => !s.list.some((x) => x.id === r.id))]
  } else {
    const newest = page[0]?.seq ?? 0
    list = [...s.list.filter((r) => !known.has(r.id) && r.seq > newest), ...page]
  }
  return withSelection({ ...s, list, hasMore, loaded: true, loading: false, loadError: false })
}

// A run just made in this tab joins the list by its number (normally first) and becomes the
// selected one
export function addRun(s: NotebookRunsState, run: NotebookRunSummary): NotebookRunsState {
  const list = [run, ...s.list.filter((r) => r.id !== run.id)].sort((a, b) => b.seq - a.seq)
  return { ...s, list, selectedRunId: run.id }
}

// Removing the selected run selects the one that took its place (the next older, else the newest)
export function removeRun(s: NotebookRunsState, runId: string): NotebookRunsState {
  const idx = s.list.findIndex((r) => r.id === runId)
  if (idx === -1) return s
  const list = s.list.filter((r) => r.id !== runId)
  if (s.selectedRunId !== runId) return { ...s, list }
  return { ...s, list, selectedRunId: (list[idx] ?? list[idx - 1])?.id ?? null }
}

// ── The run in flight ────────────────────────────────────────────────────────

// One statement of the run in flight, as the per-statement sidebar shows it. The list is seeded at
// `runningPending` (all queued) and driven by the stream's events: `statement_started` flips one to
// running, `statement_done` lands its result (success / error / cancelled), and an early stop turns
// the never-started tail into `not_run`.
export type StatementPhase = 'queued' | 'running' | 'success' | 'error' | 'cancelled' | 'not_run'

export interface StatementItem {
  sql: string
  phase: StatementPhase
  startedAt: number | null
  result: StatementResult | null
}

export function initStatements(statements: string[]): StatementItem[] {
  return statements.map((sql) => ({ sql, phase: 'queued', startedAt: null, result: null }))
}

export function statementStarted(items: StatementItem[], index: number, now = Date.now()): StatementItem[] {
  if (index < 0 || index >= items.length) return items
  const next = items.slice()
  next[index] = { ...next[index]!, phase: 'running', startedAt: now }
  return next
}

export function statementDone(items: StatementItem[], index: number, result: StatementResult): StatementItem[] {
  if (index < 0 || index >= items.length) return items
  const phase: StatementPhase = result.error ? 'error' : result.cancelled ? 'cancelled' : 'success'
  const next = items.slice()
  next[index] = { sql: result.sql || next[index]!.sql, phase, startedAt: next[index]!.startedAt, result }
  return next
}

export function abortRemaining(items: StatementItem[], fromIndex: number): StatementItem[] {
  const next = items.slice()
  for (let i = fromIndex; i < next.length; i++) {
    if (next[i]!.phase === 'queued') next[i] = { ...next[i]!, phase: 'not_run' }
  }
  return next
}

// The per-statement list of a run that already finished (a saved run reopened from history, or its
// cached results): the attempted statements read from their entries, the skipped tail padded as
// `not_run` (its SQL is not stored, so it only keeps its number).
export function completedStatements(results: StatementResult[], statementCount: number): StatementItem[] {
  const items: StatementItem[] = results.map((result) => ({
    sql: result.sql,
    phase: result.error ? 'error' : result.cancelled ? 'cancelled' : 'success',
    startedAt: null,
    result,
  }))
  while (items.length < statementCount) {
    items.push({ sql: '', phase: 'not_run', startedAt: null, result: null })
  }
  return items
}

// A run in progress, or what one left behind when the server did not name it: an error message,
// or results that were not stored as a run (transient). `databaseName` is the database the run was
// started on. `statements` is the live per-statement state while the run is in flight and its
// terminal state once a transient run settles. `cancelling` is set while the cancel signal is on
// its way — the run itself is still in flight until its response lands.
export interface PendingRun {
  running: boolean
  cancelling: boolean
  error: string
  transient: StatementResult[] | null
  statements: StatementItem[]
  databaseName: string
  // The run's number within its notebook. It is predicted when the run starts (`list[0].seq + 1`)
  // so the current-round tab shows a number immediately; the batch `started` event or the saved
  // run's summary then corrects it with the server's real number.
  seq: number | null
}

export const idlePending: PendingRun = {
  running: false,
  cancelling: false,
  error: '',
  transient: null,
  statements: [],
  databaseName: '',
  seq: null,
}

export const runningPending = (databaseName: string, statements: string[], seq: number): PendingRun => ({
  running: true,
  cancelling: false,
  error: '',
  transient: null,
  statements: initStatements(statements),
  databaseName,
  seq,
})

// The server named the in-flight run (the batch `started` event carries its number): the history
// strip's current-round tab now shows the real number instead of the prediction made at start.
export function runStarted(pending: PendingRun, seq: number): PendingRun {
  if (!pending.running || pending.seq === seq) return pending
  return { ...pending, seq }
}

// The cancel signal is in flight: the button says so, the run keeps running. A run that is not in
// flight is returned untouched, so a late write cannot make an idle notebook look like it is
// cancelling something.
export function withCancelling(pending: PendingRun, cancelling: boolean): PendingRun {
  return pending.running && pending.cancelling !== cancelling ? { ...pending, cancelling } : pending
}

export type RunOutcome =
  | {
      run: NotebookRunSummary | null
      results: StatementResult[]
    }
  | { error: string }

// Applies a run's outcome only while that notebook's run is still in flight: a response arriving
// after the page dropped the request (a notebook deleted, the page left) is rejected. A cancelled
// execution is an outcome like any other — its `cancelled: true` response is expected and lands.
export type SettledRun =
  | { accepted: false; pending: PendingRun }
  | { accepted: true; pending: PendingRun; run: NotebookRunSummary | null; results: StatementResult[] }

export function settleRun(pending: PendingRun, outcome: RunOutcome): SettledRun {
  if (!pending.running) return { accepted: false, pending }
  if ('error' in outcome)
    return { accepted: true, pending: { ...idlePending, error: outcome.error }, run: null, results: [] }
  if (!outcome.run)
    return {
      accepted: true,
      pending: {
        ...idlePending,
        transient: outcome.results,
        statements: pending.statements,
      },
      run: null,
      results: outcome.results,
    }
  return { accepted: true, pending: idlePending, run: outcome.run, results: outcome.results }
}

export function clearRunsState(s: NotebookRunsState): NotebookRunsState {
  // Also settles a page that was in flight when the clear happened (its response is dropped)
  return { ...s, list: [], hasMore: false, loaded: true, loading: false, loadError: false, selectedRunId: null }
}

// Stores `value` as the most recently used entry, evicting the least recently used beyond `max`
export function cacheResults<V>(cache: Map<string, V>, key: string, value: V, max = RESULT_CACHE_SIZE): Map<string, V> {
  const next = new Map(cache)
  next.delete(key)
  next.set(key, value)
  for (const oldest of next.keys()) {
    if (next.size <= max) break
    next.delete(oldest)
  }
  return next
}
