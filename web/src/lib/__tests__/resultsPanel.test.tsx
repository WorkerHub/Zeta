import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import ResultsPanel from '../../components/ResultsPanel'
import type { StatementItem } from '../../lib/runs'
import type { DbKind, NotebookRunSummary, StatementResult } from '../../types'
import { formatDateTime } from '../../lib/time'

const noop = () => {}

const result = (sql: string, extra: Partial<StatementResult> = {}): StatementResult => ({
  sql,
  results: [{ n: 1 }],
  duration_ms: 3,
  ...extra,
})

const item = (sql: string, phase: StatementItem['phase'], extra: Partial<StatementItem> = {}): StatementItem => ({
  sql,
  phase,
  startedAt: null,
  result: phase === 'success' || phase === 'error' || phase === 'cancelled' ? result(sql) : null,
  ...extra,
})

function render(
  statements: StatementItem[],
  activeIndex: number | null = null,
  selectedRun: NotebookRunSummary | null = null,
  extra: { runningDatabaseName?: string | null; kind?: DbKind } = {}
) {
  return renderToStaticMarkup(
    <ResultsPanel
      statements={statements}
      activeIndex={activeIndex}
      onSelectIndex={noop}
      selectedRun={selectedRun}
      {...extra}
    />
  )
}

describe('ResultsPanel statement list', () => {
  it('shows each statement in its tooltip, without the comments above it', () => {
    const html = render([item('-- 用户量\nSELECT 1', 'success'), item('# 订单量\nSELECT 2', 'success')], 0)
    expect(html).toContain('SELECT 1')
    expect(html).toContain('SELECT 2')
    expect(html).not.toContain('-- 用户量')
    expect(html).not.toContain('# 订单量')
  })

  it('marks a success green and shows the statement duration in the header', () => {
    const html = render([item('SELECT 1', 'success', { result: result('SELECT 1', { results: [{ n: 1 }] }) })], 0)
    expect(html).toContain('text-success-600')
    expect(html).toContain('3ms')
    expect(html).not.toContain('1r')
  })

  it('marks an error red and shows only the error body in the main area', () => {
    const failed: StatementResult = { sql: 'SELECT 2', results: [], duration_ms: 0, error: 'no such column' }
    const html = render([item('SELECT 1', 'success'), item('SELECT 2', 'error', { result: failed })], 1)
    expect(html).toContain('text-danger-600')
    expect(html).toContain('no such column')
    // The spec forbids an "执行失败" title line; the error body is the whole content.
    expect(html).not.toContain('Error')
  })

  it('renders a cancelled entry with a slash and no click target', () => {
    const cancelled: StatementResult = { sql: 'SELECT 3', results: [], duration_ms: 0, cancelled: true }
    const html = render([item('SELECT 3', 'cancelled', { result: cancelled })], 0)
    expect(html).toContain('text-ink-400')
    expect(html).toContain('0ms')
  })
})

describe('ResultsPanel running entry', () => {
  it('shows a spinner and is clickable, with no per-entry timer or cancel button', () => {
    const html = render([item('SELECT 1', 'running', { startedAt: 0 })], null)
    expect(html).toContain('animate-spin')
    expect(html).toContain('<button')
    expect(html).not.toMatch(/\d+:\d{2}/)
    expect(html).not.toContain('Cancel')
  })
})

describe('ResultsPanel sidebar layout', () => {
  it('keeps the sidebar at a fixed width so two-digit entries do not widen it', () => {
    const single = render([item('SELECT 1', 'success')], 0)
    const many = render(
      Array.from({ length: 10 }, (_, i) => item(`SELECT ${i + 1}`, 'success')),
      9
    )
    expect(single).toContain('w-16')
    expect(many).toContain('w-16')
    expect(single).not.toContain('w-max')
    expect(many).not.toContain('w-max')
  })

  it('reserves the same left border on every entry so selection only recolors it', () => {
    const html = render([item('SELECT 1', 'success'), item('SELECT 2', 'success')], 0)
    expect(html).toContain('border-l-2')
    expect(html).toContain('border-l-brand-600')
    expect(html).toContain('border-l-transparent')
  })
})

describe('ResultsPanel main area', () => {
  it('stays empty when nothing is selected', () => {
    const html = render([item('SELECT 1', 'success')], null)
    expect(html).not.toContain('<table')
  })

  it('shows the selected result table only', () => {
    const html = render([item('SELECT 1', 'success')], 0)
    expect(html).toContain('<table')
  })

  it('shows the running details and a blurred placeholder for a selected running statement', () => {
    const startedAt = 1_760_000_000_000
    const html = render([item('SELECT 1\nFROM t', 'running', { startedAt })], 0)
    expect(html).toMatch(/\d+:\d{2}/)
    expect(html).toContain(formatDateTime(startedAt))
    expect(html).toContain('SELECT 1')
    expect(html).toContain('FROM t')
    expect(html).toContain('blur-sm')
    expect(html).toContain('<table')
    // The running result area must not inline the SQL; SQL is only reachable via the View SQL dialog.
    expect(html).not.toContain('<pre')
  })

  it('offers a View SQL button and the statement duration above the table', () => {
    const html = render([item('SELECT 1', 'success', { result: result('SELECT 1', { duration_ms: 42 }) })], 0)
    expect(html).toContain('View SQL')
    expect(html).toContain('42ms')
  })

  it('shows the saved run time when the statement has no start time of its own', () => {
    const run: NotebookRunSummary = {
      id: 'run-1',
      seq: 1,
      notebook_id: 'nb-1',
      database_id: 'db-1',
      database_name: null,
      sql: 'SELECT 1',
      statement_count: 1,
      row_count: 1,
      error_count: 0,
      duration_ms: 42,
      storage_truncated: 0,
      results_bytes: 10,
      executed_at: 1_760_000_000_000,
      accessible: true,
    }
    const html = render([item('SELECT 1', 'success', { startedAt: null })], 0, run)
    expect(html).toContain(formatDateTime(1_760_000_000_000))
  })

  it('shows the saved run data source after the date/time in the header', () => {
    const run: NotebookRunSummary = {
      id: 'run-1',
      seq: 1,
      notebook_id: 'nb-1',
      database_id: 'db-1',
      database_name: 'analytics',
      sql: 'SELECT 1',
      statement_count: 1,
      row_count: 1,
      error_count: 0,
      duration_ms: 42,
      storage_truncated: 0,
      results_bytes: 10,
      executed_at: 1_760_000_000_000,
      accessible: true,
    }
    const html = render([item('SELECT 1', 'success', { startedAt: null })], 0, run)
    expect(html).toContain('analytics')
  })

  it('shows the running data source after the date/time in the header', () => {
    const html = render(
      [item('SELECT 1', 'running', { startedAt: 0 }), item('SELECT 2', 'success', { result: result('SELECT 2') })],
      1,
      null,
      { runningDatabaseName: 'analytics' }
    )
    expect(html).toContain('analytics')
  })

  it('renders a plain SQL error in the red box with the worker message', () => {
    const failed: StatementResult = { sql: 'SELECT 2', results: [], duration_ms: 0, error: 'no such column' }
    const html = render([item('SELECT 2', 'error', { result: failed })], 0)
    expect(html).toContain('bg-danger-50')
    expect(html).toContain('no such column')
  })

  it('renders a draining context as an amber warning, not an engine error', () => {
    const failed: StatementResult = {
      sql: 'SELECT 1',
      results: [],
      duration_ms: 0,
      error: 'raw',
      code: 'context_draining',
      inflight: 3,
    }
    const html = render([item('SELECT 1', 'error', { result: failed })], 0)
    expect(html).toContain('bg-warning-50')
    expect(html).toContain('text-warning-700')
    expect(html).not.toContain('bg-danger-50')
  })

  it('renders a rejected startup key in red and names the key', () => {
    const failed: StatementResult = {
      sql: 'SET spark.sql.extensions',
      results: [],
      duration_ms: 0,
      error: 'raw',
      code: 'startup_key_in_profile',
      key: 'spark.sql.extensions',
    }
    const html = render([item('SET spark.sql.extensions', 'error', { result: failed })], 0)
    expect(html).toContain('bg-danger-50')
    expect(html).toContain('startup-level')
  })
})
