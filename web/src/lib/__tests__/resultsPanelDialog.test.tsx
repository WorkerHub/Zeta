// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import ResultsPanel from '../../components/ResultsPanel'
import type { StatementItem } from '../../lib/runs'
import { setLocale } from '../translations'
import { installRadixPolyfills } from './jsdom-radix'

beforeEach(() => {
  installRadixPolyfills()
  setLocale('en')
})

afterEach(() => {
  cleanup()
  setLocale('en')
})

const success = (sql: string): StatementItem => ({
  sql,
  phase: 'success',
  startedAt: null,
  result: { sql, results: [{ n: 1 }], duration_ms: 3 },
})

describe('ResultsPanel View SQL dialog title', () => {
  it('shows the statement row count and the engine type next to the SQL title', async () => {
    const user = userEvent.setup()
    render(
      <ResultsPanel
        statements={[success('SELECT 1')]}
        activeIndex={0}
        onSelectIndex={() => {}}
        selectedRun={null}
        kind="spark"
      />
    )
    await user.click(screen.getByRole('button', { name: 'View SQL' }))
    const dialog = await screen.findByRole('dialog')
    expect(dialog.textContent).toContain('SQL')
    expect(dialog.textContent).toContain('1 row')
    expect(dialog.textContent).toContain('SparkSQL')
  })

  it('uses the change count when the statement reports changes', async () => {
    const user = userEvent.setup()
    const item: StatementItem = {
      sql: 'UPDATE t SET c = 1',
      phase: 'success',
      startedAt: null,
      result: { sql: 'UPDATE t SET c = 1', results: [], duration_ms: 3, changes: 5 },
    }
    render(
      <ResultsPanel statements={[item]} activeIndex={0} onSelectIndex={() => {}} selectedRun={null} kind="mysql" />
    )
    await user.click(screen.getByRole('button', { name: 'View SQL' }))
    const dialog = await screen.findByRole('dialog')
    expect(dialog.textContent).toContain('5 changes')
    expect(dialog.textContent).toContain('MySQL')
  })

  it('shows a running statement SQL in the dialog without a row or change count', async () => {
    const user = userEvent.setup()
    const running: StatementItem = {
      sql: 'SELECT 1\nFROM t',
      phase: 'running',
      startedAt: 1_760_000_000_000,
      result: null,
    }
    render(
      <ResultsPanel statements={[running]} activeIndex={0} onSelectIndex={() => {}} selectedRun={null} kind="spark" />
    )
    await user.click(screen.getByRole('button', { name: 'View SQL' }))
    const dialog = await screen.findByRole('dialog')
    expect(dialog.textContent).toContain('SELECT 1')
    expect(dialog.textContent).toContain('FROM t')
    expect(dialog.textContent).toContain('SQL')
    expect(dialog.textContent).toContain('SparkSQL')
    expect(dialog.textContent).not.toContain('row')
    expect(dialog.textContent).not.toContain('change')
  })
})
