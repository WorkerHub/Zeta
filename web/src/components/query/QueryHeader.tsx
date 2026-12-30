import { ChevronDown, Globe, History, Info, LogOut, Monitor, Moon, Shield, Sun, User as UserIcon } from 'lucide-react'
import { memo, type RefObject } from 'react'
import { Link } from 'react-router-dom'
import { useLocale } from '../../hooks/useLocale'
import type { Theme } from '../../hooks/useTheme'
import type { Database as DbType, SparkProfile, User } from '../../types'
import ConnectButton from '../ConnectButton'
import DbKindMeta from '../DbKindMeta'
import LivyMenuLink from '../LivyMenuLink'
import Logo from '../Logo'
import SparkGearMenu from '../SparkGearMenu'
import SparkUiMenuLink from '../SparkUiMenuLink'

const THEME_ICONS = { auto: Monitor, light: Sun, dark: Moon }

interface QueryHeaderProps {
  user: User | null
  logout: () => Promise<void>
  theme: Theme
  cycleTheme: () => void
  databases: DbType[]
  selectedDb: DbType | null
  selectedProfileName: string | null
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
  dbMenuDesktopRef: RefObject<HTMLDivElement | null>
  showUserMenu: boolean
  setShowUserMenu: (show: boolean) => void
  userMenuRef: RefObject<HTMLDivElement | null>
  showRunHistory: boolean
  setShowRunHistory: (show: boolean) => void
  historyBtnRef: RefObject<HTMLButtonElement | null>
  onPageError: (message: string) => void
}

function QueryHeader({
  user,
  logout,
  theme,
  cycleTheme,
  databases,
  selectedDb,
  selectedProfileName,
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
  dbMenuDesktopRef,
  showUserMenu,
  setShowUserMenu,
  userMenuRef,
  showRunHistory,
  setShowRunHistory,
  historyBtnRef,
  onPageError,
}: QueryHeaderProps) {
  const { t, locale, changeLocale } = useLocale()
  const ThemeIcon = THEME_ICONS[theme]

  return (
    <header className="flex items-center gap-3 px-4 py-2.5 border-b border-ink-200 bg-ink-0 shrink-0">
      <div className="flex items-center gap-2 mr-2">
        <Logo size="sm" />
        <span className="text-body-strong text-ink-900 hidden sm:block">{t('app.name')}</span>
      </div>

      {/* Target switcher and its connect button — hidden on mobile (shown in the bottom bar) */}
      <div className="hidden sm:flex items-center gap-1.5">
        <div className="relative" ref={dbMenuDesktopRef}>
          <button
            type="button"
            onClick={() => setShowDbMenu(!showDbMenu)}
            className="relative flex h-9 w-[140px] items-center rounded-md border border-ink-200 bg-ink-100 pl-3 pr-8 text-left transition-colors duration-(--duration-base) hover:bg-ink-200"
          >
            {selectedDb?.kind === 'spark' ? (
              <span className="flex min-w-0 flex-col justify-center gap-0.5">
                <span
                  className="min-w-0 truncate text-body-strong leading-tight text-ink-900"
                  title={selectedDb?.name ?? t('query.select_db')}
                >
                  {selectedDb?.name ?? t('query.select_db')}
                </span>
                <span className="min-w-0 truncate text-[9px] leading-tight text-ink-400 opacity-80">
                  {selectedProfileName ?? t('spark.default_profile')}
                </span>
              </span>
            ) : (
              <span
                className="min-w-0 truncate text-body-strong leading-tight text-ink-900"
                title={selectedDb?.name ?? t('query.select_db')}
              >
                {selectedDb?.name ?? t('query.select_db')}
              </span>
            )}
            <ChevronDown size={13} className="absolute right-[11px] top-1/2 -translate-y-1/2 text-ink-400" />
          </button>
          {showDbMenu && (
            <div className="absolute left-0 top-full mt-1 w-80 bg-ink-0 border border-ink-200 rounded-lg shadow-md z-(--z-dropdown) overflow-hidden animate-overlay-enter">
              {databases.length === 0 ? (
                <p className="px-4 py-3 text-body text-ink-500">{t('query.no_databases')}</p>
              ) : (
                databases.map((db) => (
                  <button
                    type="button"
                    key={db.id}
                    onClick={() => {
                      onSelectDatabase(db.id)
                      setShowDbMenu(false)
                    }}
                    className={`w-full text-left px-4 py-2.5 text-body hover:bg-ink-100 transition-colors duration-(--duration-base) ${
                      selectedDb?.id === db.id ? 'text-brand-600 dark:text-brand-400 font-medium' : 'text-ink-700'
                    }`}
                  >
                    <span className="flex items-center gap-2 min-w-0">
                      <span className="truncate">{db.name}</span>
                      {db.is_app_db && <span className="badge badge-brand shrink-0">{t('admin_db.app_db_badge')}</span>}
                      <DbKindMeta kind={db.kind} provider={db.provider} className="shrink-0" />
                    </span>
                  </button>
                ))
              )}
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
            triggerClassName="flex h-9 w-9 shrink-0 items-center justify-center rounded-md border border-ink-200 bg-ink-100 text-ink-500 transition-colors duration-(--duration-base) hover:bg-ink-200 hover:text-ink-900"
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
      </div>

      <div className="flex-1" />

      {/* Run history drawer entry */}
      <button
        ref={historyBtnRef}
        type="button"
        onClick={() => {
          historyBtnRef.current?.focus()
          setShowRunHistory(true)
        }}
        aria-expanded={showRunHistory}
        aria-haspopup="dialog"
        aria-controls={showRunHistory ? 'run-history-panel' : undefined}
        aria-label={t('runs.open_history')}
        title={t('runs.history')}
        className={`btn-ghost btn-sm gap-1.5 ${showRunHistory ? 'text-brand-600 dark:text-brand-400 bg-brand-50' : ''}`}
      >
        <History size={15} />
        <span className="hidden sm:inline">{t('query.history')}</span>
      </button>

      {/* Language toggle */}
      <button
        type="button"
        onClick={() => changeLocale(locale === 'en' ? 'zh' : 'en')}
        className="btn-ghost btn-sm p-2"
        aria-label={t('lang.label')}
        title={t('lang.label')}
      >
        <Globe size={15} />
      </button>

      {/* Theme toggle */}
      <button
        type="button"
        onClick={cycleTheme}
        className="btn-ghost btn-sm p-2"
        aria-label={`${t('theme.label')}: ${t(`theme.${theme}`)}`}
        title={`${t('theme.label')}: ${t(`theme.${theme}`)}`}
      >
        <ThemeIcon size={15} />
      </button>

      {/* User menu */}
      <div className="relative" ref={userMenuRef}>
        <button
          type="button"
          onClick={() => setShowUserMenu(!showUserMenu)}
          aria-haspopup="menu"
          aria-expanded={showUserMenu}
          aria-label={user?.name ?? t('user.account_settings')}
          className="w-8 h-8 rounded-full bg-ink-100 border border-ink-200 flex items-center justify-center text-ink-500 hover:text-ink-900 hover:bg-ink-200 transition-colors duration-(--duration-base) text-caption font-semibold"
        >
          {user?.name?.[0]?.toUpperCase() ?? '?'}
        </button>
        {showUserMenu && (
          <div className="absolute right-0 top-full mt-1 w-48 bg-ink-0 border border-ink-200 rounded-lg shadow-md z-(--z-dropdown) overflow-hidden animate-overlay-enter">
            <div className="px-4 py-3 border-b border-ink-200">
              <p className="text-body-strong text-ink-900 truncate">{user?.name}</p>
              <p className="text-caption text-ink-500 truncate">{user?.email}</p>
            </div>
            <Link
              to="/profile"
              onClick={() => setShowUserMenu(false)}
              className="flex items-center gap-2 px-4 py-2.5 text-body text-ink-700 hover:bg-ink-100 hover:text-ink-950 transition-colors duration-(--duration-base)"
            >
              <UserIcon size={14} /> {t('user.account_settings')}
            </Link>
            {user?.role === 'admin' && (
              <Link
                to="/admin"
                onClick={() => setShowUserMenu(false)}
                className="flex items-center gap-2 px-4 py-2.5 text-body text-ink-700 hover:bg-ink-100 hover:text-ink-950 transition-colors duration-(--duration-base)"
              >
                <Shield size={14} /> {t('user.admin_panel')}
              </Link>
            )}
            <Link
              to="/about"
              onClick={() => setShowUserMenu(false)}
              className="flex items-center gap-2 px-4 py-2.5 text-body text-ink-700 hover:bg-ink-100 hover:text-ink-950 transition-colors duration-(--duration-base)"
            >
              <Info size={14} /> {t('user.about')}
            </Link>
            <button
              type="button"
              onClick={logout}
              className="w-full flex items-center gap-2 px-4 py-2.5 text-body text-danger-600 hover:bg-ink-100 transition-colors duration-(--duration-base) border-t border-ink-200"
            >
              <LogOut size={14} /> {t('user.sign_out')}
            </button>
          </div>
        )}
      </div>
    </header>
  )
}

export default memo(QueryHeader)
