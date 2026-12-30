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
  onSelect: (index: number) => void
}

function StatementRow({ item, index, active, onSelect }: RowProps) {
  const clickable = item.phase === 'success' || item.phase === 'error' || item.phase === 'running'
  const sql = stripLeadingCommentsForDisplay(item.sql)
  const title =
    sql.length > SIDEBAR_TOOLTIP_SQL_LENGTH ? `${sql.slice(0, SIDEBAR_TOOLTIP_SQL_LENGTH)}…` : sql || undefined
  const body = (
    <div
      title={title}
      className={`w-full text-left px-2.5 py-2 border-b border-ink-100 border-l-2 transition-colors duration-(--duration-fast) ease-(--ease-standard) ${
        active ? 'bg-brand-50 border-l-brand-600' : `border-l-transparent${clickable ? ' hover:bg-ink-50' : ''}`
      }`}
    >
      <div className="flex items-center gap-1">
        {item.phase === 'running' && <Loader2 size={10} className="animate-spin shrink-0 text-ink-500" />}
        {item.phase === 'success' && <CheckCircle2 size={10} className="text-success-600 shrink-0" />}
        {item.phase === 'error' && <X size={10} className="text-danger-600 shrink-0" />}
        {item.phase === 'cancelled' && <CircleSlash size={10} className="text-ink-400 shrink-0" />}
        <span className={`text-micro tnum ${active ? 'text-ink-700' : 'text-ink-500'}`}>#{index + 1}</span>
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

// A blurred, fixed-shape skeleton table shown in the result area while the selected statement
// runs. Its size does not change while a run is in flight, so the real table lands in the same
// place without the panel resizing.
function RunningPlaceholder() {
  const columns = 4
  const rows = 6
  return (
    <div className="overflow-hidden rounded-lg border border-ink-200 shadow-sm" aria-hidden="true">
      <table className="w-full text-caption font-mono tnum blur-sm select-none">
        <thead>
          <tr className="bg-ink-100/50 border-b border-ink-200">
            {Array.from({ length: columns }, (_, c) => (
              <th
                // biome-ignore lint/suspicious/noArrayIndexKey: static placeholder cell; its position is its identity
                key={c}
                className="text-left px-3 py-2 text-label text-ink-500 whitespace-nowrap"
              >
                {'\u00a0'}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {Array.from({ length: rows }, (_, r) => (
            <tr
              // biome-ignore lint/suspicious/noArrayIndexKey: static placeholder row; its position is its identity
              key={r}
              className="border-b border-ink-100"
            >
              {Array.from({ length: columns }, (_, c) => (
                <td
                  // biome-ignore lint/suspicious/noArrayIndexKey: static placeholder cell; its position is its identity
                  key={c}
                  className="px-3 py-2 text-caption text-ink-700 whitespace-nowrap max-w-[300px] truncate"
                >
                  {'\u00a0'}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

// Isolated 1-second timer leaf so ticking never re-renders ResultsPanel or a 5,000-row ResultTable.
function ElapsedTimer({ startedAt }: { startedAt: number }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(id)
  }, [])
  return <span className="tnum">{mmss(now - startedAt)}</span>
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
  // The SQL shown in the "View SQL" dialog; null means the dialog is closed.
  const [sqlDialog, setSqlDialog] = useState<string | null>(null)
  const hasRunning = statements.some((s) => s.phase === 'running')

  const active = activeIndex != null ? statements[activeIndex] : null
  const activeResult = active?.result ?? null
  const activeRunning =
    active?.phase === 'running' && active.startedAt != null ? { sql: active.sql, startedAt: active.startedAt } : null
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
        <div className="w-16 shrink-0 border-r border-ink-200 flex flex-col overflow-y-auto">
          {statements.map((item, i) => (
            <StatementRow
              // biome-ignore lint/suspicious/noArrayIndexKey: one entry per submitted statement; its position is its identity
              key={i}
              item={item}
              index={i}
              active={i === activeIndex}
              onSelect={onSelectIndex}
            />
          ))}
        </div>

        {/* Main area: the selected statement's result (or error), with its own info line above */}
        <div className="flex-1 overflow-auto min-w-0">
          {activeRunning && (
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-ink-100 px-4 py-2 text-caption text-ink-500">
              <button
                type="button"
                onClick={() => setSqlDialog(activeRunning.sql)}
                className="btn-ghost btn-sm gap-1.5"
              >
                <Eye size={12} aria-hidden="true" />
                {t('results.view_sql')}
              </button>
              <span className="text-ink-300" aria-hidden="true">
                ·
              </span>
              <Loader2 size={12} className="animate-spin shrink-0 text-ink-500" />
              <ElapsedTimer startedAt={activeRunning.startedAt} />
              <span className="text-ink-300" aria-hidden="true">
                ·
              </span>
              <span className="tnum">{formatDateTime(activeRunning.startedAt)}</span>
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
          ) : activeRunning ? (
            <div className="p-3">
              <RunningPlaceholder />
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
