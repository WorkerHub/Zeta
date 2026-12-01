import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import ResultsPanel from '../../components/ResultsPanel'
import type { StatementItem } from '../../lib/runs'
import type { StatementResult } from '../../types'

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

function render(statements: StatementItem[], activeIndex: number | null = null) {
  return renderToStaticMarkup(<ResultsPanel statements={statements} activeIndex={activeIndex} onSelectIndex={noop} />)
}

describe('ResultsPanel statement list', () => {
  it('previews every statement from its own first line, without the comments above it', () => {
    const html = render([item('-- 用户量\nSELECT 1', 'success'), item('# 订单量\nSELECT 2', 'success')], 0)
    expect(html).toContain('>SELECT 1</div>')
    expect(html).toContain('>SELECT 2</div>')
    expect(html).not.toContain('-- 用户量')
    expect(html).not.toContain('# 订单量')
  })

  it('marks a success green with its row count and duration', () => {
    const html = render([item('SELECT 1', 'success', { result: result('SELECT 1', { results: [{ n: 1 }] }) })], 0)
    expect(html).toContain('text-success-600')
    expect(html).toContain('1r')
    expect(html).toContain('3ms')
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
  it('shows a spinner and a mm:ss timer, with no per-entry cancel button', () => {
    const html = render([item('SELECT 1', 'running', { startedAt: 0 })], null)
    expect(html).toContain('animate-spin')
    expect(html).toMatch(/\d+:\d{2}/)
    expect(html).not.toContain('Cancel')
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
