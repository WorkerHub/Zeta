import { describe, it, expect } from 'vitest'
import {
  abortRemaining,
  addRun,
  cacheResults,
  clearRunsState,
  completedStatements,
  emptyRunsState,
  idlePending,
  initStatements,
  receivePage,
  removeRun,
  runningPending,
  runStarted,
  settleRun,
  statementDone,
  statementStarted,
  withCancelling,
} from '../runs'
import type { NotebookRunSummary, StatementResult } from '../../types'

// `at` doubles as the run number
const run = (id: string, at: number, notebook_id = 'nb-1'): NotebookRunSummary => ({
  id,
  seq: at,
  notebook_id,
  database_id: 'db-1',
  database_name: 'one',
  sql: 'SELECT 1',
  statement_count: 1,
  row_count: 1,
  error_count: 0,
  duration_ms: 1,
  storage_truncated: 0,
  results_bytes: 10,
  executed_at: at,
  accessible: true,
})
const ids = (list: NotebookRunSummary[]) => list.map((r) => r.id)

describe('receivePage', () => {
  it('loads the first page and selects the newest run', () => {
    const s = receivePage({ ...emptyRunsState, loading: true }, [run('b', 2), run('a', 1)], true, false)
    expect(ids(s.list)).toEqual(['b', 'a'])
    expect(s).toMatchObject({ selectedRunId: 'b', hasMore: true, loaded: true, loading: false })
  })

  it('appends later pages without duplicates and keeps the selection', () => {
    let s = receivePage(emptyRunsState, [run('c', 3), run('b', 2)], true, false)
    s = { ...s, selectedRunId: 'b' }
    s = receivePage(s, [run('b', 2), run('a', 1)], false, true)
    expect(ids(s.list)).toEqual(['c', 'b', 'a'])
    expect(s.selectedRunId).toBe('b')
    expect(s.hasMore).toBe(false)
  })

  it('keeps a run made here that the server has not stored yet', () => {
    const s = receivePage(addRun(emptyRunsState, run('new', 5)), [run('old', 1)], false, false)
    expect(ids(s.list)).toEqual(['new', 'old'])
    expect(s.selectedRunId).toBe('new')
  })

  it('drops a run made here that is older than the reloaded list (deleted or pruned meanwhile)', () => {
    const s = receivePage(addRun(emptyRunsState, run('gone', 2)), [run('newer', 3)], false, false)
    expect(ids(s.list)).toEqual(['newer'])
    expect(s.selectedRunId).toBe('newer')
  })
})

describe('run list updates', () => {
  it('puts a new run first and selects it', () => {
    const s = addRun(receivePage(emptyRunsState, [run('a', 1)], false, false), run('b', 2))
    expect(ids(s.list)).toEqual(['b', 'a'])
    expect(s.selectedRunId).toBe('b')
  })

  it('keeps the list ordered by number when runs finish out of order', () => {
    let s = receivePage(emptyRunsState, [run('a', 1)], false, false)
    s = addRun(s, run('c', 3))
    s = addRun(s, run('b', 2))
    expect(ids(s.list)).toEqual(['c', 'b', 'a'])
    expect(s.selectedRunId).toBe('b')
  })

  it('selects the next older run when the selected one is removed', () => {
    const base = receivePage(emptyRunsState, [run('c', 3), run('b', 2), run('a', 1)], false, false)
    expect(removeRun({ ...base, selectedRunId: 'b' }, 'b').selectedRunId).toBe('a')
    expect(removeRun({ ...base, selectedRunId: 'a' }, 'a').selectedRunId).toBe('b')
    expect(removeRun({ ...base, selectedRunId: 'c' }, 'a').selectedRunId).toBe('c')
    expect(removeRun(receivePage(emptyRunsState, [run('a', 1)], false, false), 'a').selectedRunId).toBeNull()
  })

  it('clears a notebook', () => {
    const s = clearRunsState({
      ...receivePage(emptyRunsState, [run('a', 1)], true, false),
      loading: true,
      loadError: true,
    })
    expect(s).toMatchObject({
      list: [],
      hasMore: false,
      selectedRunId: null,
      loaded: true,
      loading: false,
      loadError: false,
    })
  })
})

describe('cacheResults', () => {
  it('evicts the least recently used entries beyond the limit', () => {
    let cache = new Map<string, number>()
    for (const key of ['a', 'b', 'c']) cache = cacheResults(cache, key, 1, 3)
    cache = cacheResults(cache, 'a', 2, 3) // touch a
    cache = cacheResults(cache, 'd', 1, 3)
    expect([...cache.keys()]).toEqual(['c', 'a', 'd'])
    expect(cache.get('a')).toBe(2)
  })
})

describe('the run in flight', () => {
  it('turns a settled run into the selected saved one', () => {
    const settled = settleRun(runningPending('one', ['SELECT 1'], 1), {
      run: run('new', 4),
      results: [{ sql: 'SELECT 1', results: [], duration_ms: 1 }],
    })
    expect(settled).toMatchObject({ accepted: true, pending: idlePending })
    if (!settled.accepted) throw new Error('expected the outcome to be accepted')
    const s = addRun(receivePage(emptyRunsState, [run('old', 3)], false, false), settled.run!)
    expect(ids(s.list)).toEqual(['new', 'old'])
    expect(s.selectedRunId).toBe('new')
  })

  it('keeps results the server did not name as transient', () => {
    const results = [{ sql: 'SELECT 1', results: [{ a: 1 }], duration_ms: 2 }]
    expect(settleRun(runningPending('one', ['SELECT 1'], 1), { run: null, results })).toMatchObject({
      accepted: true,
      pending: { running: false, error: '', transient: results },
    })
  })

  it('keeps a reported error', () => {
    expect(settleRun(runningPending('one', ['SELECT 1'], 1), { error: 'boom' })).toMatchObject({
      accepted: true,
      pending: { running: false, error: 'boom', transient: null },
    })
  })

  it('seeds every submitted statement as queued', () => {
    const pending = runningPending('one', ['SELECT 1', 'SELECT 2', 'SELECT 3'], 1)
    expect(pending.running).toBe(true)
    expect(pending.statements).toHaveLength(3)
    expect(pending.statements.every((s) => s.phase === 'queued')).toBe(true)
  })

  it('seeds the predicted run number and lets the server correct it', () => {
    const pending = runningPending('one', ['SELECT 1'], 1)
    expect(pending.seq).toBe(1)
    const named = runStarted(pending, 7)
    expect(named.seq).toBe(7)
    expect(runStarted(named, 7)).toBe(named)
    expect(runStarted(idlePending, 7)).toBe(idlePending)
  })

  // 正在取消… belongs to the run in flight, so it goes away with it
  it('marks the run in flight as cancelling, and can take it back', () => {
    const pending = runningPending('one', ['SELECT 1'], 1)
    const cancelling = withCancelling(pending, true)
    expect(cancelling).toMatchObject({ running: true, cancelling: true })
    expect(withCancelling(cancelling, false)).toMatchObject({ running: true, cancelling: false })
    expect(withCancelling(cancelling, true)).toBe(cancelling)
  })

  it('does not mark a run that is not in flight', () => {
    expect(withCancelling(idlePending, true)).toBe(idlePending)
    expect(withCancelling({ ...idlePending, error: 'boom' }, true)).toEqual({ ...idlePending, error: 'boom' })
  })

  it('lands a cancelled execution as its own outcome', () => {
    const settled = settleRun(withCancelling(runningPending('one', ['SELECT SLEEP(30)'], 1), true), {
      run: run('cancelled', 9),
      results: [{ sql: 'SELECT SLEEP(30)', results: [], duration_ms: 1500, cancelled: true }],
    })
    if (!settled.accepted) throw new Error('expected the outcome to be accepted')
    expect(settled.run?.id).toBe('cancelled')
    expect(settled.pending).toEqual(idlePending)
  })

  it('keeps the terminal statements with results the server did not name', () => {
    const results: StatementResult[] = [{ sql: 'SELECT boom', results: [], duration_ms: 0, error: 'no such column' }]
    const pending = runningPending('one', ['SELECT 1', 'SELECT boom', 'SELECT 3'], 1)
    const done = statementDone(
      statementDone(pending.statements, 0, { sql: 'SELECT 1', results: [{ n: 1 }], duration_ms: 1 }),
      1,
      results[0]!
    )
    const aborted = abortRemaining(done, 2)
    expect(settleRun({ ...pending, statements: aborted }, { run: null, results })).toMatchObject({
      accepted: true,
      pending: { running: false, transient: results, statements: aborted },
    })
  })
})

describe('the per-statement state machine', () => {
  const stmts = ['SELECT 1', 'SELECT 2', 'SELECT 3']

  it('seeds every statement as queued', () => {
    expect(initStatements(stmts).map((s) => s.phase)).toEqual(['queued', 'queued', 'queued'])
  })

  it('flips a statement to running and keeps its startedAt', () => {
    const at = 1_000
    const next = statementStarted(initStatements(stmts), 1, at)
    expect(next[1]).toMatchObject({ phase: 'running', startedAt: at })
    expect(next[0]!.phase).toBe('queued')
  })

  it('lands a success, error and cancelled result by their flags', () => {
    const ok: StatementResult = { sql: 'SELECT 1', results: [{ n: 1 }], duration_ms: 1 }
    const err: StatementResult = { sql: 'SELECT 2', results: [], duration_ms: 0, error: 'boom' }
    const cancel: StatementResult = { sql: 'SELECT 3', results: [], duration_ms: 0, cancelled: true }
    let items = statementDone(initStatements(stmts), 0, ok)
    items = statementDone(items, 1, err)
    items = statementDone(items, 2, cancel)
    expect(items.map((s) => s.phase)).toEqual(['success', 'error', 'cancelled'])
  })

  it('turns only the queued tail into not-run on an early stop', () => {
    let items = statementDone(initStatements(stmts), 0, { sql: 'SELECT 1', results: [], duration_ms: 1 })
    items = statementDone(items, 1, { sql: 'SELECT 2', results: [], duration_ms: 0, error: 'boom' })
    items = abortRemaining(items, 2)
    expect(items.map((s) => s.phase)).toEqual(['success', 'error', 'not_run'])
  })

  it('pads a saved run with not-run entries from the statement count', () => {
    const results: StatementResult[] = [
      { sql: 'SELECT 1', results: [{ n: 1 }], duration_ms: 1 },
      { sql: 'SELECT boom', results: [], duration_ms: 0, error: 'boom' },
    ]
    const items = completedStatements(results, 3)
    expect(items.map((s) => s.phase)).toEqual(['success', 'error', 'not_run'])
    expect(items[2]!.sql).toBe('')
  })
})
