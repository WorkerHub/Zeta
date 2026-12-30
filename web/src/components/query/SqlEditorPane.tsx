import { sql } from '@codemirror/lang-sql'
import { Prec } from '@codemirror/state'
import { oneDark } from '@codemirror/theme-one-dark'
import { keymap } from '@codemirror/view'
import CodeMirror from '@uiw/react-codemirror'
import { AlertTriangle, Columns2, LayoutPanelTop } from 'lucide-react'
import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { useLocale } from '../../hooks/useLocale'
import { caseShortcutExtension } from '../../lib/editor-case'
import { sqlLightFunctionCalls, sqlLightHighlighting } from '../../lib/editor-highlight'
import { splitSqlStatements } from '../../lib/sql'
import type { DbKind } from '../../types'
import RunActionButton from '../RunActionButton'

interface SqlEditorPaneProps {
  layout: 'vertical' | 'horizontal'
  editorPct: number
  onChangeLayout: (next: 'vertical' | 'horizontal') => void
  sqlText: string
  dialect?: DbKind
  onChangeSql: (val: string) => void
  selectedSql: string
  onSelectionChange: (selected: string) => void
  onRunShortcut: () => void
  saveError: boolean
  contextRebuilt: boolean
  running: boolean
  cancelling: boolean
  canRun: boolean
  connectFirstHint: boolean
  onPrimaryAction: () => void
}

function SqlEditorPane({
  layout,
  editorPct,
  onChangeLayout,
  sqlText,
  dialect,
  onChangeSql,
  selectedSql,
  onSelectionChange,
  onRunShortcut,
  saveError,
  contextRebuilt,
  running,
  cancelling,
  canRun,
  connectFirstHint,
  onPrimaryAction,
}: SqlEditorPaneProps) {
  const { t } = useLocale()
  const [isDark, setIsDark] = useState(() => document.documentElement.classList.contains('dark'))

  useEffect(() => {
    const obs = new MutationObserver(() => {
      setIsDark(document.documentElement.classList.contains('dark'))
    })
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] })
    return () => obs.disconnect()
  }, [])

  const runShortcutRef = useRef(onRunShortcut)
  useEffect(() => {
    runShortcutRef.current = onRunShortcut
  }, [onRunShortcut])

  const selectionChangeRef = useRef(onSelectionChange)
  useEffect(() => {
    selectionChangeRef.current = onSelectionChange
  }, [onSelectionChange])

  const runShortcutExtension = useMemo(
    () =>
      Prec.highest(
        keymap.of([
          {
            key: 'Mod-Enter',
            run: (view) => {
              const sel = view.state.selection.main
              const selected = sel.empty ? '' : view.state.sliceDoc(sel.from, sel.to)
              selectionChangeRef.current(selected)
              runShortcutRef.current()
              return true
            },
          },
        ])
      ),
    []
  )

  const editorExtensions = useMemo(
    () => [sql(), runShortcutExtension, caseShortcutExtension, sqlLightHighlighting, sqlLightFunctionCalls],
    [runShortcutExtension]
  )

  const sqlHasMultiple = useMemo(() => splitSqlStatements(sqlText, dialect).length > 1, [sqlText, dialect])

  return (
    <div
      className={`flex flex-col ${layout === 'horizontal' ? 'border-r' : 'border-b'} border-ink-200`}
      style={
        layout === 'horizontal'
          ? { width: `${editorPct}%`, minWidth: 200 }
          : { height: `${editorPct}%`, minHeight: 120 }
      }
    >
      <div className="flex items-center justify-between px-4 py-2 border-b border-ink-200 shrink-0">
        <span className="text-micro uppercase text-ink-500">{t('query.sql_editor')}</span>
        <div className="flex items-center gap-2">
          <div className="hidden sm:flex items-center gap-0.5 rounded-md border border-ink-200 p-0.5">
            <button
              type="button"
              onClick={() => onChangeLayout('vertical')}
              className={`p-1 rounded transition-colors duration-(--duration-base) ${layout === 'vertical' ? 'bg-ink-200 text-ink-900' : 'text-ink-400 hover:text-ink-700'}`}
              aria-label={t('query.layout_vertical')}
              title={t('query.layout_vertical')}
            >
              <LayoutPanelTop size={13} />
            </button>
            <button
              type="button"
              onClick={() => onChangeLayout('horizontal')}
              className={`p-1 rounded transition-colors duration-(--duration-base) ${layout === 'horizontal' ? 'bg-ink-200 text-ink-900' : 'text-ink-400 hover:text-ink-700'}`}
              aria-label={t('query.layout_horizontal')}
              title={t('query.layout_horizontal')}
            >
              <Columns2 size={13} />
            </button>
          </div>
          {saveError && (
            <span className="text-caption text-warning-600" title={t('query.autosave_failed_desc')}>
              {t('query.autosave_failed')}
            </span>
          )}
          <span className="text-caption text-ink-400 hidden sm:block tnum">{t('query.shortcut')}</span>
          <RunActionButton
            label={selectedSql.trim() ? t('query.run_selection') : sqlHasMultiple ? t('query.run_all') : t('query.run')}
            running={running}
            cancelling={cancelling}
            enabled={canRun}
            title={connectFirstHint ? t('query.connect_first') : undefined}
            onClick={onPrimaryAction}
            className="btn-primary btn-sm gap-1.5 hidden sm:flex"
            iconSize={13}
          />
        </div>
      </div>
      {contextRebuilt && (
        <div className="flex shrink-0 items-center gap-1.5 border-b border-warning-200 bg-warning-50 px-4 py-1.5 text-caption text-warning-700">
          <AlertTriangle size={13} className="shrink-0" aria-hidden="true" />
          <span>{t('spark_error.context_rebuilt')}</span>
        </div>
      )}
      <div className="flex-1 overflow-hidden">
        <CodeMirror
          value={sqlText}
          onChange={onChangeSql}
          onUpdate={(update) => {
            const sel = update.state.selection.main
            const selected = sel.empty ? '' : update.state.sliceDoc(sel.from, sel.to)
            onSelectionChange(selected)
          }}
          theme={isDark ? oneDark : 'light'}
          extensions={editorExtensions}
          height="100%"
          style={{ height: '100%', fontFamily: 'JetBrains Mono, monospace' }}
          basicSetup={{ lineNumbers: true, foldGutter: false, autocompletion: true }}
        />
      </div>
    </div>
  )
}

export default memo(SqlEditorPane)
