import { memo, useCallback, useMemo, useRef, useState } from 'react'
import { useLocale } from '../hooks/useLocale'

interface Props {
  rows: Record<string, unknown>[]
}

// Virtualise tables above this threshold so a 5,000-row result mounts ~40 rows instead of 100k+ cells.
const VIRTUALIZE_THRESHOLD = 200
const ROW_HEIGHT = 33
const OVERSCAN = 12
const DEFAULT_VIEWPORT_HEIGHT = 560

function formatCellValue(val: unknown): { text: string; isNull: boolean; isObject: boolean } {
  if (val === null || val === undefined) return { text: 'NULL', isNull: true, isObject: false }
  if (typeof val === 'object') return { text: JSON.stringify(val), isNull: false, isObject: true }
  return { text: String(val), isNull: false, isObject: false }
}

function ResultTable({ rows }: Props) {
  const { t } = useLocale()
  const scrollRef = useRef<HTMLDivElement>(null)
  const [scrollTop, setScrollTop] = useState(0)

  const columns = useMemo(() => {
    const seen = new Set<string>()
    for (const r of rows) {
      for (const k of Object.keys(r)) seen.add(k)
    }
    return Array.from(seen)
  }, [rows])

  const onScroll = useCallback((e: React.UIEvent<HTMLDivElement>) => {
    setScrollTop(e.currentTarget.scrollTop)
  }, [])

  if (rows.length === 0) {
    return <p className="text-body text-ink-500 py-4 text-center">{t('results.no_rows')}</p>
  }

  const virtualize = rows.length > VIRTUALIZE_THRESHOLD
  const viewportHeight = scrollRef.current?.clientHeight || DEFAULT_VIEWPORT_HEIGHT
  const startIdx = virtualize ? Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN) : 0
  const endIdx = virtualize
    ? Math.min(rows.length, Math.ceil((scrollTop + viewportHeight) / ROW_HEIGHT) + OVERSCAN)
    : rows.length
  const visibleRows = virtualize ? rows.slice(startIdx, endIdx) : rows
  const topPad = virtualize ? startIdx * ROW_HEIGHT : 0
  const bottomPad = virtualize ? (rows.length - endIdx) * ROW_HEIGHT : 0

  return (
    <div
      ref={scrollRef}
      onScroll={virtualize ? onScroll : undefined}
      className={`overflow-x-auto rounded-lg border border-ink-200 shadow-sm ${virtualize ? 'max-h-[70vh] overflow-y-auto' : ''}`}
    >
      <table className="w-full text-caption font-mono tnum">
        <thead className={virtualize ? 'sticky top-0 z-10 bg-ink-50' : undefined}>
          <tr className="bg-ink-100/50 border-b border-ink-200">
            <th className="w-px px-2.5 py-2 text-right text-label text-ink-400 whitespace-nowrap select-none border-r border-ink-200">
              #
            </th>
            {columns.map((col) => (
              <th key={col} className="text-left px-3 py-2 text-label text-ink-500 whitespace-nowrap">
                {col}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {topPad > 0 && (
            <tr>
              <td colSpan={columns.length + 1} style={{ height: topPad, padding: 0, border: 0 }} />
            </tr>
          )}
          {visibleRows.map((row, offset) => {
            const i = startIdx + offset
            return (
              <tr
                key={i}
                className="border-b border-ink-100 hover:bg-ink-50 transition-colors duration-(--duration-fast) ease-(--ease-standard)"
              >
                <td className="w-px px-2.5 py-2 text-right text-caption text-ink-400 whitespace-nowrap select-none border-r border-ink-200">
                  {i + 1}
                </td>
                {columns.map((col) => {
                  const { text, isNull, isObject } = formatCellValue(row[col])
                  return (
                    <td
                      key={col}
                      title={isNull ? undefined : text}
                      className="px-3 py-2 text-caption text-ink-700 whitespace-nowrap max-w-[300px] truncate"
                    >
                      {isNull ? (
                        <span className="text-ink-400 italic">NULL</span>
                      ) : isObject ? (
                        <span className="text-warning-600">{text}</span>
                      ) : (
                        text
                      )}
                    </td>
                  )
                })}
              </tr>
            )
          })}
          {bottomPad > 0 && (
            <tr>
              <td colSpan={columns.length + 1} style={{ height: bottomPad, padding: 0, border: 0 }} />
            </tr>
          )}
        </tbody>
      </table>
    </div>
  )
}

export default memo(ResultTable)
