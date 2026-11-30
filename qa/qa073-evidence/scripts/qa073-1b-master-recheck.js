// QA #73 · script 1b — 已知缺陷 #77 特征化（非签收项）
// 目的：给出 Daniel #77 可直接用的对照事实——同一路径 /spark-master/ 在「已铸会话」与「未铸会话」
// 两种情形下的真实响应，以及上游冷却窗口过去后的响应。
// 本脚本不产生任何签收结论：Master 两项按指挥官指示记「已知缺陷 #77 阻塞」。
'use strict'

const { chromium } = require('playwright')
const { BASE, proxyConfig, uiLogin, apiCall, mountGet, saveResult, summarize, log } = require('./qa073-lib')

;(async () => {
  const steps = []
  const obs = (name, detail) => {
    steps.push({ name, ok: null, observation: true, detail })
    log(`OBS   ${name}  ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`)
  }

  const browser = await chromium.launch({ headless: true, ...proxyConfig() })
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
  const page = await context.newPage()

  try {
    await uiLogin(page)
    const dbs = await apiCall(page, 'GET', '/api/databases')
    const rows = (dbs.json && (dbs.json.databases || dbs.json)) || []
    const apollo = rows.find((d) => d.kind === 'spark')

    // (a) No master session cookie yet: the request must fail Zeta's own auth (the reported 401).
    const fresh = await browser.newContext({ viewport: { width: 1280, height: 800 } })
    const freshPage = await fresh.newPage()
    await freshPage.goto(`${BASE}/login`, { waitUntil: 'domcontentloaded' })
    const noCookie = await freshPage.evaluate(async () => {
      const res = await fetch('/spark-master/', { credentials: 'include' })
      const text = await res.text()
      return { status: res.status, body: text.slice(0, 200) }
    })
    obs('未登录且未铸会话 → GET /spark-master/', noCookie)
    await fresh.close()

    // (b) With a master session cookie, retry after the upstream cooldown window.
    const sess = await apiCall(page, 'POST', '/api/spark-master/session', { db: apollo.id })
    obs('已登录 POST /api/spark-master/session', { status: sess.status })

    const masterCookies = await context.cookies(`${BASE}/spark-master/`)
    obs('已铸 master 会话 Cookie', masterCookies.map((c) => `${c.name} path=${c.path}`))

    let last = null
    for (let i = 0; i < 4; i++) {
      const r = await mountGet(page, '/spark-master/')
      last = { status: r.status, title: r.title, body: (r.body || '').slice(0, 200) }
      obs(`GET /spark-master/ 第 ${i + 1} 次`, last)
      if (r.status !== 409) break
      // The upstream says "cooling down until <iso>": wait it out instead of hammering it.
      const until = (r.body || '').match(/cooling down until ([0-9T:.Z-]+)/)?.[1]
      const waitMs = until ? Math.max(0, new Date(until).getTime() - Date.now()) + 3000 : 20000
      log(`      上游冷却中，等待 ${Math.round(waitMs / 1000)}s 后重试`)
      await page.waitForTimeout(Math.min(waitMs, 90000))
    }
  } catch (err) {
    obs('fatal', String(err && err.stack ? err.stack : err))
  } finally {
    saveResult('results-master-defect-characterisation.json', {
      script: 'qa073-1b-master-recheck.js',
      base: BASE,
      deployed: 'main@c40373b (Deploy #46401707719)',
      note: '已知缺陷 #77 的特征化观测，不是本单签收项',
      steps,
      summary: summarize(steps.filter((s) => s.ok !== null)),
    })
    await browser.close()
  }
})()
