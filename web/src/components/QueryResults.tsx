import { AlertCircle } from 'lucide-react'
import type { StatementItem } from '../lib/runs'
import type { DbKind, NotebookRunSummary, StatementResult } from '../types'
import ResultsPanel from './ResultsPanel'
import RunHistoryBar, { type RunInFlight } from './RunHistoryBar'

interface Props {
  running: boolean
  runError: string
  transient: StatementResult[] | null
  statements: StatementItem[]
  selectedRun: NotebookRunSummary | null
  activeIndex: number | null
  onSelectIndex: (index: number) => void
  kind?: DbKind
  runList: NotebookRunSummary[]
  pendingRun: RunInFlight | null
  hasMore: boolean
  listLoading: boolean
  listError: boolean
  onSelectRun: (runId: string) => void
  onLoadMore: () => void
  onDeleteRun: (runId: string) => void
}

// The results half of the query page: the run history strip and the per-statement panel below it.
//
// A run in flight owns the content area, but the strip stays up: it keeps the saved-run tabs and
// adds the current round as a spinner tab ahead of them. A transient run that the server did not
// save hides the strip so a stale saved tab cannot sit above results that belong to another round.
export default function QueryResults({
  running,
  runError,
  transient,
  statements,
  selectedRun,
  activeIndex,
  onSelectIndex,
  kind,
  runList,
  hasMore,
  listLoading,
  listError,
  onSelectRun,
  pendingRun,
  onLoadMore,
  onDeleteRun,
}: Props) {
  // A transient run whose every statement succeeded hides the strip (its results are the current
  // round's, not a saved tab's); a transient failure keeps it so the reader can still navigate.
  const unsavedSuccess = transient?.every((result) => !result.error) ?? false
  const inFlight = running ? pendingRun : null
  const showHistory = !unsavedSuccess && (selectedRun != null || running)

  return (
    <>
      {showHistory && (
        <RunHistoryBar
          runs={runList}
          selected={selectedRun}
          inFlight={inFlight}
          hasMore={hasMore}
          loading={listLoading}
          loadError={listError}
          onSelect={onSelectRun}
          onLoadMore={onLoadMore}
          onDelete={onDeleteRun}
        />
      )}
      {runError ? (
        <div className="m-4 flex items-start gap-3 p-4 bg-danger-50 border border-danger-200 rounded-lg">
          <AlertCircle size={18} className="text-danger-600 shrink-0 mt-0.5" />
          <pre className="flex-1 text-caption text-danger-700 whitespace-pre-wrap font-mono">{runError}</pre>
        </div>
      ) : (
        <div className="flex-1 overflow-hidden">
          <ResultsPanel
            statements={statements}
            activeIndex={activeIndex}
            onSelectIndex={onSelectIndex}
            selectedRun={selectedRun}
            runningDatabaseName={pendingRun?.databaseName ?? null}
            kind={kind}
          />
        </div>
      )}
    </>
  )
}
