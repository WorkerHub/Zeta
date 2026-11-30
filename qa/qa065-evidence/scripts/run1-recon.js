// QA065 run1 — 侦察：部署面登记状态 + 作业现状 + session 双 Cookie 铸造 + SHS 应用清单
// 生产实机验证（Jim, todo #65）。凭据走环境变量 ZETA_QA_USERNAME / ZETA_QA_PASSWORD，不落盘。
const { chromium } = require('/Users/mapan/.qa-harness-zeta018/node_modules/playwright')
const fs = require('fs')
const path = require('path')

const BASE = 'https://zeta.pama.workers.dev'
const PROXY = 'http://127.0.0.1:7890'
const OUT = path.join(__dirname, '..', 'results-recon.json')
const SHOTS = path.join(__dirname, '..', 'shots')

const results = { startedAt: new Date().toISOString(), steps: [] }
function step(name, data) {
  const s = { name, at: new Date().toISOString(), ...data }
  results.steps.push(s)
  console.log(`[${name}]`, JSON.stringify(data).slice(0, 500))
}

;(async () => {
  const browser = await chromium.launch({ headless: true })
  const context = await browser.newContext({
    proxy: { server: PROXY },
    viewport: { width: 1440, height: 900 },
  })
  const page = await context.newPage()
  const consoleErrors = []
  page.on('console', (m) => {
    if (m.type() === 'error') consoleErrors.push(m.text())
  })

  // ── 1. 无凭证探测 /spark-worker（部署面 + 拦截） ─────────────────────────────
  const resp401 = await context.request.get(`${BASE}/spark-worker/logPage/?appId=probe&executorId=0&logType=stdout`)
  step('unauth-probe', { status: resp401.status(), body: (await resp401.text()).slice(0, 120) })

  // ── 2. 表单登录 ────────────────────────────────────────────────────────────
  await page.goto(`${BASE}/login`, { waitUntil: 'networkidle' })
  await page.fill('#login-email', process.env.ZETA_QA_USERNAME)
  await page.fill('#login-password', process.env.ZETA_QA_PASSWORD)
  await page.screenshot({ path: path.join(SHOTS, 'qa065-run1-login-filled.png') })
  await Promise.all([page.waitForURL('**/query', { timeout: 20000 }), page.press('#login-password', 'Enter')])
  step('login', { url: page.url() })
  await page.screenshot({ path: path.join(SHOTS, 'qa065-run1-after-login.png') })

  // ── 3. 页面上下文拿 accessToken（应用口径：refresh cookie → Bearer） ─────────
  const bearer = await page.evaluate(async () => {
    const r = await fetch('/api/auth/refresh', { method: 'POST', credentials: 'include' })
    if (!r.ok) return null
    const j = await r.json()
    return j.accessToken || j.access_token || null
  })
  step('token', { ok: !!bearer })

  // ── 4. 数据库列表：has_worker_ui 登记状态 ────────────────────────────────────
  const dbs = await page.evaluate(async (tk) => {
    const r = await fetch('/api/databases', { headers: { Authorization: `Bearer ${tk}` } })
    if (!r.ok) return { status: r.status }
    const j = await r.json()
    return {
      status: r.status,
      rows: (j.databases || j || []).map((d) => ({
        id: d.id, name: d.name, kind: d.kind,
        has_spark_ui: d.has_spark_ui, has_history_server: d.has_history_server, has_worker_ui: d.has_worker_ui,
      })),
    }
  }, bearer)
  step('databases', dbs)

  const apollo = (dbs.rows || []).find((d) => d.kind === 'spark')
  if (!apollo) throw new Error('no spark database found')
  step('apollo', { id: apollo.id, name: apollo.name, has_worker_ui: apollo.has_worker_ui, has_history_server: apollo.has_history_server })

  // ── 5. Livy 作业现状（已完成 + appId 的候选） ────────────────────────────────
  const batches2 = await page.evaluate(async ({ tk, db }) => {
    const r = await fetch(`/api/databases/${db}/livy/batches`, { headers: { Authorization: `Bearer ${tk}` } })
    if (!r.ok) return { status: r.status }
    const j = await r.json()
    return { status: r.status, rows: j }
  }, { tk: bearer, db: apollo.id })
  step('batches', batches2)

  // ── 6. Spark Worker session API：204 + spark_worker_session Cookie ──────────
  const sess = await page.evaluate(async ({ tk, db }) => {
    const r = await fetch('/api/spark-worker/session', {
      method: 'POST', credentials: 'include',
      headers: { Authorization: `Bearer ${tk}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ db }),
    })
    return { status: r.status, body: (await r.text()).slice(0, 200) }
  }, { tk: bearer, db: apollo.id })
  const cookies = await context.cookies()
  const wCookie = cookies.find((c) => c.name === 'spark_worker_session')
  const hCookie = cookies.find((c) => c.name === 'spark_history_session')
  step('spark-worker-session', {
    status: sess.status,
    spark_worker_session: wCookie ? { path: wCookie.path, httpOnly: wCookie.httpOnly, sameSite: wCookie.sameSite, expires: wCookie.expires } : null,
    spark_history_session: hCookie ? { path: hCookie.path } : null,
  })

  // ── 7. Spark History session API：响应同时铸造两枚 Cookie（同铸机制直证） ────
  const histSessHeaders = []
  page.on('response', (r) => {
    if (r.url().includes('/api/spark-history/session')) histSessHeaders.push(r.headers()['set-cookie'] || null)
  })
  const histSess = await page.evaluate(async ({ tk, db }) => {
    const r = await fetch('/api/spark-history/session', {
      method: 'POST', credentials: 'include',
      headers: { Authorization: `Bearer ${tk}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ db }),
    })
    return { status: r.status }
  }, { tk: bearer, db: apollo.id })
  step('spark-history-session', { status: histSess.status, setCookieCaptured: histSessHeaders.map((s) => (s || '').replace(/=[^;]{20,}/g, '=<redacted>')) })
  const cookies2 = await context.cookies()
  step('cookies-after-both-sessions', {
    names: cookies2.map((c) => `${c.name} (Path=${c.path})`),
  })

  // ── 6b. Livy 旧批次拉驱动日志 → appId 回填（真实用户打开日志抽屉口径） ───────
  const backfill = []
  for (const row of ((batches2.rows || {}).results || []).filter((b) => !b.appId && ['success', 'running', 'unknown'].includes(b.state)).slice(0, 6)) {
    const lg = await page.evaluate(async ({ tk, db, bid }) => {
      const r = await fetch(`/api/databases/${db}/livy/batches/${bid}/log`, { headers: { Authorization: `Bearer ${tk}` } })
      if (!r.ok) return { status: r.status }
      const j = await r.json()
      return { status: r.status, lines: (j.log || j.lines || []).length, tail: (j.log || j.lines || []).slice(-3) }
    }, { tk: bearer, db: apollo.id, bid: row.batch_id })
    backfill.push({ batch_id: row.batch_id, ...lg })
  }
  const batches3 = await page.evaluate(async ({ tk, db }) => {
    const r = await fetch(`/api/databases/${db}/livy/batches`, { headers: { Authorization: `Bearer ${tk}` } })
    const j = await r.json()
    return { rows: j }
  }, { tk: bearer, db: apollo.id })
  step('backfill-and-latest', {
    pulls: backfill,
    latest: ((batches3.rows || {}).results || []).slice(0, 10).map((b) => ({ batch_id: b.batch_id, state: b.state, appId: b.appId, created_at: b.created_at })),
  })

  // ── 8. SHS 应用清单（已完成候选） ───────────────────────────────────────────
  const shsApps = await page.evaluate(async () => {
    const r = await fetch('/spark-history/api/v1/applications', { credentials: 'include' })
    if (!r.ok) return { status: r.status }
    const j = await r.json()
    return { status: r.status, apps: (j || []).map((a) => ({ id: a.id, name: a.name, attempts: (a.attempts || []).map((t) => ({ attemptId: t.attemptId, completed: t.completed, endTime: t.endTime })) })) }
  })
  step('shs-applications', shsApps)

  // ── 9. 直取 allexecutors JSON：executorLogs 值形态（改写根因的关键证据） ─────
  const doneApp = (shsApps.apps || []).find((a) => (a.attempts || []).some((t) => t.completed) && a.id.startsWith('app-'))
  if (doneApp) {
    const ex = await page.evaluate(async (appId) => {
      const r = await fetch(`/spark-history/api/v1/applications/${appId}/allexecutors`, { credentials: 'include' })
      if (!r.ok) return { status: r.status }
      const j = await r.json()
      return {
        status: r.status,
        count: (j || []).length,
        executorLogs: (j || []).map((e) => ({ id: e.id, isActive: e.isActive, executorLogs: e.executorLogs || null })),
      }
    }, doneApp.id)
    step('shs-allexecutors', { appId: doneApp.id, ...ex })
  }

  await page.screenshot({ path: path.join(SHOTS, 'qa065-run1-final.png') })
  results.consoleErrors = consoleErrors
  results.finishedAt = new Date().toISOString()
  fs.writeFileSync(OUT, JSON.stringify(results, null, 2))
  console.log('DONE →', OUT)
  await browser.close()
})().catch((e) => {
  results.fatal = String(e && e.stack || e)
  fs.writeFileSync(OUT, JSON.stringify(results, null, 2))
  console.error('FATAL', e)
  process.exit(1)
})
