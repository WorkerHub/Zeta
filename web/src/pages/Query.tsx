import { AlertCircle, X } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import ConfirmDialog from '../components/ConfirmDialog'
import QueryResults from '../components/QueryResults'
import RunHistoryDrawer from '../components/RunHistoryDrawer'
import SparkInstanceConfigDialog from '../components/SparkInstanceConfigDialog'
import SparkProfilesDialog from '../components/SparkProfilesDialog'
import MobileQueryBar from '../components/query/MobileQueryBar'
import NotebookTabs from '../components/query/NotebookTabs'
import QueryHeader from '../components/query/QueryHeader'
import SqlEditorPane from '../components/query/SqlEditorPane'
import { useAuthContext } from '../hooks/useAuth'
import { useConnections } from '../hooks/useConnections'
import { useLocale } from '../hooks/useLocale'
import { useNotebookRuns } from '../hooks/useNotebookRuns'
import { useNotebooks } from '../hooks/useNotebooks'
import { useQueryExecution } from '../hooks/useQueryExecution'
import { useSparkProfiles } from '../hooks/useSparkProfiles'
import { useTheme } from '../hooks/useTheme'
import { ApiError, databasesApi } from '../lib/api'
import { errorCodeText } from '../lib/error-copy'
import { completedStatements } from '../lib/runs'
import {
  connectedProfileOf,
  forgetConnectedProfile,
  needsReconnect,
  readConnectedProfiles,
  rememberConnectedProfile,
  type SparkProfileMap,
  writeConnectedProfiles,
} from '../lib/spark-profile'
import type { Database as DbType } from '../types'

function readSavedLayout(): 'vertical' | 'horizontal' {
  try {
    return localStorage.getItem('query-layout') === 'horizontal' ? 'horizontal' : 'vertical'
  } catch {
    return 'vertical'
  }
}

export default function QueryPage() {
  const { user, logout } = useAuthContext()
  const { theme, cycleTheme } = useTheme()
  const { t } = useLocale()
  const [databases, setDatabases] = useState<DbType[]>([])
  const {
    notebooks,
    activeId,
    setActiveId,
    createNotebook,
    deleteNotebook,
    renameNotebook,
    updateContent,
    updateDatabase,
    saveError,
    loadError: notebooksLoadError,
    loading: notebooksLoading,
    canCreate,
  } = useNotebooks()

  const activeNotebook = notebooks.find((n) => n.id === activeId) ?? null
  const sqlText = activeNotebook?.sql_content ?? ''
  const selectedDb = databases.find((d) => d.id === activeNotebook?.database_id) ?? null
  const selectedDbId = selectedDb?.id ?? null

  const knownDbIds = useMemo(() => databases.map((d) => d.id), [databases])
  const {
    isConnected,
    busyId,
    connect,
    disconnect,
    knockBack,
    sessionDatabaseOf,
    rememberSessionDatabase,
    forgetSessionDatabase,
  } = useConnections(knownDbIds)
  const connected = selectedDb ? isConnected(selectedDb.id) : false

  const spark = useSparkProfiles(selectedDb?.kind === 'spark' ? selectedDb.id : null)
  const selectedProfileId = spark.selectedProfileId
  const [connectedProfiles, setConnectedProfiles] = useState<SparkProfileMap>(() => readConnectedProfiles())
  useEffect(() => {
    writeConnectedProfiles(connectedProfiles)
  }, [connectedProfiles])

  const connectedProfileId = selectedDb ? connectedProfileOf(connectedProfiles, selectedDb.id) : null
  const reconnectNeeded =
    !!selectedDb && selectedDb.kind === 'spark' && needsReconnect(connected, selectedProfileId, connectedProfileId)
  const selectedProfileName =
    selectedDb?.kind === 'spark' ? (spark.profiles.find((p) => p.id === selectedProfileId)?.name ?? null) : null
  const [contextRebuilt, setContextRebuilt] = useState(false)
  const [profilesDialogOpen, setProfilesDialogOpen] = useState(false)
  const [instanceDialogOpen, setInstanceDialogOpen] = useState(false)
  const canManageInstance = user?.role === 'admin' || selectedDb?.permission === 'manage'

  useEffect(() => {
    if (selectedDbId && !connected) {
      setConnectedProfiles((m) => forgetConnectedProfile(m, selectedDbId))
    }
  }, [connected, selectedDbId])

  // biome-ignore lint/correctness/useExhaustiveDependencies: the target id is the trigger, not an input
  useEffect(() => {
    setContextRebuilt(false)
  }, [selectedDbId])

  const runs = useNotebookRuns(activeId)
  const {
    running,
    cancelling,
    runError,
    transient,
    pendingStatements,
    pendingDatabaseName,
    pendingSeq,
    selectedRun,
    selectedResults,
    startRun,
    finishRun,
    runStarted: markRunStarted,
    setCancelling,
    statementStarted: markStatementStarted,
    statementDone: markStatementDone,
    abortRemaining: markAbortRemaining,
  } = runs

  const [activeResultIdx, setActiveResultIdx] = useState<number | null>(null)
  const statementItems =
    running || transient !== null
      ? pendingStatements
      : selectedRun && selectedResults?.status === 'ready'
        ? completedStatements(selectedResults.results, selectedRun.statement_count)
        : []

  const [pageError, setPageError] = useState('')
  const [showRunHistory, setShowRunHistory] = useState(false)
  const [showDbMenu, setShowDbMenu] = useState(false)
  const [showUserMenu, setShowUserMenu] = useState(false)
  const [deletingNotebookId, setDeletingNotebookId] = useState<string | null>(null)
  const [selectedSql, setSelectedSql] = useState('')
  const selectedSqlRef = useRef('')

  const dbMenuRef = useRef<HTMLDivElement>(null)
  const dbMenuDesktopRef = useRef<HTMLDivElement>(null)
  const userMenuRef = useRef<HTMLDivElement>(null)
  const historyBtnRef = useRef<HTMLButtonElement>(null)

  const [layout, setLayout] = useState<'vertical' | 'horizontal'>(readSavedLayout)
  const [editorPct, setEditorPct] = useState(40)
  const containerRef = useRef<HTMLDivElement>(null)
  const dragging = useRef(false)
  const dragStartCoord = useRef(0)
  const dragStartPct = useRef(0)

  useEffect(() => {
    databasesApi
      .list()
      .then(setDatabases)
      .catch(() => setPageError(t('errors.load_databases_failed')))
  }, [t])

  useEffect(() => {
    function handleClick(e: MouseEvent) {
      const inDesktop = dbMenuDesktopRef.current?.contains(e.target as Node)
      const inMobile = dbMenuRef.current?.contains(e.target as Node)
      if (!inDesktop && !inMobile) setShowDbMenu(false)
      if (userMenuRef.current && !userMenuRef.current.contains(e.target as Node)) setShowUserMenu(false)
    }
    document.addEventListener('mousedown', handleClick)
    return () => document.removeEventListener('mousedown', handleClick)
  }, [])

  const { runQuery, primaryAction, abortNotebookExecution } = useQueryExecution({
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
  })

  const connectTarget = useCallback(
    async (db: DbType) => {
      setPageError('')
      const profileId = db.kind === 'spark' ? selectedProfileId : null
      const result = await connect(db.id, profileId)
      if (result.ok) {
        if (db.kind === 'spark') {
          setConnectedProfiles((m) => rememberConnectedProfile(m, db.id, profileId))
          setContextRebuilt(false)
        }
        return
      }
      if ('busy' in result) return
      setPageError(
        result.error instanceof ApiError
          ? (errorCodeText(t, result.error.body) ?? result.error.message)
          : t('query.connect_failed')
      )
    },
    [connect, t, selectedProfileId]
  )

  const reconnectTarget = useCallback(
    async (db: DbType) => {
      disconnect(db.id)
      await connectTarget(db)
    },
    [disconnect, connectTarget]
  )

  const handleSelectDatabase = useCallback(
    (dbId: string) => {
      if (activeId) updateDatabase(activeId, dbId)
    },
    [activeId, updateDatabase]
  )

  const handleChangeSql = useCallback(
    (val: string) => {
      if (activeId) updateContent(activeId, val)
    },
    [activeId, updateContent]
  )

  const handleSelectionChange = useCallback((selected: string) => {
    selectedSqlRef.current = selected
    setSelectedSql(selected)
  }, [])

  const openProfilesDialog = useCallback(() => setProfilesDialogOpen(true), [])
  const openInstanceDialog = useCallback(() => setInstanceDialogOpen(true), [])

  // biome-ignore lint/correctness/useExhaustiveDependencies: activeId is the trigger, not an input of the effect
  useEffect(() => {
    setSelectedSql('')
    selectedSqlRef.current = ''
    setShowRunHistory(false)
  }, [activeId])

  const shownRunId = transient ? null : (selectedRun?.id ?? null)
  // biome-ignore lint/correctness/useExhaustiveDependencies: the shown run is the trigger, not an input of the effect
  useEffect(() => {
    setActiveResultIdx(0)
  }, [activeId, shownRunId])

  const reportRunAction = (action: Promise<void>) => {
    setPageError('')
    action.catch((err) => setPageError(err instanceof Error ? err.message : t('errors.runs_failed')))
  }

  function onDividerPointerDown(e: React.PointerEvent) {
    e.preventDefault()
    dragging.current = true
    dragStartCoord.current = layout === 'vertical' ? e.clientY : e.clientX
    dragStartPct.current = editorPct
    ;(e.target as HTMLElement).setPointerCapture(e.pointerId)
  }

  function onDividerPointerMove(e: React.PointerEvent) {
    if (!dragging.current || !containerRef.current) return
    const rect = containerRef.current.getBoundingClientRect()
    const containerSize = layout === 'vertical' ? rect.height : rect.width
    const delta = (layout === 'vertical' ? e.clientY : e.clientX) - dragStartCoord.current
    const deltaPct = (delta / containerSize) * 100
    setEditorPct(Math.min(80, Math.max(20, dragStartPct.current + deltaPct)))
  }

  function onDividerPointerUp() {
    dragging.current = false
  }

  const changeLayout = useCallback(
    (next: 'vertical' | 'horizontal') => {
      if (next === layout) return
      try {
        localStorage.setItem('query-layout', next)
      } catch {
        // Private browsing or storage quota disabled; keep in-memory state.
      }
      setEditorPct(40)
      setLayout(next)
    },
    [layout]
  )

  if (notebooksLoading) {
    return (
      <div className="flex h-screen items-center justify-center bg-ink-50 text-ink-500 text-body">
        {t('common.loading')}
      </div>
    )
  }

  return (
    <div className="flex flex-col h-screen bg-ink-50">
      <QueryHeader
        user={user}
        logout={logout}
        theme={theme}
        cycleTheme={cycleTheme}
        databases={databases}
        selectedDb={selectedDb}
        selectedProfileName={selectedProfileName}
        sparkProfiles={spark.profiles}
        selectedProfileId={selectedProfileId}
        onSelectProfile={spark.select}
        onOpenProfilesDialog={openProfilesDialog}
        canManageInstance={canManageInstance}
        onOpenInstanceDialog={openInstanceDialog}
        connected={connected}
        busyId={busyId}
        reconnectNeeded={reconnectNeeded}
        onConnect={connectTarget}
        onReconnect={reconnectTarget}
        onDisconnect={disconnect}
        onSelectDatabase={handleSelectDatabase}
        showDbMenu={showDbMenu}
        setShowDbMenu={setShowDbMenu}
        dbMenuDesktopRef={dbMenuDesktopRef}
        showUserMenu={showUserMenu}
        setShowUserMenu={setShowUserMenu}
        userMenuRef={userMenuRef}
        showRunHistory={showRunHistory}
        setShowRunHistory={setShowRunHistory}
        historyBtnRef={historyBtnRef}
        onPageError={setPageError}
      />

      <NotebookTabs
        notebooks={notebooks}
        activeId={activeId}
        canCreate={canCreate}
        onSelect={setActiveId}
        onCreate={createNotebook}
        onRename={renameNotebook}
        onRequestDelete={setDeletingNotebookId}
      />

      <div
        ref={containerRef}
        className="flex flex-1 overflow-hidden clear-mobile-bar"
        onPointerMove={onDividerPointerMove}
        onPointerUp={onDividerPointerUp}
      >
        <div className={`flex ${layout === 'horizontal' ? 'flex-row' : 'flex-col'} flex-1 overflow-hidden`}>
          <SqlEditorPane
            layout={layout}
            editorPct={editorPct}
            onChangeLayout={changeLayout}
            sqlText={sqlText}
            dialect={selectedDb?.kind}
            onChangeSql={handleChangeSql}
            selectedSql={selectedSql}
            onSelectionChange={handleSelectionChange}
            onRunShortcut={runQuery}
            saveError={saveError}
            contextRebuilt={contextRebuilt}
            running={running}
            cancelling={cancelling}
            canRun={!!selectedDb && connected}
            connectFirstHint={!!selectedDb && !connected}
            onPrimaryAction={primaryAction}
          />

          <div
            className={`${layout === 'horizontal' ? 'w-1.5 cursor-col-resize' : 'h-1.5 cursor-row-resize'} bg-ink-200 hover:bg-brand-400 transition-colors duration-(--duration-base) shrink-0 touch-none`}
            onPointerDown={onDividerPointerDown}
          />

          <div className="flex-1 overflow-hidden flex flex-col">
            {(pageError || notebooksLoadError) && (
              <div className="mx-4 mt-4 flex items-start gap-2 p-3 bg-danger-50 border border-danger-200 rounded-lg shrink-0">
                <AlertCircle size={16} className="text-danger-600 shrink-0 mt-0.5" />
                <p className="flex-1 text-body text-danger-600">{pageError || t('errors.load_notebooks_failed')}</p>
                {pageError && (
                  <button
                    type="button"
                    onClick={() => setPageError('')}
                    className="p-0.5 rounded text-danger-600 hover:bg-danger-100 transition-colors duration-(--duration-base)"
                    title={t('common.dismiss')}
                    aria-label={t('common.dismiss')}
                  >
                    <X size={14} />
                  </button>
                )}
              </div>
            )}
            <QueryResults
              running={running}
              runError={runError}
              transient={transient}
              statements={statementItems}
              selectedRun={selectedRun}
              activeIndex={activeResultIdx}
              onSelectIndex={setActiveResultIdx}
              kind={
                running || transient !== null
                  ? selectedDb?.kind
                  : databases.find((d) => d.id === selectedRun?.database_id)?.kind
              }
              runList={runs.list}
              pendingRun={running ? { databaseName: pendingDatabaseName, seq: pendingSeq } : null}
              hasMore={runs.hasMore}
              listLoading={runs.loading}
              listError={runs.loadError}
              onSelectRun={runs.selectRun}
              onLoadMore={runs.loadMore}
              onDeleteRun={(runId) => reportRunAction(runs.deleteRun(runId))}
            />
          </div>
        </div>
      </div>

      <MobileQueryBar
        databases={databases}
        selectedDb={selectedDb}
        sparkProfiles={spark.profiles}
        selectedProfileId={selectedProfileId}
        onSelectProfile={spark.select}
        onOpenProfilesDialog={openProfilesDialog}
        canManageInstance={canManageInstance}
        onOpenInstanceDialog={openInstanceDialog}
        connected={connected}
        busyId={busyId}
        reconnectNeeded={reconnectNeeded}
        onConnect={connectTarget}
        onReconnect={reconnectTarget}
        onDisconnect={disconnect}
        onSelectDatabase={handleSelectDatabase}
        showDbMenu={showDbMenu}
        setShowDbMenu={setShowDbMenu}
        dbMenuRef={dbMenuRef}
        selectedSql={selectedSql}
        running={running}
        cancelling={cancelling}
        onPrimaryAction={primaryAction}
        onPageError={setPageError}
      />

      {deletingNotebookId && (
        <ConfirmDialog
          title={t('notebook.delete_confirm')}
          description={t('notebook.delete_confirm_desc')}
          confirmLabel={t('common.delete')}
          onCancel={() => setDeletingNotebookId(null)}
          onConfirm={() => {
            const nbId = deletingNotebookId
            setDeletingNotebookId(null)
            setPageError('')
            abortNotebookExecution(nbId)
            deleteNotebook(nbId)
              .then(() => runs.forgetNotebook(nbId))
              .catch((err) => setPageError(err instanceof Error ? err.message : t('errors.delete_notebook_failed')))
          }}
        />
      )}

      {showRunHistory && (
        <RunHistoryDrawer
          runs={runs.list}
          selectedRun={selectedRun}
          selectedResults={selectedResults}
          hasMore={runs.hasMore}
          loading={runs.loading}
          loadError={runs.loadError}
          onSelect={runs.selectRun}
          onLoadMore={runs.loadMore}
          onDelete={runs.deleteRun}
          onClear={runs.clearRuns}
          onClose={() => setShowRunHistory(false)}
        />
      )}

      {selectedDb?.kind === 'spark' && (
        <SparkProfilesDialog
          open={profilesDialogOpen}
          onOpenChange={setProfilesDialogOpen}
          databaseId={selectedDb.id}
          profiles={spark.profiles}
          selectedProfileId={selectedProfileId}
          onSelectProfile={spark.select}
          onSaved={spark.reload}
        />
      )}

      {selectedDb?.kind === 'spark' && (
        <SparkInstanceConfigDialog
          open={instanceDialogOpen}
          onOpenChange={setInstanceDialogOpen}
          databaseId={selectedDb.id}
        />
      )}
    </div>
  )
}
