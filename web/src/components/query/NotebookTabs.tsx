import { Plus, X } from 'lucide-react'
import { memo, useState } from 'react'
import { useLocale } from '../../hooks/useLocale'
import type { Notebook } from '../../types'

interface NotebookTabsProps {
  notebooks: Notebook[]
  activeId: string | null
  canCreate: boolean
  onSelect: (id: string) => void
  onCreate: () => void
  onRename: (id: string, name: string) => void
  onRequestDelete: (id: string) => void
}

function NotebookTabs({
  notebooks,
  activeId,
  canCreate,
  onSelect,
  onCreate,
  onRename,
  onRequestDelete,
}: NotebookTabsProps) {
  const { t } = useLocale()
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [renameValue, setRenameValue] = useState('')

  return (
    <div
      id="notebook-tabs"
      role="tablist"
      className="flex items-center border-b border-ink-200 bg-ink-0 shrink-0 overflow-x-auto min-h-[36px] [scrollbar-width:thin]"
    >
      {notebooks.map((nb) => (
        <div
          key={nb.id}
          role="tab"
          tabIndex={0}
          aria-selected={nb.id === activeId}
          className={`group flex items-center gap-1 px-3 py-1.5 text-body border-r border-ink-200 cursor-pointer shrink-0 select-none transition-colors duration-(--duration-base) ${
            nb.id === activeId
              ? 'text-brand-700 dark:text-brand-400 bg-ink-50 font-medium border-b-2 border-b-brand-500'
              : 'text-ink-500 hover:text-ink-900 hover:bg-ink-50'
          }`}
          onClick={() => onSelect(nb.id)}
          onKeyDown={(e) => {
            if (e.target !== e.currentTarget) return
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault()
              onSelect(nb.id)
            } else if (e.key === 'F2') {
              e.preventDefault()
              setRenamingId(nb.id)
              setRenameValue(nb.name)
            }
          }}
        >
          {renamingId === nb.id ? (
            <input
              // biome-ignore lint/a11y/noAutofocus: the rename input appears on demand and must take focus to be usable
              autoFocus
              value={renameValue}
              onChange={(e) => setRenameValue(e.target.value)}
              onBlur={() => {
                onRename(nb.id, renameValue)
                setRenamingId(null)
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  onRename(nb.id, renameValue)
                  setRenamingId(null)
                }
                if (e.key === 'Escape') setRenamingId(null)
              }}
              onClick={(e) => e.stopPropagation()}
              className="bg-transparent outline-none border-b border-brand-500 w-24 text-body"
            />
          ) : (
            // biome-ignore lint/a11y/noStaticElementInteractions: double-click rename is a mouse shortcut; keyboard users press F2 on the focused tab
            <span
              className="max-w-[120px] truncate"
              onDoubleClick={(e) => {
                e.stopPropagation()
                setRenamingId(nb.id)
                setRenameValue(nb.name)
              }}
            >
              {nb.name}
            </span>
          )}
          {notebooks.length > 1 && (
            <button
              type="button"
              aria-label={`${t('common.delete')} ${nb.name}`}
              onClick={(e) => {
                e.stopPropagation()
                onRequestDelete(nb.id)
              }}
              className="opacity-0 group-hover:opacity-100 focus:opacity-100 p-0.5 rounded hover:bg-ink-200 text-ink-400 hover:text-ink-700 transition-opacity duration-(--duration-base)"
            >
              <X size={11} />
            </button>
          )}
        </div>
      ))}
      <button
        type="button"
        onClick={onCreate}
        disabled={!canCreate}
        aria-label={canCreate ? t('notebook.new') : t('notebook.limit_reached')}
        title={canCreate ? t('notebook.new') : t('notebook.limit_reached')}
        className="shrink-0 px-2.5 py-1.5 text-ink-400 hover:text-ink-700 disabled:opacity-40 disabled:cursor-not-allowed transition-colors duration-(--duration-base)"
      >
        <Plus size={14} />
      </button>
    </div>
  )
}

export default memo(NotebookTabs)
