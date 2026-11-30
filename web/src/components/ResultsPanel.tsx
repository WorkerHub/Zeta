import { useEffect, useState } from 'react'
import { AlertCircle, AlertTriangle, CheckCircle2, CircleSlash, Loader2, X } from 'lucide-react'
import type { StatementItem } from '../lib/runs'
import ResultTable from './ResultTable'
import { useLocale } from '../hooks/useLocale'
import { errorCodeText, sparkErrorKind } from '../lib/error-copy'
import { stripLeadingCommentsForDisplay } from '../lib/sql'

interface Props {
  statements: StatementItem[]
  activeIndex: number | null
  onSelectIndex: (index: number) => void
  cancelling?: boolean
  onCancel?: () => void
}

// Elapsed time as mm:ss, from the running statement's start.
const mmss = (ms: number) => {
  const total = Math.max(0, Math.floor(ms / 1000))
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`
}

// The sidebar's per-statement data line: the row count (or change count) and the duration.
const metaOf = (item: StatementItem) => {
  const r = item.result
  if (!r) return null
  if (r.error || r.cancelled) return `${r.duration_ms}ms`
  const rows = r.results.length > 0 ? `${r.results.length}r` : r.changes !== undefined ? `${r.changes}c` : '0r'
  return `${rows} · ${r.duration_ms}ms`
}

interface RowProps {
  item: StatementItem
  index: number
  active: boolean
  now: number
  cancelling: boolean
  onSelect: (index: number) => void
  onCancel?: () => void
}

function StatementRow({ item, index, active, now, cancelling, onSelect, onCancel }: RowProps) {
  const { t } = useLocale()
  const clickable = item.phase === 'success' || item.phase === 'error'
  const body = (
    <div
      className={`w-full text-left px-2.5 py-2 border-b border-ink-100 transition-colors duration-(--duration-fast) ease-(--ease-standard) ${
        active ? 'bg-brand-50 border-l-2 border-l-brand-600' : clickable ? 'hover:bg-ink-50' : ''
      }`}
    >
      <div className="flex items-center gap-1">
        {item.phase === 'running' && <Loader2 size={10} className="animate-spin shrink-0 text-ink-500" />}
        {item.phase === 'success' && <CheckCircle2 size={10} className="text-success-600 shrink-0" />}
        {item.phase === 'error' && <X size={10} className="text-danger-600 shrink-0" />}
        {item.phase === 'cancelled' && <CircleSlash size={10} className="text-ink-400 shrink-0" />}
        <span className={`text-micro tnum ${active ? 'text-ink-700' : 'text-ink-500'}`}>#{index + 1}</span>
        {item.phase === 'running' && item.startedAt != null && (
          <span className="text-micro tnum text-ink-500">{mmss(now - item.startedAt)}</span>
        )}
        {metaOf(item) && <span className="text-micro tnum text-ink-500">{metaOf(item)}</span>}
      </div>
      <div className="text-micro font-mono truncate text-ink-400">{stripLeadingCommentsForDisplay(item.sql)}</div>
      {item.phase === 'running' && (
        <button
          type="button"
          onClick={onCancel}
          disabled={cancelling}
          className="mt-1 rounded px-1.5 py-0.5 text-caption text-danger-600 hover:bg-danger-50 disabled:opacity-40 disabled:cursor-not-allowed"
        >
          {t('common.cancel')}
        </button>
      )}
    </div>
  )

  if (!clickable) return body
  return (
    <button type="button" onClick={() => onSelect(index)}>
      {body}
    </button>
  )
}

export default function ResultsPanel({ statements, activeIndex, onSelectIndex, cancelling = false, onCancel }: Props) {
  const { t } = useLocale()
  // Re-render once a second while a statement runs, so its mm:ss timer keeps ticking.
  const [now, setNow] = useState(() => Date.now())
  const hasRunning = statements.some((s) => s.phase === 'running')
  useEffect(() => {
    if (!hasRunning) return
    const id = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(id)
  }, [hasRunning])

  const active = activeIndex != null ? statements[activeIndex] : null
  const activeError = active?.result?.error ? (errorCodeText(t, active.result) ?? active.result.error) : ''
  const activeIsContext = active?.result?.code ? sparkErrorKind(active.result.code) === 'context' : false

  return (
    <div className="relative flex h-full overflow-hidden">
      {/* Per-statement sidebar: every submitted statement, in order */}
      <div className="w-[150px] shrink-0 border-r border-ink-200 flex flex-col overflow-y-auto">
        {statements.map((item, i) => (
          <StatementRow
            // biome-ignore lint/suspicious/noArrayIndexKey: one entry per submitted statement; its position is its identity
            key={i}
            item={item}
            index={i}
            active={i === activeIndex}
            now={now}
            cancelling={cancelling}
            onSelect={onSelectIndex}
            onCancel={onCancel}
          />
        ))}
      </div>

      {/* Main area: only the selected statement's result or error, nothing else */}
      <div className="flex-1 overflow-auto min-w-0">
        {active?.result?.error ? (
          <div
            className={`flex items-start gap-3 p-4 rounded-lg m-3 ${
              activeIsContext ? 'bg-warning-50 border border-warning-200' : 'bg-danger-50 border border-danger-200'
            }`}
          >
            {activeIsContext ? (
              <AlertTriangle size={16} className="text-warning-600 shrink-0 mt-0.5" />
            ) : (
              <AlertCircle size={16} className="text-danger-600 shrink-0 mt-0.5" />
            )}
            <pre
              className={`text-caption whitespace-pre-wrap font-mono ${activeIsContext ? 'text-warning-700' : 'text-danger-600'}`}
            >
              {activeError}
            </pre>
          </div>
        ) : active?.result ? (
          <div className="p-3">
            <ResultTable rows={active.result.results} />
          </div>
        ) : null}
      </div>
    </div>
  )
}
