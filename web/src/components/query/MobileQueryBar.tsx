import { ChevronDown } from 'lucide-react'
import { memo, type RefObject } from 'react'
import { useLocale } from '../../hooks/useLocale'
import type { Database as DbType, SparkProfile } from '../../types'
import ConnectButton from '../ConnectButton'
import DbKindMeta from '../DbKindMeta'
import LivyMenuLink from '../LivyMenuLink'
import RunActionButton from '../RunActionButton'
import SparkGearMenu from '../SparkGearMenu'
import SparkUiMenuLink from '../SparkUiMenuLink'

interface MobileQueryBarProps {
  databases: DbType[]
  selectedDb: DbType | null
  sparkProfiles: SparkProfile[]
  selectedProfileId: string | null
  onSelectProfile: (profileId: string | null) => void
  onOpenProfilesDialog: () => void
  canManageInstance: boolean
  onOpenInstanceDialog: () => void
  connected: boolean
  busyId: string | null
  reconnectNeeded: boolean
  onConnect: (db: DbType) => void
  onReconnect: (db: DbType) => void
  onDisconnect: (id: string) => void
  onSelectDatabase: (dbId: string) => void
  showDbMenu: boolean
  setShowDbMenu: (show: boolean) => void
  dbMenuRef: RefObject<HTMLDivElement | null>
  selectedSql: string
  running: boolean
  cancelling: boolean
  onPrimaryAction: () => void
  onPageError: (message: string) => void
}

function MobileQueryBar({
  databases,
  selectedDb,
  sparkProfiles,
  selectedProfileId,
  onSelectProfile,
  onOpenProfilesDialog,
  canManageInstance,
  onOpenInstanceDialog,
  connected,
  busyId,
  reconnectNeeded,
  onConnect,
  onReconnect,
  onDisconnect,
  onSelectDatabase,
  showDbMenu,
  setShowDbMenu,
  dbMenuRef,
  selectedSql,
  running,
  cancelling,
  onPrimaryAction,
  onPageError,
}: MobileQueryBarProps) {
  const { t } = useLocale()

  return (
    <div className="sm:hidden fixed bottom-0 left-0 right-0 z-(--z-sticky-bar) safe-b flex items-center gap-2 px-3 py-2 bg-ink-0 border-t border-ink-200">
      {/* DB selector */}
      <div className="relative flex-1 min-w-0" ref={dbMenuRef}>
        <button
          type="button"
          onClick={() => setShowDbMenu(!showDbMenu)}
          className="flex h-10 w-full min-w-0 items-center gap-2 rounded-md border border-ink-200 bg-ink-100 px-3 text-left transition-colors duration-(--duration-base)"
        >
          <span
            className="min-w-0 flex-1 truncate text-body-strong leading-tight text-ink-900"
            title={selectedDb?.name ?? t('query.select_db')}
          >
            {selectedDb?.name ?? t('query.select_db')}
          </span>
          <ChevronDown size={13} className="text-ink-400 shrink-0" />
        </button>
        {showDbMenu && (
          <div className="absolute left-0 bottom-full mb-1 w-80 max-w-[calc(100vw-1.5rem)] bg-ink-0 border border-ink-200 rounded-lg shadow-md z-(--z-dropdown) overflow-hidden animate-overlay-enter">
            {databases.map((db) => (
              <button
                type="button"
                key={db.id}
                onClick={() => {
                  onSelectDatabase(db.id)
                  setShowDbMenu(false)
                }}
                className={`w-full text-left px-4 py-2.5 text-body hover:bg-ink-100 transition-colors duration-(--duration-base) ${selectedDb?.id === db.id ? 'text-brand-600 dark:text-brand-400 font-medium' : 'text-ink-700'}`}
              >
                <span className="flex items-center gap-2 min-w-0">
                  <span className="truncate">{db.name}</span>
                  {db.is_app_db && <span className="badge badge-brand shrink-0">{t('admin_db.app_db_badge')}</span>}
                  <DbKindMeta kind={db.kind} provider={db.provider} className="shrink-0" />
                </span>
              </button>
            ))}
            <SparkUiMenuLink selectedDb={selectedDb} onSelect={() => setShowDbMenu(false)} onError={onPageError} />
            <LivyMenuLink selectedDb={selectedDb} onSelect={() => setShowDbMenu(false)} />
          </div>
        )}
      </div>

      {selectedDb?.kind === 'spark' && (
        <SparkGearMenu
          profiles={sparkProfiles}
          selectedProfileId={selectedProfileId}
          onSelectProfile={onSelectProfile}
          onOpenManage={onOpenProfilesDialog}
          canManageInstance={canManageInstance}
          onOpenInstanceConfig={onOpenInstanceDialog}
          triggerClassName="flex h-10 w-10 shrink-0 items-center justify-center rounded-md border border-ink-200 bg-ink-100 text-ink-500 transition-colors duration-(--duration-base) hover:bg-ink-200 hover:text-ink-900"
        />
      )}

      {selectedDb && (
        <ConnectButton
          connected={connected}
          busy={busyId === selectedDb.id}
          reconnect={reconnectNeeded}
          onConnect={() => onConnect(selectedDb)}
          onReconnect={() => onReconnect(selectedDb)}
          onDisconnect={() => onDisconnect(selectedDb.id)}
        />
      )}

      <RunActionButton
        label={selectedSql.trim() ? t('query.run_selection') : t('query.run')}
        running={running}
        cancelling={cancelling}
        enabled={!!selectedDb && connected}
        title={selectedDb && !connected ? t('query.connect_first') : undefined}
        onClick={onPrimaryAction}
        className="btn-primary h-10 gap-1.5 px-4"
        iconSize={14}
      />
    </div>
  )
}

export default memo(MobileQueryBar)
