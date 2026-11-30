// QA #73 · script 1 — recon：未登录 401 面、登录与角色、Apollo 登记状态、/spark-master 已知缺陷取证
// （缺陷 #77：走 Zeta 反代开 Master 返回 {"error":"Unauthorized"}。此处只取证一次，供 #77 对照，
//   不作为本单任何签收项。）
'use strict'

const { chromium } = require('playwright')
const {
  BASE,
  proxyConfig,
  uiLogin,
  apiCall,
  mountGet,
  collectExternalRefs,
  countOccurrences,
  saveResult,
  shot,
  summarize,
  log,
} = require('./qa073-lib')

;(async () => {
  const steps = []
  const step = (name, ok, detail) => {
    steps.push({ name, ok, detail })
    log(`${ok ? 'PASS' : 'FAIL'}  ${name}  ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`)
  }

  const browser = await chromium.launch({ headless: true, ...proxyConfig() })
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
  const page = await context.newPage()

  try {
    // ── 1. Unauthenticated 401 face ──
    const unauthTargets = [
      ['GET /spark-ui/', '/spark-ui/'],
      ['GET /spark-history/', '/spark-history/'],
      ['GET /spark-worker/', '/spark-worker/'],
      ['GET /spark-master/', '/spark-master/'],
    ]
    for (const [name, path] of unauthTargets) {
      const r = await mountGet(page, path)
      step(`unauth ${name}`, r.status === 401, `status=${r.status} body=${(r.body || '').slice(0, 80)}`)
    }
    for (const [name, path] of [
      ['POST /api/spark-worker/session', '/api/spark-worker/session'],
      ['POST /api/spark-history/session', '/api/spark-history/session'],
      ['POST /api/spark-master/session', '/api/spark-master/session'],
    ]) {
      const r = await apiCall(page, 'POST', path, { db: 'x' })
      step(`unauth ${name}`, r.status === 401, `status=${r.status}`)
    }

    // ── 2. Login through the real form ──
    await uiLogin(page)
    step('login', true, 'reached app after /login form submit')

    // ── 3. Who am I (role decides whether the admin form edit is verifiable) ──
    const me = await apiCall(page, 'GET', '/api/profile/me')
    step('GET /api/profile/me', me.status === 200, me.json ? { email: me.json.email, role: me.json.role } : me.status)

    // ── 4. Registration state of the Spark source(s) ──
    const dbs = await apiCall(page, 'GET', '/api/databases')
    step('GET /api/databases', dbs.status === 200, `status=${dbs.status}`)
    const rows = (dbs.json && (dbs.json.databases || dbs.json)) || []
    const sparks = rows.filter((d) => d.kind === 'spark')
    step('spark sources present', sparks.length > 0, sparks.map((d) => d.name).join(', '))
    const apollo = sparks.find((d) => /apollo/i.test(d.name)) || sparks[0]
    if (apollo) {
      step(
        'apollo flags',
        true,
        {
          id: apollo.id,
          name: apollo.name,
          kind: apollo.kind,
          is_active: apollo.is_active,
          has_spark_ui: apollo.has_spark_ui,
          has_livy: apollo.has_livy,
          has_history_server: apollo.has_history_server,
          has_worker_ui: apollo.has_worker_ui,
          has_master_ui: apollo.has_master_ui,
        }
      )
      saveResult('apollo.json', { apollo_id: apollo.id, flags: apollo })
    }

    // ── 5. /spark-master known defect #77 — evidence capture only, NOT a sign-off item ──
    // Session bootstrap first (authed): record its status.
    if (apollo) {
      const sess = await apiCall(page, 'POST', '/api/spark-master/session', { db: apollo.id })
      step('OBS(已知缺陷#77) POST /api/spark-master/session', sess.status === 204, `status=${sess.status}`)
      const masterRoot = await mountGet(page, '/spark-master/')
      step(
        'OBS(已知缺陷#77) GET /spark-master/',
        masterRoot.status === 200,
        `status=${masterRoot.status} body=${(masterRoot.body || '').slice(0, 120)}`
      )
      // Worker mount session: mint the worker (and, per code, the master) cookies; observe what lands.
      const wsess = await apiCall(page, 'POST', '/api/spark-worker/session', { db: apollo.id })
      step('POST /api/spark-worker/session', wsess.status === 204, `status=${wsess.status}`)
      // The session cookies are mount-scoped (Path=/spark-worker, Path=/spark-master), so each
      // mount's cookie must be read against that mount's path.
      const workerCookies = await context.cookies(`${BASE}/spark-worker/`)
      const masterCookies = await context.cookies(`${BASE}/spark-master/`)
      step(
        '会话 Cookie 已铸造（spark_worker_session / spark_master_session）',
        workerCookies.some((c) => c.name === 'spark_worker_session') &&
          masterCookies.some((c) => c.name === 'spark_master_session'),
        {
          workerPath: workerCookies.map((c) => c.name),
          masterPath: masterCookies.map((c) => c.name),
        }
      )
      await shot(page, 'qa073-run1-recon-final.png')
    }
  } catch (err) {
    step('fatal', false, String(err && err.stack ? err.stack : err))
    try {
      await shot(page, 'qa073-run1-recon-fatal.png')
    } catch {}
  } finally {
    saveResult('results-recon.json', {
      script: 'qa073-1-recon.js',
      base: BASE,
      deployed: 'main@c40373b (Deploy #46401707719)',
      steps,
      summary: summarize(steps),
    })
    await browser.close()
  }
})()
