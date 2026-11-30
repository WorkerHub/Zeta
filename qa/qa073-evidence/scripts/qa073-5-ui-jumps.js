// QA #73 · script 5 — 各 UI 跳转正常（Query 页目标菜单里的 Spark UI / 作业批次入口）
// ＋ executor 日志链接的真实载体核对（HS REST JSON 的 executorLogs 字段 → /spark-worker/logPage）
'use strict'

const { chromium } = require('playwright')
const { BASE, proxyConfig, uiLogin, apiCall, saveResult, shot, summarize, log } = require('./qa073-lib')

const APP_ID = process.env.QA073_APP_ID || 'app-20261130113608-0001'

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
    await uiLogin(page)
    const dbs = await apiCall(page, 'GET', '/api/databases')
    const rows = (dbs.json && (dbs.json.databases || dbs.json)) || []
    const apollo = rows.find((d) => d.kind === 'spark')
    await page.goto(`${BASE}/query`, { waitUntil: 'domcontentloaded' })

    // ── Target menu → Spark UI entry (opens /spark-ui/ in a new tab) ──
    const targetBtn = page.locator('button[class*="w-[140px]"]').first()
    await targetBtn.waitFor({ timeout: 20000 })
    await targetBtn.click()
    const menu = page.locator('div.absolute.w-80:visible').first()
    await menu.waitFor({ timeout: 10000 })
    const sparkUiEntry = menu.getByRole('button', { name: /Spark UI/i }).first()
    step('目标菜单含 Spark UI 入口', (await sparkUiEntry.count()) > 0, { count: await sparkUiEntry.count() })
    const [popup] = await Promise.all([
      context.waitForEvent('page', { timeout: 30000 }).catch(() => null),
      sparkUiEntry.click(),
    ])
    const uiTab = popup || page
    await uiTab.waitForLoadState('domcontentloaded').catch(() => {})
    await uiTab.waitForTimeout(3000)
    const uiText = (await uiTab.locator('body').innerText().catch(() => '')).slice(0, 300)
    step('点 Spark UI 打开 /spark-ui/ 且有内容', /\/spark-ui\//.test(uiTab.url()) && uiText.trim().length > 10, {
      url: uiTab.url(),
      text: uiText.slice(0, 160),
    })
    await shot(uiTab, 'qa073-run5-spark-ui.png')

    // ── Target menu → 作业批次 entry (navigates to the jobs list) ──
    await targetBtn.click()
    const menu2 = page.locator('div.absolute.w-80:visible').first()
    await menu2.waitFor({ timeout: 10000 })
    const livyEntry = menu2.getByRole('button', { name: /Spark 作业|Spark Jobs|批次|Batches/i }).first()
    step('目标菜单含作业批次入口', (await livyEntry.count()) > 0, { count: await livyEntry.count() })
    await livyEntry.click()
    await page.waitForURL(/\/spark-jobs$/, { timeout: 20000 }).catch(() => {})
    let jobsRows = 0
    let jobsText = ''
    for (let i = 0; i < 10 && jobsRows === 0; i++) {
      await page.waitForTimeout(1500)
      jobsRows = await page.locator('tbody tr').count()
      if (jobsRows === 0) jobsText = (await page.locator('body').innerText().catch(() => '')).slice(0, 400)
    }
    step('跳转到作业批次列表且表格渲染', page.url().endsWith('/spark-jobs') && jobsRows > 0, {
      url: page.url(),
      rows: jobsRows,
      bodyIfEmpty: jobsRows === 0 ? jobsText : undefined,
    })
    await shot(page, 'qa073-run5-jobs-list.png')

    // ── executor 日志链接的载体：HS REST JSON（allexecutors → executorLogs） ──
    // REST 请求走 spark_history_session Cookie（与产品一致：先铸会话再访问 HS）
    const hsess = await apiCall(page, 'POST', '/api/spark-history/session', { db: apollo.id })
    step('POST /api/spark-history/session', hsess.status === 204, { status: hsess.status })
    const hist = await page.evaluate(async (appId) => {
      const fetchJson = async (path) => {
        const res = await fetch(path, { credentials: 'include' })
        const text = await res.text()
        let json = null
        try {
          json = JSON.parse(text)
        } catch {}
        return { path, status: res.status, json, text: json ? undefined : text.slice(0, 300) }
      }
      const first = await fetchJson(`/spark-history/api/v1/applications/${appId}/allexecutors`)
      if (Array.isArray(first.json)) return first
      const second = await fetchJson(`/spark-history/api/v1/applications/${appId}/executors`)
      return Array.isArray(second.json) ? second : { first, second }
    }, APP_ID)
    const candidates = Array.isArray(hist.json) ? hist.json : null
    step('HS REST 提供executor 列表（含日志链接字段）', !!candidates, {
      path: hist.path,
      status: hist.status,
      nonArray: !candidates
        ? {
            first: hist.first && { status: hist.first.status, text: hist.first.text, keys: hist.first.json && Object.keys(hist.first.json) },
            second: hist.second && { status: hist.second.status, text: hist.second.text, keys: hist.second.json && Object.keys(hist.second.json) },
          }
        : undefined,
    })
    const logEntries = candidates
      ? candidates.flatMap((e) => Object.entries(e.executorLogs || {}).map(([k, v]) => ({ executorId: e.id, kind: k, value: v })))
      : []
    step('HS REST JSON 提供 executor 日志链接', logEntries.length > 0, {
      executors: candidates ? candidates.length : 0,
      entries: logEntries.slice(0, 4),
    })
    const workerLinks = logEntries.filter((e) => typeof e.value === 'string' && e.value.includes('/spark-worker/logPage'))
    step('日志链接已指向 /spark-worker/logPage（反代改写生效）', workerLinks.length > 0, {
      workerLinkCount: workerLinks.length,
      sample: workerLinks.slice(0, 2),
    })

    // ── 直接取 executor 日志页：正文可达 ──
    const logUrl = workerLinks[0]?.value
    if (logUrl) {
      const logPage = await page.evaluate(async (url) => {
        const res = await fetch(url, { credentials: 'include' })
        const text = await res.text()
        return { status: res.status, length: text.length, snippet: text.replace(/\s+/g, ' ').slice(0, 240) }
      }, logUrl)
      step('executor 日志页可达并返回内容', logPage.status === 200 && logPage.length > 50, logPage)
    }
  } catch (err) {
    step('fatal', false, String(err && err.stack ? err.stack : err))
    try {
      await shot(page, 'qa073-run5-fatal.png')
    } catch {}
  } finally {
    saveResult('results-ui-jumps.json', {
      script: 'qa073-5-ui-jumps.js',
      base: BASE,
      deployed: 'main@c40373b (Deploy #46401707719)',
      app_id: APP_ID,
      steps,
      summary: summarize(steps),
    })
    await browser.close()
  }
})()
