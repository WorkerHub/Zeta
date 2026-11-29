import { AlertCircle, ArrowLeft, ChevronDown, Info, Loader2, Play } from 'lucide-react'
import { useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import KeyValueEditor from '../components/KeyValueEditor'
import { useLivyBatches } from '../hooks/useLivyBatches'
import { useLocale } from '../hooks/useLocale'
import { livyApi } from '../lib/api'
import { rowsToEntries } from '../lib/spark-instance'
import { EXECUTOR_MEMORY_LIMIT, parseCsvList, parseSparkMemory, RESERVED_CONF_KEYS } from '../lib/spark-jobs'
import type { ProfileEntry } from '../types'

function SectionToggle({ label, open, onToggle }: { label: string; open: boolean; onToggle: () => void }) {
  return (
    <button
      type="button"
      onClick={onToggle}
      className="flex items-center justify-between w-full py-2 text-body-strong text-ink-900"
    >
      <span>{label}</span>
      <ChevronDown size={15} className={`text-ink-400 transition-transform ${open ? 'rotate-180' : ''}`} />
    </button>
  )
}

export default function SparkJobSubmitPage() {
  const { id } = useParams<{ id: string }>()
  const navigate = useNavigate()
  const { t } = useLocale()
  const { hasActive } = useLivyBatches(id)

  // 基本区
  const [jarSourceType, setJarSourceType] = useState<'url' | 'file'>('url')
  const [file, setFile] = useState('')
  const [className, setClassName] = useState('')
  const [args, setArgs] = useState('')

  // 依赖文件区
  const [jars, setJars] = useState('')
  const [files, setFiles] = useState('')
  const [pyFiles, setPyFiles] = useState('')
  const [archives, setArchives] = useState('')

  // 资源区
  const [driverMemory, setDriverMemory] = useState('1g')
  const [executorMemory, setExecutorMemory] = useState('1g')

  // 附加配置区
  const [confRows, setConfRows] = useState<ProfileEntry[]>([{ key: '', value: '' }])

  // 折叠区
  const [depsOpen, setDepsOpen] = useState(false)
  const [resourcesOpen, setResourcesOpen] = useState(false)
  const [confOpen, setConfOpen] = useState(false)

  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState('')

  const executorValue = parseSparkMemory(executorMemory)
  const executorOverLimit =
    executorValue !== null && EXECUTOR_MEMORY_LIMIT !== null && executorValue > EXECUTOR_MEMORY_LIMIT

  const validateConf = (row: ProfileEntry) => {
    const key = row.key.trim()
    if (RESERVED_CONF_KEYS.some((reserved) => reserved === key)) {
      return t('livy.conf_reserved_key', { key })
    }
    return null
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!id) return
    const trimmedFile = file.trim()
    if (!trimmedFile || submitting || hasActive || executorOverLimit) return

    if (confRows.some((row) => RESERVED_CONF_KEYS.some((key) => key === row.key.trim()))) {
      setSubmitError(t('livy.conf_reserved_submit'))
      return
    }

    setSubmitting(true)
    setSubmitError('')
    try {
      const trimmedClass = className.trim()
      const trimmedArgs = args.trim()
      const splitArgs = trimmedArgs ? trimmedArgs.split(/\s+/).filter(Boolean) : undefined

      await livyApi.submitBatch(id, {
        file: trimmedFile,
        className: trimmedClass || undefined,
        args: splitArgs,
        jars: parseCsvList(jars),
        files: parseCsvList(files),
        pyFiles: parseCsvList(pyFiles),
        archives: parseCsvList(archives),
        driverMemory,
        executorMemory,
        conf: rowsToEntries(confRows),
      })
      navigate(`/datasources/${id}/spark-jobs`)
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : t('errors.generic'))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="min-h-screen bg-ink-50">
      <header className="px-6 py-3 border-b border-ink-200 flex items-center gap-2.5 bg-ink-0">
        <button type="button" onClick={() => navigate(-1)} className="btn-ghost btn-sm gap-1.5">
          <ArrowLeft size={14} /> {t('livy.back')}
        </button>
      </header>

      <div className="max-w-2xl mx-auto px-6 py-8">
        <h1 className="text-heading text-ink-950 mb-6">{t('livy.submit_page_title')}</h1>

        {hasActive && (
          <div className="p-4 mb-4 rounded bg-warning-50 text-warning-800 text-caption flex items-center gap-2">
            <Info size={14} />
            <span>{t('livy.submit_blocked_active')}</span>
            <Link to={`/datasources/${id}/spark-jobs`} className="underline ml-auto whitespace-nowrap">
              {t('livy.view_jobs')}
            </Link>
          </div>
        )}

        <form onSubmit={handleSubmit} className="card p-5 flex flex-col gap-4">
          {/* 基本区（常开） */}
          <div className="space-y-3">
            <h2 className="text-body-strong text-ink-900">{t('livy.section_basic')}</h2>
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <label htmlFor="batch-jar-input" className="label text-caption">
                  {t('livy.batch_jar_source')}
                </label>
                <div className="flex items-center gap-1 rounded border border-ink-200 bg-ink-100 p-0.5 text-micro">
                  <button
                    type="button"
                    onClick={() => setJarSourceType('url')}
                    className={`px-2 py-0.5 rounded ${
                      jarSourceType === 'url' ? 'bg-ink-0 text-ink-900 font-medium' : 'text-ink-500'
                    }`}
                  >
                    {t('livy.batch_jar_url')}
                  </button>
                  <button
                    type="button"
                    onClick={() => setJarSourceType('file')}
                    className={`px-2 py-0.5 rounded ${
                      jarSourceType === 'file' ? 'bg-ink-0 text-ink-900 font-medium' : 'text-ink-500'
                    }`}
                  >
                    {t('livy.batch_jar_file')}
                  </button>
                </div>
              </div>
              <input
                id="batch-jar-input"
                type="text"
                value={file}
                onChange={(e) => setFile(e.target.value)}
                placeholder={
                  jarSourceType === 'url' ? t('livy.batch_file_placeholder_url') : t('livy.batch_file_placeholder_file')
                }
                required
                className="input font-mono text-caption"
              />
            </div>

            <div className="space-y-1.5">
              <label htmlFor="batch-class-input" className="label text-caption">
                {t('livy.batch_class')}
              </label>
              <input
                id="batch-class-input"
                type="text"
                value={className}
                onChange={(e) => setClassName(e.target.value)}
                placeholder={t('livy.batch_class_placeholder')}
                className="input font-mono text-caption"
              />
            </div>

            <div className="space-y-1.5">
              <label htmlFor="batch-args-input" className="label text-caption">
                {t('livy.batch_args')}
              </label>
              <input
                id="batch-args-input"
                type="text"
                value={args}
                onChange={(e) => setArgs(e.target.value)}
                placeholder={t('livy.batch_args_placeholder')}
                className="input font-mono text-caption"
              />
            </div>
          </div>

          {/* 依赖文件区（默认折叠） */}
          <div className="border-t border-ink-200 pt-2">
            <SectionToggle
              label={t('livy.section_dependencies')}
              open={depsOpen}
              onToggle={() => setDepsOpen((v) => !v)}
            />
            {depsOpen && (
              <div className="grid sm:grid-cols-2 gap-3 mt-3">
                {(
                  [
                    ['jars', t('livy.dep_jars'), jars, setJars],
                    ['files', t('livy.dep_files'), files, setFiles],
                    ['pyFiles', t('livy.dep_pyfiles'), pyFiles, setPyFiles],
                    ['archives', t('livy.dep_archives'), archives, setArchives],
                  ] as const
                ).map(([name, label, value, setValue]) => (
                  <div key={name} className="space-y-1.5">
                    <label htmlFor={`batch-${name}`} className="label text-caption">
                      {label}
                    </label>
                    <input
                      id={`batch-${name}`}
                      type="text"
                      value={value}
                      onChange={(e) => setValue(e.target.value)}
                      placeholder={t('livy.dep_placeholder')}
                      className="input font-mono text-caption"
                    />
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* 资源区（默认折叠） */}
          <div className="border-t border-ink-200 pt-2">
            <SectionToggle
              label={t('livy.section_resources')}
              open={resourcesOpen}
              onToggle={() => setResourcesOpen((v) => !v)}
            />
            {resourcesOpen && (
              <div className="grid sm:grid-cols-2 gap-3 mt-3">
                <div className="space-y-1.5">
                  <label htmlFor="batch-driver-memory" className="label text-caption">
                    {t('livy.driver_memory')}
                  </label>
                  <input
                    id="batch-driver-memory"
                    type="text"
                    value={driverMemory}
                    onChange={(e) => setDriverMemory(e.target.value)}
                    className="input font-mono text-caption"
                  />
                </div>
                <div className="space-y-1.5">
                  <label htmlFor="batch-executor-memory" className="label text-caption">
                    {t('livy.executor_memory')}
                  </label>
                  <input
                    id="batch-executor-memory"
                    type="text"
                    value={executorMemory}
                    onChange={(e) => setExecutorMemory(e.target.value)}
                    className="input font-mono text-caption"
                  />
                  {executorOverLimit && <p className="text-micro text-danger-600">{t('livy.executor_memory_limit')}</p>}
                </div>
              </div>
            )}
          </div>

          {/* 附加配置区（默认折叠） */}
          <div className="border-t border-ink-200 pt-2">
            <SectionToggle label={t('livy.section_advanced')} open={confOpen} onToggle={() => setConfOpen((v) => !v)} />
            {confOpen && (
              <div className="mt-3">
                <KeyValueEditor
                  rows={confRows}
                  onChange={setConfRows}
                  validate={validateConf}
                  placeholders={{ key: 'spark.foo.bar', value: 'value' }}
                />
              </div>
            )}
          </div>

          {submitError && (
            <p role="alert" className="text-caption text-danger-600 flex items-center gap-1">
              <AlertCircle size={13} /> {submitError}
            </p>
          )}

          <div className="flex items-center justify-end gap-3">
            <button
              type="submit"
              disabled={submitting || !file.trim() || hasActive || executorOverLimit}
              className="btn-primary btn-sm gap-1.5"
            >
              {submitting ? <Loader2 size={13} className="animate-spin" /> : <Play size={13} />}
              <span>{submitting ? t('livy.batch_submitting') : t('livy.batch_submit')}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}
