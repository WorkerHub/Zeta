import { describe, it, expect, afterEach } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import ConnectionStringFields from '../../components/ConnectionStringFields'
import { t, setLocale } from '../translations'
import type { ConnectionTestState } from '../connection-string'

afterEach(() => setLocale('en'))

const noop = () => {}

function render(props: Partial<Parameters<typeof ConnectionStringFields>[0]>) {
  return renderToStaticMarkup(
    <ConnectionStringFields
      kind="postgres"
      url=""
      appToken=""
      testState={'idle' as ConnectionTestState}
      testError=""
      testInfo=""
      onUrlChange={noop}
      onAppTokenChange={noop}
      onTest={noop}
      {...props}
    />
  )
}

describe('ConnectionStringFields', () => {
  it('masks the string by default and offers a reveal toggle', () => {
    const html = render({ url: 'postgresql://u:p@host/db' })
    expect(html).toContain('type="password"')
    expect(html).not.toContain('type="text"')
    expect(html).toContain(t('admin_db.show_connection_url'))
    expect(html).toContain(t('admin_db.connection_url_hint'))
  })

  it('shows the MySQL copy — including "TiDB Cloud Starter only" — for a mysql target', () => {
    const html = render({ kind: 'mysql', url: 'mysql://u:p@host/db' })
    const placeholder = t('admin_db.connection_url_placeholder_mysql').replace('<', '&lt;').replace('>', '&gt;')
    expect(html).toContain(placeholder)
    expect(html).toContain(t('admin_db.connection_url_hint_mysql'))
    expect(html).not.toContain(t('admin_db.connection_url_hint'))
    expect(t('admin_db.connection_url_hint_mysql')).toContain('TiDB Cloud Starter')
    expect(t('admin_db.connection_url_hint_mysql')).toMatch(/MySQL/)
  })

  it('asks a Spark target for its publish links and app token', () => {
    const html = render({ kind: 'spark', url: 'https://spark.example.com/?_token=t' })
    expect(html).toContain('id="db-connection-url" type="password"')
    expect(html).toContain('id="db-app-token" type="password"')
    expect(html).toContain(t('admin_db.query_service_url'))
    expect(html).toContain(t('admin_db.spark_app_token'))

    expect(html).toContain('id="db-spark-ui-url" type="password"')
    expect(html).toContain(t('admin_db.spark_ui_url'))
    expect(html).toContain('id="db-spark-jobs-url" type="password"')
    expect(html).toContain(t('admin_db.spark_jobs_url'))
    expect(html).toContain('id="db-history-server-url" type="password"')
    expect(html).toContain(t('admin_db.history_url'))
    expect(html).toContain('id="db-worker-url" type="password"')
    expect(html).toContain(t('admin_db.worker_url'))
    expect(html).toContain('id="db-master-url" type="password"')
    expect(html).toContain(t('admin_db.master_url'))

    // No SQL connection-string copy leaks into the Spark form
    expect(html).not.toContain(t('admin_db.connection_url_hint'))
  })

  it('does not render Spark fields for non-Spark targets', () => {
    const pgHtml = render({ kind: 'postgres', url: 'postgresql://u:p@host/db' })
    expect(pgHtml).not.toContain('id="db-app-token"')
    expect(pgHtml).not.toContain('id="db-spark-ui-url"')
    expect(pgHtml).not.toContain('id="db-spark-jobs-url"')
    expect(pgHtml).not.toContain('id="db-history-server-url"')
    expect(pgHtml).not.toContain('id="db-worker-url"')
    expect(pgHtml).not.toContain('id="db-master-url"')

    const mysqlHtml = render({ kind: 'mysql', url: 'mysql://u:p@host/db' })
    expect(mysqlHtml).not.toContain('id="db-app-token"')
    expect(mysqlHtml).not.toContain('id="db-spark-ui-url"')
    expect(mysqlHtml).not.toContain('id="db-spark-jobs-url"')
    expect(mysqlHtml).not.toContain('id="db-history-server-url"')
    expect(mysqlHtml).not.toContain('id="db-worker-url"')
    expect(mysqlHtml).not.toContain('id="db-master-url"')
  })

  it('masks every Spark publish link in edit mode and offers a reveal toggle', () => {
    const html = render({ kind: 'spark', editing: true })
    expect(html).toContain('id="db-connection-url" type="password"')
    expect(html).toContain('id="db-app-token" type="password"')
    expect(html).toContain('id="db-spark-ui-url" type="password"')
    expect(html).toContain('id="db-spark-jobs-url" type="password"')
    expect(html).toContain('id="db-history-server-url" type="password"')
    expect(html).toContain('id="db-worker-url" type="password"')
    expect(html).toContain('id="db-master-url" type="password"')
  })

  it('masks the Worker UI publish link because it carries the token', () => {
    const html = render({ kind: 'spark', workerUrl: 'https://worker-ui.example.com/?_token=secret' })
    expect(html).toContain('id="db-worker-url" type="password"')
    expect(html).toContain(t('admin_db.show_connection_url'))
    expect(html).toContain(t('admin_db.worker_url'))
  })

  it('shows the token alert only when a publish link is filled without a token', () => {
    const hint = t('admin_db.publish_link_token_hint')
    expect(render({ kind: 'spark' })).not.toContain(hint)
    expect(render({ kind: 'spark', historyServerUrl: 'https://history.example.com/?_token=t' })).not.toContain(hint)

    const missing = render({ kind: 'spark', historyServerUrl: 'https://history.example.com' })
    expect(missing).toContain('role="alert"')
    expect(missing).toContain(hint)
  })

  it('disables the test button until something is typed', () => {
    expect(render({ url: '' })).toContain('disabled')
    expect(render({ url: '   ' })).toContain('disabled')
    expect(render({ url: 'postgresql://u:p@host/db' })).not.toContain('disabled')
  })

  it('needs the Spark publish link and app token before it can test', () => {
    const link = 'https://spark.example.com/?_token=t'
    expect(render({ kind: 'spark', url: link })).toContain('disabled')
    expect(render({ kind: 'spark', url: link, appToken: 'a' })).not.toContain('disabled')
  })

  it('shows a spinner and a busy label while testing', () => {
    const html = render({ url: 'postgresql://u:p@host/db', testState: 'testing' })
    expect(html).toContain(t('admin_db.testing_connection'))
    expect(html).toContain('animate-spin')
    expect(html).toContain('disabled')
  })

  it('announces a passing test with its detail', () => {
    const html = render({ url: 'postgresql://u:p@host/db', testState: 'passed', testInfo: 'PostgreSQL 18.6 · 320 ms' })
    expect(html).toContain('role="status"')
    expect(html).toContain(t('admin_db.test_passed'))
    expect(html).toContain('PostgreSQL 18.6 · 320 ms')
    expect(html).not.toContain('role="alert"')
  })

  it('renders a failed test as an escaped alert', () => {
    const html = render({
      url: 'postgresql://u:wrong@host/db',
      testState: 'failed',
      testError: 'password authentication failed <script>alert(1)</script>',
    })
    expect(html).toContain('role="alert"')
    expect(html).toContain('password authentication failed')
    expect(html).not.toContain('<script>')
    expect(html).toContain('&lt;script&gt;')
    expect(html).not.toContain('role="status"')
  })

  it('falls back to a generic failure line when the error text is empty', () => {
    expect(render({ url: 'postgresql://u:p@host/db', testState: 'failed' })).toContain(t('admin_db.test_failed'))
  })

  it('has the Spark copy in Chinese too', () => {
    setLocale('zh')
    const html = render({ kind: 'spark', url: 'https://spark.example.com/?_token=t' })
    expect(html).toContain('查询服务发布链接')
    expect(html).toContain('应用令牌')
    expect(html).toContain('Spark UI 发布链接')
    expect(html).toContain('Spark 作业发布链接')
    expect(html).toContain('History Server 发布链接')
    expect(html).toContain('Worker UI 发布链接')
    expect(html).toContain('Master 发布链接')
  })
})
