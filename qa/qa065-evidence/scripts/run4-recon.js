// QA065 run4 — 复验侦察（#67 修复部署后）：部署面 + 登记状态 + session 双 Cookie + allexecutors 改写直证
// 上一轮（run1-3，分支 tds/conv-01a22b0f）结论：JSON 分支未改写 spark:8082 → 两验收 FAIL；
// #67 修复（PR #271，3066aec）已合并，Deploy run #343 @ main edc7984 success。
// 本脚本断言本轮预期：has_worker_ui=true、worker session 204、allexecutors 返回 /spark-worker 改写链接。
// 凭据走环境变量 ZETA_QA_USERNAME / ZETA_QA_PASSWORD，不落盘。
const { chromium } = require('/Users/mapan/.qa-harness-zeta018/node_modules/playwright')
const fs = require('fs')
const path = require('path')

const BASE = 'https://zeta.pama.workers.dev'
const PROXY = process.env.https_proxy || 'http://127.0.0.1:7890'
const OUT = path.join(__dirname, '..', 'results-run4-recon.json')
const SHOTS = path.join(__dirname, '..', 'shots')

const results = { startedAt: new Date().toISOString(), deployedHead: 'edc7984c975b0ebb4c53142b0c66ea3df7e4a927', steps: [] }
function step(name, data) {
  const s = { name, at: new Date().toISOString(), ...data }
  results.steps.push(s)
  console.log(`[${name}]`, JSON.stringify(data).slice(0, 600))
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
    if (m.type() === 'error') consoleErrors.push(m.text().slice(0, 300))
  })

  // ── 1. 无凭证探测（部署面 + 拦截，#67 之后的回归面） ──────────────────────────
  const probe = async (method, url, body) => {
    const r = await context.request[method](url, body ? { data: body } : undefined)
    return { status: r.status(), body: (await r.text()).slice(0, 140) }
  }
  step('unauth-worker-logpage', await probe('get', `${BASE}/spark-worker/logPage/?appId=probe&executorId=0&logType=stdout`))
  step('unauth-worker-root', await probe('get', `${BASE}/spark-worker/`))
  step('unauth-worker-session-post', await probe('post', `${BASE}/api/spark-worker/session`, { db: 'probe' }))
  step('unauth-history-session-post', await probe('post', `${BASE}/api/spark-history/session`, { db: 'probe' }))

  // ── 2. 表单登录 ────────────────────────────────────────────────────────────
  await page.goto(`${BASE}/login`, { waitUntil: 'networkidle' })
  await page.fill('#login-email', process.env.ZETA_QA_USERNAME)
  await page.fill('#login-password', process.env.ZETA_QA_PASSWORD)
  await Promise.all([page.waitForURL('**/query', { timeout: 20000 }), page.press('#login-password', 'Enter')])
  step('login', { url: page.url() })
  await page.screenshot({ path: path.join(SHOTS, 'qa065-run4-after-login.png') })

  // ── 3. 页面上下文拿 accessToken ─────────────────────────────────────────────
  const bearer = await page.evaluate(async () => {
    const r = await fetch('/api/auth/refresh', { method: 'POST', credentials: 'include' })
    if (!r.ok) return null
    const j = await r.json()
    return j.accessToken || j.access_token || null
  })
  step('token', { ok: !!bearer })

  // ── 4. 数据库列表：has_worker_ui 登记状态（上一轮为 false 的前置项） ─────────
  const dbs = await page.evaluate(async (tk) => {
    const r = await fetch('/api/databases', { headers: { Authorization: `Bearer ${tk}` } })
    const j = await r.json()
    return (j.databases || j || []).map((d) => ({
      id: d.id, name: d.name, kind: d.kind,
      has_spark_ui: d.has_spark_ui, has_history_server: d.has_history_server, has_worker_ui: d.has_worker_ui,
    }))
  }, bearer)
  step('databases', dbs)
  const apollo = dbs.find((d) => d.kind === 'spark')
  if (!apollo) throw new Error('no spark database found')
  step('apollo-registration', {
    id: apollo.id,
    has_worker_ui: apollo.has_worker_ui,
    worker_ui_filled: apollo.has_worker_ui === true,
  })
  if (!apollo.has_worker_ui) throw new Error('PRECONDITION UNMET: Apollo has_worker_ui is false — publish link not registered')

  // ── 5. Worker UI session API：204 + spark_worker_session Cookie ─────────────
  const wSess = await page.evaluate(async ({ tk, db }) => {
    const r = await fetch('/api/spark-worker/session', {
      method: 'POST', credentials: 'include',
      headers: { Authorization: `Bearer ${tk}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ db }),
    })
    return { status: r.status, body: (await r.text()).slice(0, 200) }
  }, { tk: bearer, db: apollo.id })
  let cookies = await context.cookies()
  const wCookie = cookies.find((c) => c.name === 'spark_worker_session')
  step('spark-worker-session', {
    status: wSess.status,
    cookie: wCookie ? { path: wCookie.path, httpOnly: wCookie.httpOnly, sameSite: wCookie.sameSite } : null,
  })

  // ── 6. Worker UI 挂载根直取（最后一跳：上游可达 + Bearer 转发 + 改写回源） ────
  const rootResp = await context.request.get(`${BASE}/spark-worker/`)
  const rootBody = await rootResp.text()
  step('worker-mount-root', {
    status: rootResp.status(),
    contentType: (rootResp.headers()['content-type'] || '').slice(0, 60),
    title: (rootBody.match(/<title>([^<]*)<\/title>/i) || [])[1] || null,
    len: rootBody.length,
    has_spark8082: rootBody.includes('spark:8082'),
    head: rootBody.replace(/\s+/g, ' ').slice(0, 200),
  })

  // ── 7. History session：同铸两枚 Cookie（直证 append 机制仍在） ──────────────
  const hSess = await page.evaluate(async ({ tk, db }) => {
    const r = await fetch('/api/spark-history/session', {
      method: 'POST', credentials: 'include',
      headers: { Authorization: `Bearer ${tk}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ db }),
    })
    return { status: r.status }
  }, { tk: bearer, db: apollo.id })
  cookies = await context.cookies()
  step('spark-history-session', {
    status: hSess.status,
    cookieNames: cookies.filter((c) => c.name.includes('spark')).map((c) => `${c.name} (Path=${c.path})`),
  })

  // ── 8. SHS 应用清单（已完成候选） ───────────────────────────────────────────
  const shsApps = await page.evaluate(async () => {
    const r = await fetch('/spark-history/api/v1/applications', { credentials: 'include' })
    if (!r.ok) return { status: r.status }
    const j = await r.json()
    return { status: r.status, apps: (j || []).map((a) => ({ id: a.id, name: a.name, completed: (a.attempts || []).some((t) => t.completed) })) }
  })
  step('shs-applications', { status: shsApps.status, count: (shsApps.apps || []).length, latest: (shsApps.apps || []).slice(-5) })

  // ── 9. 直取 allexecutors JSON：executorLogs 改写形态（#67 修复的实机直证） ───
  const doneApp = (shsApps.apps || []).find((a) => a.completed && a.id.startsWith('app-'))
  if (doneApp) {
    const ex = await page.evaluate(async (appId) => {
      const r = await fetch(`/spark-history/api/v1/applications/${appId}/allexecutors`, { credentials: 'include' })
      const raw = await r.text()
      return {
        status: r.status,
        raw_has_spark8082: raw.includes('spark:8082'),
        raw_has_worker_mount: raw.includes('/spark-worker/logPage'),
        executorLogs: (() => { try { return JSON.parse(raw).map((e) => ({ id: e.id, executorLogs: e.executorLogs || null })) } catch { return null } })(),
      }
    }, doneApp.id)
    step('shs-allexecutors', { appId: doneApp.id, ...ex })
    const ok = ex.status === 200 && ex.raw_has_worker_mount && !ex.raw_has_spark8082
    step('json-rewrite-verdict', { ok, note: ok ? 'allexecutors 经反代返回的 executorLogs 已改写为 /spark-worker 且无 spark:8082 残留' : 'UNEXPECTED' })

    // ── 10. 最后一跳 API 级直证：经 /spark-worker 反代取 stderr 日志正文 ─────────
    const logPage = await page.evaluate(async (appId) => {
      const r = await fetch(`/spark-worker/logPage/?appId=${appId}&executorId=0&logType=stderr`, { credentials: 'include' })
      const raw = await r.text()
      return {
        status: r.status,
        contentType: (r.headers.get('content-type') || '').slice(0, 60),
        len: raw.length,
        mentionsApp: raw.includes(appId),
        has_spark8082: raw.includes('spark:8082'),
        textHead: raw.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 300),
      }
    }, doneApp.id)
    step('worker-logpage-direct', { appId: doneApp.id, ...logPage })
  } else {
    step('shs-allexecutors', { skipped: 'no completed app in SHS yet' })
  }

  await page.screenshot({ path: path.join(SHOTS, 'qa065-run4-recon-final.png') })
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
