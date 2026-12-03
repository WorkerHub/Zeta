// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render } from '@testing-library/react'
import ResultTable from '../../components/ResultTable'
import { setLocale, t } from '../translations'

afterEach(() => {
  cleanup()
  setLocale('en')
})

describe('ResultTable row numbers', () => {
  it('renders the empty state without a table when there are no rows', () => {
    const { container } = render(<ResultTable rows={[]} />)
    expect(container.querySelector('table')).toBeNull()
    expect(container.textContent).toContain(t('results.no_rows'))
  })

  it('adds a narrow, muted # column on the far left numbered from 1', () => {
    const { container } = render(
      <ResultTable
        rows={[
          { id: 101, name: 'alice' },
          { id: 102, name: 'bob' },
          { id: 103, name: 'carol' },
        ]}
      />
    )

    const table = container.querySelector('table')
    expect(table).not.toBeNull()
    expect(table?.className).toContain('tnum')

    const headers = Array.from(container.querySelectorAll('thead th'))
    expect(headers.map((th) => th.textContent)).toEqual(['#', 'id', 'name'])
    expect(headers[0]?.className).toContain('w-px')
    expect(headers[0]?.className).toContain('text-ink-400')
    expect(headers[0]?.className).toContain('select-none')

    const bodyRows = Array.from(container.querySelectorAll('tbody tr'))
    expect(bodyRows).toHaveLength(3)
    expect(bodyRows.map((tr) => Array.from(tr.querySelectorAll('td')).map((td) => td.textContent))).toEqual([
      ['1', '101', 'alice'],
      ['2', '102', 'bob'],
      ['3', '103', 'carol'],
    ])

    for (const tr of bodyRows) {
      const rowNumCell = tr.querySelector('td')
      expect(rowNumCell?.className).toContain('w-px')
      expect(rowNumCell?.className).toContain('text-ink-400')
      expect(rowNumCell?.className).toContain('text-right')
      expect(rowNumCell?.className).toContain('select-none')
    }
  })

  it('keeps row numbering independent of a data column named #', () => {
    const { container } = render(
      <ResultTable
        rows={[
          { '#': 'x', value: null },
          { '#': 'y', value: { ok: true } },
        ]}
      />
    )

    const headers = Array.from(container.querySelectorAll('thead th'))
    expect(headers.map((th) => th.textContent)).toEqual(['#', '#', 'value'])

    const bodyRows = Array.from(container.querySelectorAll('tbody tr'))
    expect(bodyRows.map((tr) => Array.from(tr.querySelectorAll('td')).map((td) => td.textContent))).toEqual([
      ['1', 'x', 'NULL'],
      ['2', 'y', '{"ok":true}'],
    ])
  })

  it('numbers each ResultTable instance from 1 independently for batch statements', () => {
    const { container } = render(
      <div>
        <ResultTable rows={[{ col: 'a' }, { col: 'b' }]} />
        <ResultTable rows={[{ col: 'c' }, { col: 'd' }, { col: 'e' }]} />
      </div>
    )

    const tables = Array.from(container.querySelectorAll('table'))
    expect(tables).toHaveLength(2)

    const firstNums = Array.from(tables[0]?.querySelectorAll('tbody tr td:first-child') ?? []).map(
      (td) => td.textContent
    )
    const secondNums = Array.from(tables[1]?.querySelectorAll('tbody tr td:first-child') ?? []).map(
      (td) => td.textContent
    )

    expect(firstNums).toEqual(['1', '2'])
    expect(secondNums).toEqual(['1', '2', '3'])
  })

  it('preserves existing data cell truncation and NULL/object rendering', () => {
    const { container } = render(
      <ResultTable
        rows={[
          { a: null, b: { k: 1 }, c: 'text' },
          { a: undefined, b: 42 },
        ]}
      />
    )

    const firstRowCells = Array.from(container.querySelectorAll('tbody tr:first-child td'))
    expect(firstRowCells[1]?.className).toContain('max-w-[300px]')
    expect(firstRowCells[1]?.className).toContain('truncate')
    expect(firstRowCells[1]?.querySelector('span')?.className).toContain('italic')
    expect(firstRowCells[2]?.querySelector('span')?.className).toContain('text-warning-600')
    expect(firstRowCells[3]?.textContent).toBe('text')
  })
})
