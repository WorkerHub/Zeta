import { AlertCircle, ChevronDown, Info, Loader2, Play } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import KeyValueEditor from '../components/KeyValueEditor'
import { useLivyBatches } from '../hooks/useLivyBatches'
import { useLocale } from '../hooks/useLocale'
import { ApiError, jarsApi, livyApi } from '../lib/api'
import { formatBytes } from '../lib/format'
import { fileSha256, MAX_JAR_BYTES, putToUploadUrl } from '../lib/jar-upload'
import { rowsToEntries } from '../lib/spark-instance'
import { EXECUTOR_MEMORY_LIMIT, parseCsvList, parseSparkMemory, RESERVED_CONF_KEYS } from '../lib/spark-jobs'
import { formatTtl } from '../lib/time'
import type { JarUploadSummary, ProfileEntry } from '../types'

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
  const { locale, t } = useLocale()
  const { hasActive } = useLivyBatches(id, { autoRefresh: true })

  // 基本区
  const [jarSourceType, setJarSourceType] = useState<'url' | 'file' | 'upload'>('url')
  const [file, setFile] = useState('')
  const [className, setClassName] = useState('')
  const [args, setArgs] = useState('')

  // 本地上传区
  const [uploadRecordId, setUploadRecordId] = useState<string | null>(null)
  const [uploadFileName, setUploadFileName] = useState<string | null>(null)
  const [uploadPhase, setUploadPhase] = useState<'idle' | 'hashing' | 'uploading' | 'ready'>('idle')
  const [uploadProgress, setUploadProgress] = useState(0)
  const [uploadError, setUploadError] = useState('')
  const [recentUploads, setRecentUploads] = useState<JarUploadSummary[]>([])
  const [recentLoading, setRecentLoading] = useState(false)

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

  // 并发守卫：快速重选文件/刷新列表时丢弃过期异步链路的写状态，避免旧结果覆盖新选择。
  const pickSeqRef = useRef(0)
  const recentSeqRef = useRef(0)

  const loadRecentUploads = useCallback(async () => {
    const seq = ++recentSeqRef.current
    setRecentLoading(true)
    try {
      const res = await jarsApi.listUploads()
      if (recentSeqRef.current !== seq) return
      setRecentUploads(res.results || [])
    } catch {
      if (recentSeqRef.current !== seq) return
      setRecentUploads([])
    } finally {
      if (recentSeqRef.current === seq) setRecentLoading(false)
    }
  }, [])

  useEffect(() => {
    if (jarSourceType === 'upload') loadRecentUploads()
  }, [jarSourceType, loadRecentUploads])

  const validateConf = (row: ProfileEntry) => {
    const key = row.key.trim()
    if (RESERVED_CONF_KEYS.some((reserved) => reserved === key)) {
      return t('livy.conf_reserved_key', { key })
    }
    return null
  }

  const handlePickFile = async (selected: File) => {
    const seq = ++pickSeqRef.current
    setUploadError('')
    if (selected.size > MAX_JAR_BYTES) {
      setUploadError(t('livy.upload_over_limit'))
      return
    }
    setUploadPhase('hashing')
    try {
      const sha256 = await fileSha256(selected)
      if (pickSeqRef.current !== seq) return
      const created = await jarsApi.createUpload({ filename: selected.name, size: selected.size, sha256 })
      if (pickSeqRef.current !== seq) return
      if (created.reused) {
        setUploadRecordId(created.record.id)
        setUploadFileName(created.record.filename)
        setUploadPhase('ready')
        return
      }
      setUploadPhase('uploading')
      setUploadProgress(0)
      await putToUploadUrl(created.upload_url, selected, (pct) => {
        if (pickSeqRef.current === seq) setUploadProgress(pct)
      })
      if (pickSeqRef.current !== seq) return
      const completed = await jarsApi.completeUpload({
        key: created.key,
        filename: selected.name,
        size: selected.size,
        sha256,
      })
      if (pickSeqRef.current !== seq) return
      setUploadRecordId(completed.id)
      setUploadFileName(completed.filename)
      setUploadPhase('ready')
      loadRecentUploads()
    } catch (err) {
      if (pickSeqRef.current !== seq) return
      setUploadPhase('idle')
      setUploadError(err instanceof Error ? err.message : t('errors.generic'))
    }
  }

  const handleSelectRecent = (row: JarUploadSummary) => {
    pickSeqRef.current += 1
    setUploadProgress(0)
    setUploadError('')
    setUploadRecordId(row.id)
    setUploadFileName(row.filename)
    setUploadPhase('ready')
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!id || submitting || hasActive || executorOverLimit) return

    if (confRows.some((row) => RESERVED_CONF_KEYS.some((key) => key === row.key.trim()))) {
      setSubmitError(t('livy.conf_reserved_submit'))
      return
    }

    let submitFile: string
    if (jarSourceType === 'upload') {
      if (!uploadRecordId) return
      setSubmitting(true)
      setSubmitError('')
      try {
        const signed = await jarsApi.signUpload(uploadRecordId)
        submitFile = signed.download_url
      } catch (err) {
        if (err instanceof ApiError && err.status === 410) {
          setSubmitError(t('livy.upload_expired'))
          loadRecentUploads()
        } else {
          setSubmitError(err instanceof Error ? err.message : t('errors.generic'))
        }
        setSubmitting(false)
        return
      }
    } else {
      submitFile = file.trim()
      if (!submitFile) return
      setSubmitting(true)
      setSubmitError('')
    }

    try {
      const trimmedClass = className.trim()
      const trimmedArgs = args.trim()
      const splitArgs = trimmedArgs ? trimmedArgs.split(/\s+/).filter(Boolean) : undefined

      await livyApi.submitBatch(id, {
        file: submitFile,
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
      <div className="px-6 py-8">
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
                  <button
                    type="button"
                    onClick={() => setJarSourceType('upload')}
                    className={`px-2 py-0.5 rounded ${
                      jarSourceType === 'upload' ? 'bg-ink-0 text-ink-900 font-medium' : 'text-ink-500'
                    }`}
                  >
                    {t('livy.batch_jar_upload')}
                  </button>
                </div>
              </div>
              {jarSourceType === 'upload' ? (
                <div className="space-y-2">
                  <label className="btn-secondary btn-sm cursor-pointer">
                    <input
                      type="file"
                      className="hidden"
                      accept=".jar"
                      onChange={(e) => {
                        const selected = e.target.files?.[0]
                        if (selected) handlePickFile(selected)
                        e.target.value = ''
                      }}
                    />
                    {t('livy.upload_choose')}
                  </label>
                  {uploadPhase === 'hashing' && <p className="text-caption text-ink-500">{t('livy.upload_hashing')}</p>}
                  {uploadPhase === 'uploading' && (
                    <p className="text-caption text-ink-500">{t('livy.upload_uploading', { pct: uploadProgress })}</p>
                  )}
                  {uploadPhase === 'ready' && uploadFileName && (
                    <p className="text-caption text-ink-500 font-mono break-all">{uploadFileName}</p>
                  )}
                  {uploadError && (
                    <p role="alert" className="text-caption text-danger-600 flex items-center gap-1">
                      <AlertCircle size={13} /> {uploadError}
                    </p>
                  )}
                  <div className="space-y-1 pt-1">
                    <p className="label text-caption">{t('livy.upload_recent')}</p>
                    {recentLoading ? (
                      <p className="text-caption text-ink-400">{t('livy.loading')}</p>
                    ) : recentUploads.length === 0 ? (
                      <p className="text-caption text-ink-400">{t('livy.upload_empty')}</p>
                    ) : (
                      <ul className="divide-y divide-ink-100 border border-ink-200 rounded">
                        {recentUploads.map((row) => (
                          <li key={row.id}>
                            <button
                              type="button"
                              onClick={() => handleSelectRecent(row)}
                              className="w-full text-left px-3 py-2 hover:bg-ink-100 flex items-center justify-between gap-2"
                            >
                              <span className="font-mono text-caption break-all">{row.filename}</span>
                              <span className="text-micro text-ink-500 whitespace-nowrap">
                                {formatBytes(row.size_bytes)} ·{' '}
                                {t('livy.upload_remaining', {
                                  time: formatTtl(row.expires_at - Math.floor(Date.now() / 1000), locale),
                                })}
                              </span>
                            </button>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </div>
              ) : (
                <input
                  id="batch-jar-input"
                  type="text"
                  value={file}
                  onChange={(e) => setFile(e.target.value)}
                  placeholder={
                    jarSourceType === 'url'
                      ? t('livy.batch_file_placeholder_url')
                      : t('livy.batch_file_placeholder_file')
                  }
                  required
                  className="input font-mono text-caption"
                />
              )}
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
              disabled={
                submitting ||
                hasActive ||
                executorOverLimit ||
                (jarSourceType === 'upload' ? uploadPhase !== 'ready' || !uploadRecordId : !file.trim())
              }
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
