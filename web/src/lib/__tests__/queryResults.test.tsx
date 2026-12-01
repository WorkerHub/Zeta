import { describe, it, expect, afterEach } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import QueryResults from '../../components/QueryResults'
import { setLocale, t } from '../translations'
import type { StatementItem } from '../../lib/runs'
import type { NotebookRunSummary, StatementResult } from '../../types'

afterEach(() => setLocale('en'))

const noop = () => {}

const run = (id: string, seq: number): NotebookRunSummary => ({
  id,
  seq,
  notebook_id: 'nb-1',
  database_id: 'db-1',
  database_name: 'one',
  sql: 'SELECT 1',
  statement_count: 1,
  row_count: 1,
  error_count: 0,
  duration_ms: 3,
  storage_truncated: 0,
  results_bytes: 10,
  executed_at: 1_760_000_000_000,
  accessible: true,
})

const row: StatementResult = { sql: 'SELECT 1', results: [{ n: 7 }], duration_ms: 3 }
const oldRun = run('run-1', 1)
const successItem: StatementItem = { sql: 'SELECT 1', phase: 'success', startedAt: null, result: row }

function render(props: Partial<Parameters<typeof QueryResults>[0]> = {}) {
  return renderToStaticMarkup(
    <QueryResults
      running={false}
      cancelling={false}
      runError=""
      transient={null}
      statements={[successItem]}
      selectedRun={oldRun}
      activeIndex={0}
      onSelectIndex={noop}
      runList={[oldRun]}
      pendingRun={null}
      hasMore={false}
      listLoading={false}
      listError={false}
      onSelectRun={noop}
      onLoadMore={noop}
      onDeleteRun={noop}
      onCancelRun={noop}
      {...props}
    />
  )
}

describe('QueryResults run history strip', () => {
  it('shows the strip for a selected saved run', () => {
    expect(render()).toContain(`aria-label="${t('runs.tablist')}"`)
  })

  it('keeps the strip while a run is in flight, with the current round as the selected tab', () => {
    const html = render({
      running: true,
      selectedRun: oldRun,
      statements: [],
      pendingRun: { databaseName: 'one', seq: 4 },
    })
    expect(html).toContain(`aria-label="${t('runs.tablist')}"`)
    expect(html).toContain(`id="run-tab-in-flight"`)
    expect(html).toContain('aria-selected="true"')
    expect(html).toContain('#4')
  })
})

describe('QueryResults while a run is in flight', () => {
  it('does not restate the running SQL', () => {
    const html = render({ running: true, selectedRun: null, statements: [] })
    expect(html).not.toContain(t('results.running_sql'))
    expect(html).not.toContain(t('results.running_sql_statements', { n: 2 }))
  })

  it('renders the per-statement panel with the statements it is handed', () => {
    const html = render({ running: true, selectedRun: null, statements: [successItem] })
    expect(html).toContain('<table')
  })
})

describe('QueryResults whole-run error', () => {
  it('shows the error body without a title line', () => {
    const html = render({ runError: 'SQL error: no such column', selectedRun: null })
    expect(html).toContain('SQL error: no such column')
    expect(html).not.toContain('>Error<')
  })
})
