import { useState } from 'react'
import { Eye, EyeOff, Loader2, PlugZap } from 'lucide-react'
import { useLocale } from '../hooks/useLocale'
import { publishLinkMissingToken } from '../lib/database-form'
import type { ConnectionKind, ConnectionTestState } from '../lib/connection-string'

interface Props {
  /** Which engine the values are for: it selects the fields and their copy. */
  kind: ConnectionKind
  /** Connection string (PostgreSQL/MySQL) or the Query Service publish link. */
  url: string
  /** Spark only: the Query Service app token (X-Auth-Token). */
  appToken: string
  /** Spark only: optional Spark UI publish link. */
  sparkUiUrl?: string
  /** Spark only: optional Spark Jobs publish link. */
  sparkJobsUrl?: string
  /** Spark only: optional History Server publish link. */
  historyServerUrl?: string
  /** Spark only: optional Worker UI publish link (the full `?_token=` link). */
  workerUrl?: string
  /** Spark only: optional Master publish link. */
  masterUrl?: string
  testState: ConnectionTestState
  /** Error text of a failed test, shown verbatim unless it carries a translatable code. */
  testError: string
  /** Detail of the last passing test, e.g. "PostgreSQL 18.6 · 320 ms". */
  testInfo: string
  onUrlChange: (url: string) => void
  onAppTokenChange: (token: string) => void
  onSparkUiUrlChange?: (url: string) => void
  onSparkJobsUrlChange?: (url: string) => void
  onHistoryServerUrlChange?: (url: string) => void
  onWorkerUrlChange?: (url: string) => void
  onMasterUrlChange?: (url: string) => void
  onTest: () => void
  /**
   * Editing a saved registration: the stored values never come back, so every field starts empty
   * and masked, and blank means "keep what is stored".
   */
  editing?: boolean
}

type Field = 'url' | 'app' | 'sparkUiUrl' | 'sparkJobsUrl' | 'historyServerUrl' | 'workerUrl' | 'masterUrl'

function RevealToggle({ revealed, label, onToggle }: { revealed: boolean; label: string; onToggle: () => void }) {
  return (
    <button
      type="button"
      onClick={onToggle}
      className="btn-ghost absolute right-1 top-1/2 -translate-y-1/2 p-1.5"
      aria-label={label}
      title={label}
    >
      {revealed ? <EyeOff size={14} aria-hidden="true" /> : <Eye size={14} aria-hidden="true" />}
    </button>
  )
}

/**
 * The values block of the registration form: a masked field per pasted secret, the test-connection
 * button and its outcome. Pure presentation — the page owns the state machine, and the engine only
 * decides which fields and which copy are shown. SparkSQL is one service addressed by a set of
 * publish links: the Query Service (plus its app token) and one link per optional port.
 */
export default function ConnectionStringFields({
  kind,
  url,
  appToken,
  sparkUiUrl = '',
  sparkJobsUrl = '',
  historyServerUrl = '',
  workerUrl = '',
  masterUrl = '',
  testState,
  testError,
  testInfo,
  onUrlChange,
  onAppTokenChange,
  onSparkUiUrlChange,
  onSparkJobsUrlChange,
  onHistoryServerUrlChange,
  onWorkerUrlChange,
  onMasterUrlChange,
  onTest,
  editing = false,
}: Props) {
  const { t } = useLocale()
  const [revealed, setRevealed] = useState<Record<Field, boolean>>({
    url: false,
    app: false,
    sparkUiUrl: false,
    sparkJobsUrl: false,
    historyServerUrl: false,
    workerUrl: false,
    masterUrl: false,
  })
  const toggle = (field: Field) => setRevealed((current) => ({ ...current, [field]: !current[field] }))
  const testing = testState === 'testing'
  const spark = kind === 'spark'
  const mysql = kind === 'mysql'

  // Spark can only be tested once the publish link and its app token are there; a connection string
  // alone speaks for the other two engines.
  const incomplete = spark ? url.trim() === '' || appToken.trim() === '' : url.trim() === ''

  const urlMissingToken = spark && publishLinkMissingToken(url)
  const sparkUiMissingToken = spark && publishLinkMissingToken(sparkUiUrl)
  const sparkJobsMissingToken = spark && publishLinkMissingToken(sparkJobsUrl)
  const historyServerMissingToken = spark && publishLinkMissingToken(historyServerUrl)
  const masterMissingToken = spark && publishLinkMissingToken(masterUrl)

  const urlCopy = spark
    ? {
        label: 'admin_db.query_service_url',
        placeholder: 'admin_db.query_service_url_placeholder',
      }
    : mysql
      ? {
          label: 'admin_db.connection_url',
          placeholder: 'admin_db.connection_url_placeholder_mysql',
          hint: 'admin_db.connection_url_hint_mysql',
        }
      : {
          label: 'admin_db.connection_url',
          placeholder: 'admin_db.connection_url_placeholder',
          hint: 'admin_db.connection_url_hint',
        }

  const publishLinks: Array<{
    field: Field
    id: string
    label: string
    placeholder: string
    value: string
    onChange: (value: string) => void
    missingToken: boolean
  }> = [
    {
      field: 'sparkUiUrl',
      id: 'db-spark-ui-url',
      label: 'admin_db.spark_ui_url',
      placeholder: 'admin_db.spark_ui_url_placeholder',
      value: sparkUiUrl,
      onChange: (value) => onSparkUiUrlChange?.(value),
      missingToken: sparkUiMissingToken,
    },
    {
      field: 'sparkJobsUrl',
      id: 'db-spark-jobs-url',
      label: 'admin_db.spark_jobs_url',
      placeholder: 'admin_db.spark_jobs_url_placeholder',
      value: sparkJobsUrl,
      onChange: (value) => onSparkJobsUrlChange?.(value),
      missingToken: sparkJobsMissingToken,
    },
    {
      field: 'historyServerUrl',
      id: 'db-history-server-url',
      label: 'admin_db.history_url',
      placeholder: 'admin_db.history_url_placeholder',
      value: historyServerUrl,
      onChange: (value) => onHistoryServerUrlChange?.(value),
      missingToken: historyServerMissingToken,
    },
    {
      field: 'workerUrl',
      id: 'db-worker-url',
      label: 'admin_db.worker_url',
      placeholder: 'admin_db.worker_url_placeholder',
      value: workerUrl,
      onChange: (value) => onWorkerUrlChange?.(value),
      missingToken: false,
    },
    {
      field: 'masterUrl',
      id: 'db-master-url',
      label: 'admin_db.master_url',
      placeholder: 'admin_db.master_url_placeholder',
      value: masterUrl,
      onChange: (value) => onMasterUrlChange?.(value),
      missingToken: masterMissingToken,
    },
  ]

  return (
    <div className="sm:col-span-2 space-y-2">
      <label htmlFor="db-connection-url" className="label">
        {t(urlCopy.label)}
      </label>
      <div className="relative">
        <input
          id="db-connection-url"
          type={revealed.url ? 'text' : 'password'}
          className="input pr-11 font-mono text-caption"
          value={url}
          onChange={(e) => onUrlChange(e.target.value)}
          placeholder={t(editing ? 'admin_db.connection_unchanged' : urlCopy.placeholder)}
          autoComplete="off"
          spellCheck={false}
          aria-describedby={'hint' in urlCopy && urlCopy.hint ? 'db-connection-url-hint' : undefined}
        />
        <RevealToggle
          revealed={revealed.url}
          label={revealed.url ? t('admin_db.hide_connection_url') : t('admin_db.show_connection_url')}
          onToggle={() => toggle('url')}
        />
      </div>
      {'hint' in urlCopy && urlCopy.hint && (
        <p id="db-connection-url-hint" className="text-caption text-ink-500">
          {t(urlCopy.hint)}
        </p>
      )}
      {urlMissingToken && (
        <p role="alert" className="text-caption text-danger-600">
          {t('admin_db.publish_link_token_hint')}
        </p>
      )}

      {spark && (
        <>
          <div className="space-y-2 pt-1">
            <label htmlFor="db-app-token" className="label">
              {t('admin_db.spark_app_token')}
            </label>
            <div className="relative">
              <input
                id="db-app-token"
                type={revealed.app ? 'text' : 'password'}
                className="input pr-11 font-mono text-caption"
                value={appToken}
                onChange={(e) => onAppTokenChange(e.target.value)}
                placeholder={editing ? t('admin_db.connection_unchanged') : undefined}
                autoComplete="off"
                spellCheck={false}
              />
              <RevealToggle
                revealed={revealed.app}
                label={revealed.app ? t('admin_db.hide_secret') : t('admin_db.show_secret')}
                onToggle={() => toggle('app')}
              />
            </div>
          </div>

          {publishLinks.map((link) => (
            <div key={link.field} className="space-y-2 pt-1">
              <label htmlFor={link.id} className="label">
                {t(link.label)}
              </label>
              <div className="relative">
                <input
                  id={link.id}
                  type={revealed[link.field] ? 'text' : 'password'}
                  className="input pr-11 font-mono text-caption"
                  value={link.value}
                  onChange={(e) => link.onChange(e.target.value)}
                  placeholder={t(editing ? 'admin_db.connection_unchanged' : link.placeholder)}
                  autoComplete="off"
                  spellCheck={false}
                />
                <RevealToggle
                  revealed={revealed[link.field]}
                  label={revealed[link.field] ? t('admin_db.hide_connection_url') : t('admin_db.show_connection_url')}
                  onToggle={() => toggle(link.field)}
                />
              </div>
              {link.missingToken && (
                <p role="alert" className="text-caption text-danger-600">
                  {t('admin_db.publish_link_token_hint')}
                </p>
              )}
            </div>
          ))}
        </>
      )}

      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          onClick={onTest}
          disabled={testing || incomplete}
          className="btn-secondary btn-sm gap-1.5"
        >
          {testing ? (
            <Loader2 size={13} className="animate-spin" aria-hidden="true" />
          ) : (
            <PlugZap size={13} aria-hidden="true" />
          )}
          {testing ? t('admin_db.testing_connection') : t('admin_db.test_connection')}
        </button>
        {testState === 'passed' && (
          <span role="status" className="text-body text-success-600">
            {t('admin_db.test_passed')}
            {testInfo && <span className="text-ink-500"> · {testInfo}</span>}
          </span>
        )}
        {testState === 'failed' && (
          <span role="alert" className="text-body text-danger-600 break-words">
            {testError || t('admin_db.test_failed')}
          </span>
        )}
      </div>
    </div>
  )
}
