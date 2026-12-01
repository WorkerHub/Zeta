import { useEffect, useState } from 'react'
import { AlertCircle, AlertTriangle, CheckCircle2, CircleSlash, Eye, Loader2, X } from 'lucide-react'
import type { StatementItem } from '../lib/runs'
import type { DbKind, NotebookRunSummary } from '../types'
import ResultTable from './ResultTable'
import Dialog from './Dialog'
import { useLocale } from '../hooks/useLocale'
import { errorCodeText, sparkErrorKind } from '../lib/error-copy'
import { stripLeadingCommentsForDisplay } from '../lib/sql'
import { engineLabelKey } from '../lib/db-provider'
import { formatDateTime } from '../lib/time'

interface Props {
  statements: StatementItem[]
  activeIndex: number | null
  onSelectIndex: (index: number) => void
  selectedRun?: NotebookRunSummary | null
  // The data source the run in flight is running on; a saved run reads its own `database_name`.
  runningDatabaseName?: string | null
  // The target's engine, for the View SQL dialog title. The history drawer cannot provide it.
  kind?: DbKind
}

// How much of a statement's SQL a sidebar entry's tooltip shows at most
const SIDEBAR_TOOLTIP_SQL_LENGTH = 200

// Elapsed time as mm:ss, from the running statement's start.
const mmss = (ms: number) => {
  const total = Math.max(0, Math.floor(ms / 1000))
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`
}

interface RowProps {
  item: StatementItem
  index: number
  active: boolean
  now: number
  onSelect: (index: number) => void
}

function StatementRow({ item, index, active, now, onSelect }: RowProps) {
  const clickable = item.phase === 'success' || item.phase === 'error'
  const sql = stripLeadingCommentsForDisplay(item.sql)
  const title =
    sql.length > SIDEBAR_TOOLTIP_SQL_LENGTH ? `${sql.slice(0, SIDEBAR_TOOLTIP_SQL_LENGTH)}…` : sql || undefined
  const body = (
    <div
      title={title}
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
      </div>
    </div>
  )

  if (!clickable) return body
  return (
    <button type="button" onClick={() => onSelect(index)}>
      {body}
    </button>
  )
}

export default function ResultsPanel({
  statements,
  activeIndex,
  onSelectIndex,
  selectedRun = null,
  runningDatabaseName = null,
  kind,
}: Props) {
  const { t } = useLocale()
  // Re-render once a second while a statement runs, so its mm:ss timer keeps ticking.
  const [now, setNow] = useState(() => Date.now())
  // The SQL shown in the "View SQL" dialog; null means the dialog is closed.
  const [sqlDialog, setSqlDialog] = useState<string | null>(null)
  const hasRunning = statements.some((s) => s.phase === 'running')
  useEffect(() => {
    if (!hasRunning) return
    const id = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(id)
  }, [hasRunning])

  const active = activeIndex != null ? statements[activeIndex] : null
  const activeResult = active?.result ?? null
  const activeError = active?.result?.error ? (errorCodeText(t, active.result) ?? active.result.error) : ''
  const activeIsContext = active?.result?.code ? sparkErrorKind(active.result.code) === 'context' : false
  // The data source name in the header: a live run reads the pending run, a saved run its own name.
  const databaseName = hasRunning ? (runningDatabaseName ?? null) : (selectedRun?.database_name ?? null)
  const dialogRowCount =
    activeResult?.changes !== undefined ? activeResult.changes : (activeResult?.results.length ?? 0)
  const dialogUsesChanges = activeResult?.changes !== undefined
  // A live statement knows when it started; a saved run only knows the batch's start time.
  const runTime =
    active?.startedAt != null
      ? formatDateTime(active.startedAt)
      : selectedRun?.executed_at != null
        ? formatDateTime(selectedRun.executed_at)
        : null

  return (
    <>
      <div className="relative flex h-full overflow-hidden">
        {/* Per-statement sidebar: every submitted statement, in order */}
        <div className="w-max shrink-0 border-r border-ink-200 flex flex-col overflow-y-auto">
          {statements.map((item, i) => (
            <StatementRow
              // biome-ignore lint/suspicious/noArrayIndexKey: one entry per submitted statement; its position is its identity
              key={i}
              item={item}
              index={i}
              active={i === activeIndex}
              now={now}
              onSelect={onSelectIndex}
            />
          ))}
        </div>

        {/* Main area: the selected statement's result (or error), with its own info line above */}
        <div className="flex-1 overflow-auto min-w-0">
          {activeResult && (
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-ink-100 px-4 py-2 text-caption text-ink-500">
              <button type="button" onClick={() => setSqlDialog(activeResult.sql)} className="btn-ghost btn-sm gap-1.5">
                <Eye size={12} aria-hidden="true" />
                {t('results.view_sql')}
              </button>
              <span className="text-ink-300" aria-hidden="true">
                ·
              </span>
              <span className="tnum">{activeResult.duration_ms}ms</span>
              {runTime && (
                <>
                  <span className="text-ink-300" aria-hidden="true">
                    ·
                  </span>
                  <span className="tnum">{runTime}</span>
                </>
              )}
              {databaseName && (
                <>
                  <span className="text-ink-300" aria-hidden="true">
                    ·
                  </span>
                  <span className="truncate max-w-[40%]">{databaseName}</span>
                </>
              )}
            </div>
          )}
          {activeResult?.error ? (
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
          ) : activeResult ? (
            <div className="p-3">
              <ResultTable rows={activeResult.results} />
            </div>
          ) : null}
        </div>
      </div>
      <Dialog
        open={sqlDialog !== null}
        onOpenChange={(open) => {
          if (!open) setSqlDialog(null)
        }}
        title={
          <span className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
            <span>{t('results.sql')}</span>
            {activeResult && (
              <span className="text-caption font-normal text-ink-500 tnum">
                {dialogUsesChanges
                  ? t(dialogRowCount === 1 ? 'results.change' : 'results.changes', { n: dialogRowCount })
                  : t(dialogRowCount === 1 ? 'results.row' : 'results.rows', { n: dialogRowCount })}
              </span>
            )}
            {kind != null && <span className="text-caption font-normal text-ink-500">{t(engineLabelKey(kind))}</span>}
          </span>
        }
      >
        <div className="px-5 py-4">
          <pre className="max-h-[60vh] overflow-auto whitespace-pre-wrap break-words rounded-lg bg-ink-50 p-3 font-mono text-caption text-ink-700">
            {sqlDialog ?? ''}
          </pre>
        </div>
      </Dialog>
    </>
  )
}
