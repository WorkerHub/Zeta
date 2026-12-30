import { AlertCircle, CircleSlash, ExternalLink, FileText, Loader2, RefreshCw, X } from 'lucide-react'
import { Fragment, useEffect, useRef, useState } from 'react'
import { useParams } from 'react-router-dom'
import { useLivyBatches } from '../hooks/useLivyBatches'
import { useLocale } from '../hooks/useLocale'
import { databasesApi, livyApi, sparkHistoryApi } from '../lib/api'
import { historyServerAppUrl } from '../lib/spark-jobs'

const TERMINAL_STATES = new Set(['success', 'dead', 'killed', 'error', 'unknown'])

export default function SparkJobsPage() {
  const { id } = useParams<{ id: string }>()
  const { t } = useLocale()
  const { batches, loading, error, reload } = useLivyBatches(id, { autoRefresh: true })

  const [activeBatchId, setActiveBatchId] = useState<string | number | null>(null)
  const [logLines, setLogLines] = useState<string[]>([])
  const [logLoading, setLogLoading] = useState(false)
  const [logError, setLogError] = useState('')
  const [logTruncated, setLogTruncated] = useState(false)
  const [terminatingBatchId, setTerminatingBatchId] = useState<string | number | null>(null)
  const [actionError, setActionError] = useState('')
  const [sparkUiError, setSparkUiError] = useState('')
  const [sparkUiLoadingBatchId, setSparkUiLoadingBatchId] = useState<string | number | null>(null)
  const [hasHistoryServer, setHasHistoryServer] = useState(false)

  useEffect(() => {
    if (!id) return
    let cancelled = false
    databasesApi
      .list()
      .then((dbs) => {
        if (cancelled) return
        setHasHistoryServer(dbs.find((d) => d.id === id)?.has_history_server ?? false)
      })
      .catch(() => {
        if (!cancelled) setHasHistoryServer(false)
      })
    return () => {
      cancelled = true
    }
  }, [id])

  const logReqRef = useRef(0)

  const loadDriverLog = async (batchId: string | number) => {
    if (!id) return
    const seq = ++logReqRef.current
    setActiveBatchId(batchId)
    setLogLoading(true)
    setLogError('')
    setLogTruncated(false)
    try {
      const res = await livyApi.getBatchLog(id, batchId, { size: 100 })
      if (seq !== logReqRef.current) return
      let lines = res.log || []
      // An archived body (terminal batch) is already the tail, so no second tail fetch is needed.
      if (!res.archived && !res.truncated && typeof res.total === 'number' && res.total > 100) {
        const tail = await livyApi.getBatchLog(id, batchId, {
          from: Math.max(0, res.total - 100),
          size: 100,
        })
        if (seq !== logReqRef.current) return
        lines = tail.log || []
      }
      setLogLines(lines)
      setLogTruncated(res.truncated === true)
    } catch (err) {
      if (seq !== logReqRef.current) return
      setLogError(err instanceof Error ? err.message : t('errors.generic'))
    } finally {
      if (seq === logReqRef.current) setLogLoading(false)
    }
  }

  const toggleLog = (batchId: string | number) => {
    if (activeBatchId === batchId) {
      logReqRef.current++
      setActiveBatchId(null)
    } else {
      loadDriverLog(batchId)
    }
  }

  const handleTerminate = async (batchId: string | number) => {
    if (!id || terminatingBatchId !== null) return
    setTerminatingBatchId(batchId)
    setActionError('')
    try {
      await livyApi.terminateBatch(id, batchId)
      await reload(true)
    } catch (err) {
      setActionError(err instanceof Error ? err.message : t('errors.generic'))
    } finally {
      setTerminatingBatchId(null)
    }
  }

  const openSparkUi = async (batchId: string | number, appId: string) => {
    if (!id || sparkUiLoadingBatchId !== null) return
    setSparkUiLoadingBatchId(batchId)
    setSparkUiError('')
    try {
      await sparkHistoryApi.createSession(id)
      window.open(historyServerAppUrl(appId), '_blank', 'noopener,noreferrer')
    } catch (err) {
      setSparkUiError(err instanceof Error ? err.message : t('errors.generic'))
    } finally {
      setSparkUiLoadingBatchId(null)
    }
  }

  return (
    <div className="min-h-screen bg-ink-50">
      <div className="px-6 py-8">
        <div className="flex items-center justify-between pb-4">
          <h1 className="text-heading text-ink-950">{t('livy.batch_list_title')}</h1>
          <button
            type="button"
            onClick={() => reload()}
            disabled={loading}
            className="btn-ghost btn-sm gap-1 text-caption text-ink-500"
          >
            <RefreshCw size={12} className={loading ? 'animate-spin' : ''} />
            <span>{t('livy.refresh')}</span>
          </button>
        </div>

        {(error || actionError || sparkUiError) && (
          <div className="p-3 mb-3 rounded bg-danger-50 text-danger-700 text-caption flex items-center gap-2">
            <AlertCircle size={14} />
            <span>{error || actionError || sparkUiError}</span>
          </div>
        )}

        <div className="overflow-x-auto border border-ink-200 rounded-lg">
          {batches.length === 0 ? (
            <p className="text-caption text-ink-400 text-center py-8">
              {loading ? t('livy.loading') : t('livy.no_batches')}
            </p>
          ) : (
            <table className="w-full text-left border-collapse text-caption">
              <thead>
                <tr className="border-b border-ink-200 bg-ink-50 text-ink-500">
                  <th className="py-2 px-3 font-medium whitespace-nowrap">{t('livy.submitted_at')}</th>
                  <th className="py-2 px-3 font-medium">{t('livy.jar')}</th>
                  <th className="py-2 px-3 font-medium">{t('livy.state')}</th>
                  <th className="py-2 px-3 font-medium text-right">{t('livy.actions')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-ink-100">
                {batches.map((batch) => {
                  const st = batch.state.toLowerCase()
                  const isRunning = !TERMINAL_STATES.has(st)
                  const isSuccess = st === 'success'
                  const isError = st === 'dead' || st === 'killed' || st === 'error'
                  const batchId = batch.batch_id ?? batch.id
                  const appId = batch.appId
                  const expanded = activeBatchId === batchId

                  return (
                    <Fragment key={batch.id}>
                      <tr className="hover:bg-ink-50/60">
                        <td className="py-2 px-3 text-ink-500 whitespace-nowrap">
                          {new Date(batch.created_at * 1000).toLocaleString()}
                        </td>
                        <td className="py-2 px-3 font-mono text-ink-900 truncate max-w-[280px]" title={batch.file}>
                          {batch.file}
                        </td>
                        <td className="py-2 px-3 whitespace-nowrap">
                          <span
                            className={`badge ${
                              isSuccess
                                ? 'badge-success'
                                : isError
                                  ? 'badge-danger'
                                  : isRunning
                                    ? 'badge-warning'
                                    : 'badge-brand'
                            }`}
                          >
                            {isRunning && <Loader2 size={10} className="animate-spin inline mr-1" />}
                            {batch.state}
                          </span>
                        </td>
                        <td className="py-2 px-3 text-right whitespace-nowrap">
                          {isRunning && (
                            <button
                              type="button"
                              onClick={() => handleTerminate(batchId)}
                              disabled={terminatingBatchId !== null}
                              className="btn-ghost btn-sm gap-1 text-caption text-danger-600"
                            >
                              {terminatingBatchId === batchId ? (
                                <Loader2 size={12} className="animate-spin" />
                              ) : (
                                <CircleSlash size={12} />
                              )}
                              <span>
                                {terminatingBatchId === batchId ? t('livy.terminating') : t('livy.terminate')}
                              </span>
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => toggleLog(batchId)}
                            className="btn-ghost btn-sm gap-1 text-caption text-brand-600 dark:text-brand-400"
                          >
                            <FileText size={12} />
                            <span>{t('livy.batch_logs')}</span>
                          </button>
                          {hasHistoryServer && appId && (
                            <button
                              type="button"
                              onClick={() => openSparkUi(batchId, appId)}
                              disabled={sparkUiLoadingBatchId !== null}
                              className="btn-ghost btn-sm gap-1 text-caption text-brand-600 dark:text-brand-400"
                            >
                              {sparkUiLoadingBatchId === batchId ? (
                                <Loader2 size={12} className="animate-spin" />
                              ) : (
                                <ExternalLink size={12} />
                              )}
                              <span>{t('spark.spark_ui')}</span>
                            </button>
                          )}
                        </td>
                      </tr>
                      {expanded && (
                        <tr>
                          <td colSpan={4} className="bg-ink-950 text-ink-100 px-0 py-0">
                            <div className="flex items-center justify-between px-3 py-1.5 border-b border-ink-800 text-caption">
                              <div className="flex items-center gap-2">
                                <span className="font-mono text-micro text-ink-400">
                                  {t('livy.batch_logs')} · #{batchId}
                                </span>
                                {logTruncated && (
                                  <span className="badge badge-warning text-micro">{t('livy.log_truncated')}</span>
                                )}
                              </div>
                              <div className="flex items-center gap-2">
                                <button
                                  type="button"
                                  onClick={() => loadDriverLog(batchId)}
                                  disabled={logLoading}
                                  className="text-ink-400 hover:text-ink-200 p-1"
                                  title={t('livy.refresh')}
                                >
                                  <RefreshCw size={12} className={logLoading ? 'animate-spin' : ''} />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setActiveBatchId(null)}
                                  className="text-ink-400 hover:text-ink-200 p-1"
                                  title={t('livy.close_logs')}
                                >
                                  <X size={12} />
                                </button>
                              </div>
                            </div>
                            <div className="p-3 font-mono text-caption whitespace-pre-wrap break-words">
                              {logLoading ? (
                                <div className="flex items-center gap-2 text-ink-400">
                                  <Loader2 size={12} className="animate-spin" />
                                  <span>{t('livy.loading')}</span>
                                </div>
                              ) : logError ? (
                                <div className="text-danger-400">{logError}</div>
                              ) : logLines.length > 0 ? (
                                logLines.map((line, i) => (
                                  // biome-ignore lint/suspicious/noArrayIndexKey: log lines have no stable id
                                  <div key={i}>{line}</div>
                                ))
                              ) : (
                                <span className="text-ink-500">{t('livy.no_logs')}</span>
                              )}
                            </div>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  )
                })}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </div>
  )
}
