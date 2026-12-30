import { type Dispatch, type RefObject, type SetStateAction, useCallback, useEffect, useRef } from 'react'
import { ApiError, queryApi } from '../lib/api'
import { knocksBack } from '../lib/connection-state'
import { errorCodeText, sparkErrorKind } from '../lib/error-copy'
import { missingSessionDatabase } from '../lib/session-database'
import { splitSqlStatements, usedDatabaseOf } from '../lib/sql'
import type { Database as DbType, NotebookRunSummary, StatementResult } from '../types'

interface UseQueryExecutionArgs {
  activeId: string | null
  selectedDb: DbType | null
  sqlText: string
  selectedSqlRef: RefObject<string>
  selectedProfileId: string | null
  running: boolean
  cancelling: boolean
  isConnected: (id: string) => boolean
  knockBack: (id: string) => void
  sessionDatabaseOf: (id: string) => string | null
  rememberSessionDatabase: (id: string, name: string) => void
  forgetSessionDatabase: (id: string) => void
  startRun: (notebookId: string, databaseName: string, statements: string[]) => void
  finishRun: (
    notebookId: string,
    outcome: { run: NotebookRunSummary | null; results: StatementResult[] } | { error: string }
  ) => void
  markRunStarted: (notebookId: string, seq: number) => void
  setCancelling: (notebookId: string, value: boolean) => void
  markStatementStarted: (notebookId: string, index: number) => void
  markStatementDone: (notebookId: string, index: number, result: StatementResult) => void
  markAbortRemaining: (notebookId: string, fromIndex: number) => void
  setActiveResultIdx: Dispatch<SetStateAction<number | null>>
  setContextRebuilt: (value: boolean) => void
  setPageError: (message: string) => void
  t: (key: string, vars?: Record<string, string | number>) => string
}

/**
 * Owns the single-statement and streaming NDJSON batch execution state machine for QueryPage,
 * including per-notebook cancellation handles and unmount teardown.
 */
export function useQueryExecution({
  activeId,
  selectedDb,
  sqlText,
  selectedSqlRef,
  selectedProfileId,
  running,
  cancelling,
  isConnected,
  knockBack,
  sessionDatabaseOf,
  rememberSessionDatabase,
  forgetSessionDatabase,
  startRun,
  finishRun,
  markRunStarted,
  setCancelling,
  markStatementStarted,
  markStatementDone,
  markAbortRemaining,
  setActiveResultIdx,
  setContextRebuilt,
  setPageError,
  t,
}: UseQueryExecutionArgs) {
  // The run in flight of each notebook: the id a cancel addresses, and the controller that only
  // drops the request when the page or the notebook goes away (a user's cancel never aborts it).
  const executions = useRef(new Map<string, { id: string; controller: AbortController }>())

  const describeError = useCallback(
    (err: unknown) =>
      err instanceof TypeError
        ? t('errors.network_offline')
        : ((err instanceof ApiError ? errorCodeText(t, err.body) : null) ??
          (err instanceof Error ? err.message : t('errors.query_failed'))),
    [t]
  )

  const runQuery = useCallback(async () => {
    const sqlToRun = selectedSqlRef.current.trim() || sqlText.trim()
    const nbId = activeId
    const db = selectedDb
    if (!db || !nbId || !sqlToRun) return
    // The keyboard shortcut runs this too, so the gate cannot live on the button alone.
    if (executions.current.has(nbId) || !isConnected(db.id)) return

    const statements = splitSqlStatements(sqlToRun, db.kind)
    if (statements.length === 0) return

    const sessionDatabase = db.kind === 'mysql' ? sessionDatabaseOf(db.id) : null
    const rememberSessionUse = (entries: Array<{ sql: string; error?: string; cancelled?: boolean }>) => {
      if (db.kind !== 'mysql') return
      let last: string | null = null
      for (const entry of entries) {
        if (entry.error || entry.cancelled) continue
        const switched = usedDatabaseOf(entry.sql)
        if (switched) last = switched
      }
      if (last) rememberSessionDatabase(db.id, last)
    }

    const executionId = crypto.randomUUID()
    const controller = new AbortController()
    executions.current.set(nbId, { id: executionId, controller })
    startRun(nbId, db.name, statements)
    setActiveResultIdx(0)

    const summary = (
      saved: { run_id?: unknown; seq?: unknown; executed_at?: unknown; cancelled?: unknown },
      results: StatementResult[]
    ): NotebookRunSummary | null =>
      typeof saved.run_id === 'string' && typeof saved.seq === 'number'
        ? {
            id: saved.run_id,
            seq: saved.seq,
            notebook_id: nbId,
            database_id: db.id,
            database_name: db.name,
            sql: sqlToRun,
            statement_count: statements.length,
            row_count: results.reduce((n, r) => n + (r.changes ?? r.results.length), 0),
            error_count: results.filter((r) => r.error).length,
            cancelled: saved.cancelled === true,
            duration_ms: results.reduce((n, r) => n + r.duration_ms, 0),
            storage_truncated: 0,
            results_bytes: 0,
            executed_at: typeof saved.executed_at === 'number' ? saved.executed_at : Date.now(),
            accessible: true,
          }
        : null

    const autoSelect = (index: number, result: StatementResult) => {
      if (!result.cancelled) setActiveResultIdx((prev) => prev ?? index)
    }

    try {
      if (statements.length === 1) {
        const stmt = statements[0]!
        markStatementStarted(nbId, 0)
        try {
          const res = await queryApi.execute(
            {
              databaseId: db.id,
              sql: stmt,
              notebookId: nbId,
              ...(sessionDatabase ? { sessionDatabase } : {}),
              ...(selectedProfileId ? { profileId: selectedProfileId } : {}),
              executionId,
            },
            controller.signal
          )
          const entry: StatementResult = res.cancelled
            ? { sql: stmt, results: [], duration_ms: res.duration_ms ?? 0, cancelled: true }
            : {
                sql: stmt,
                results: res.results ?? [],
                duration_ms: res.duration_ms ?? 0,
                changes: res.meta?.changes,
                truncated: res.truncated,
              }
          markStatementDone(nbId, 0, entry)
          autoSelect(0, entry)
          finishRun(nbId, { run: summary(res, [entry]), results: [entry] })
          if (!res.cancelled) rememberSessionUse([{ sql: stmt }])
        } catch (err) {
          if (controller.signal.aborted) return
          const body = err instanceof ApiError ? err.body : {}
          const entry: StatementResult = {
            sql: stmt,
            results: [],
            duration_ms: 0,
            error: describeError(err),
            ...(typeof body.code === 'string' ? { code: body.code } : {}),
            ...(typeof body.key === 'string' ? { key: body.key } : {}),
            ...(typeof body.inflight === 'number' ? { inflight: body.inflight } : {}),
            ...(typeof body.epoch === 'number' ? { epoch: body.epoch } : {}),
          }
          markStatementDone(nbId, 0, entry)
          autoSelect(0, entry)
          finishRun(nbId, { run: summary(body, [entry]), results: [entry] })
          if (err instanceof ApiError) {
            const code = typeof body.code === 'string' ? body.code : null
            if (code === 'context_rebuilt') {
              knockBack(db.id)
              setContextRebuilt(true)
            } else if (sparkErrorKind(code) !== 'context' && knocksBack(err.status)) {
              knockBack(db.id)
            }
          }
          if (
            err instanceof ApiError &&
            db.kind === 'mysql' &&
            missingSessionDatabase({ statement: stmt, message: err.message })
          ) {
            forgetSessionDatabase(db.id)
          }
        }
      } else {
        const events = await queryApi.executeBatch(
          {
            databaseId: db.id,
            statements,
            notebookId: nbId,
            ...(sessionDatabase ? { sessionDatabase } : {}),
            ...(selectedProfileId ? { profileId: selectedProfileId } : {}),
            executionId,
          },
          controller.signal
        )
        let started: { run_id?: string; seq?: number; executed_at?: number } = {}
        const results: StatementResult[] = []
        let receivedDone = false
        for await (const ev of events) {
          if (ev.type === 'started') {
            started = { run_id: ev.run_id, seq: ev.seq, executed_at: ev.executed_at }
            if (typeof ev.seq === 'number') markRunStarted(nbId, ev.seq)
          } else if (ev.type === 'statement_started') {
            markStatementStarted(nbId, ev.index)
          } else if (ev.type === 'statement_done') {
            results.push(ev.result)
            markStatementDone(nbId, ev.index, ev.result)
            autoSelect(ev.index, ev.result)
            if (ev.result.error || ev.result.cancelled) markAbortRemaining(nbId, ev.index + 1)
          } else if (ev.type === 'done') {
            receivedDone = true
            finishRun(nbId, {
              run: summary({ ...started, cancelled: ev.cancelled }, results),
              results,
            })
          }
        }
        if (!receivedDone && !controller.signal.aborted) {
          finishRun(nbId, { error: t('errors.generic') })
        }
        rememberSessionUse(results)
        if (results.some((r) => r.code === 'context_rebuilt')) {
          knockBack(db.id)
          setContextRebuilt(true)
        }
      }
    } catch (err) {
      if (controller.signal.aborted) return
      finishRun(nbId, { error: describeError(err) })
      if (err instanceof ApiError) {
        const code = typeof err.body.code === 'string' ? err.body.code : null
        if (code === 'context_rebuilt') {
          knockBack(db.id)
          setContextRebuilt(true)
        } else if (sparkErrorKind(code) !== 'context' && knocksBack(err.status)) {
          knockBack(db.id)
        }
      }
      if (err instanceof ApiError && db.kind === 'mysql' && missingSessionDatabase({ message: err.message })) {
        forgetSessionDatabase(db.id)
      }
    } finally {
      if (executions.current.get(nbId)?.controller === controller) executions.current.delete(nbId)
    }
  }, [
    activeId,
    selectedDb,
    sqlText,
    selectedSqlRef,
    describeError,
    isConnected,
    startRun,
    finishRun,
    markRunStarted,
    markStatementStarted,
    markStatementDone,
    markAbortRemaining,
    knockBack,
    sessionDatabaseOf,
    rememberSessionDatabase,
    forgetSessionDatabase,
    selectedProfileId,
    setActiveResultIdx,
    setContextRebuilt,
    t,
  ])

  const cancelActiveRun = useCallback(async () => {
    const nbId = activeId
    const exec = nbId ? executions.current.get(nbId) : undefined
    if (!nbId || !exec || cancelling) return
    setCancelling(nbId, true)
    try {
      const res = await queryApi.cancel(exec.id)
      if (!res.cancelled) setCancelling(nbId, false)
    } catch (err) {
      setCancelling(nbId, false)
      if (!(err instanceof ApiError && err.status === 404)) setPageError(t('errors.cancel_failed'))
    }
  }, [activeId, cancelling, setCancelling, setPageError, t])

  const abortNotebookExecution = useCallback((notebookId: string) => {
    executions.current.get(notebookId)?.controller.abort()
    executions.current.delete(notebookId)
  }, [])

  useEffect(() => {
    const inFlight = executions.current
    return () => {
      for (const exec of inFlight.values()) exec.controller.abort()
    }
  }, [])

  return {
    runQuery,
    cancelActiveRun,
    primaryAction: running ? cancelActiveRun : runQuery,
    abortNotebookExecution,
  }
}
