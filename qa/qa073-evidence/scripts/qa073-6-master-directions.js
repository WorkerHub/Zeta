// QA #73 · script 6 — Master 两方向实机复验（新构建 main@34342e9，含 #77 修复）
// ① Worker UI 点「Back to Master」→ /spark-master/ 总览；② Master 页点 Worker 链接 → /spark-worker/
'use strict'

const fs = require('fs')
const path = require('path')
const { chromium } = require('playwright')
const { BASE, proxyConfig, uiLogin, apiCall, mountGet, saveResult, shot, summarize, log } = require('./qa073-lib')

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
    step('目标 Spark 数据源', !!apollo, apollo ? { id: apollo.id, name: apollo.name } : null)

    // ── ① Worker UI → Back to Master (real click) ──
    const wsess = await apiCall(page, 'POST', '/api/spark-worker/session', { db: apollo.id })
    step('POST /api/spark-worker/session', wsess.status === 204, { status: wsess.status })
    const masterCookie = (await context.cookies(`${BASE}/spark-master/`)).map((c) => c.name)
    step('worker 会话同时铸出 master 会话 Cookie', masterCookie.includes('spark_master_session'), { masterCookie })

    await page.goto(`${BASE}/spark-worker/`, { waitUntil: 'domcontentloaded' })
    await page.waitForTimeout(1500)
    const workerTitle = await page.title()
    step('Worker UI 页可达', /Spark Worker/i.test(workerTitle), { workerTitle, url: page.url() })
    await shot(page, 'qa073-run6-worker-ui.png')

    const backLink = page.getByRole('link', { name: /Back to Master/i }).first()
    const backCount = await backLink.count()
    step('Worker UI 上存在「Back to Master」链接', backCount > 0, { backCount })
    if (backCount > 0) {
      const href = await backLink.getAttribute('href')
      await Promise.all([page.waitForLoadState('domcontentloaded'), backLink.click()])
      await page.waitForTimeout(2500)
      const masterTitle = await page.title()
      const masterText = (await page.locator('body').innerText().catch(() => '')).slice(0, 300)
      step(
        '点「Back to Master」打开 Master 总览',
        /\/spark-master\//.test(page.url()) && !/Unauthorized/i.test(masterText),
        { href, url: page.url(), title: masterTitle, text: masterText.replace(/\n/g, ' | ').slice(0, 200) }
      )
      await shot(page, 'qa073-run6-master-overview.png')

      // ── ② Master 页 → Worker 链接 (real click) ──
      const workerLinks = page.locator('a[href*="/spark-worker"]')
      const workerLinkCount = await workerLinks.count()
      step('Master 页存在指向 Worker 的链接', workerLinkCount > 0, {
        workerLinkCount,
        samples: await workerLinks.evaluateAll((els) => els.slice(0, 3).map((e) => e.getAttribute('href'))),
      })
      if (workerLinkCount > 0) {
        const wHref = await workerLinks.first().getAttribute('href')
        await Promise.all([page.waitForLoadState('domcontentloaded'), workerLinks.first().click()])
        await page.waitForTimeout(2500)
        const wTitle = await page.title()
        const wText = (await page.locator('body').innerText().catch(() => '')).slice(0, 300)
        step(
          '从 Master 点 Worker 链接打开 Worker UI',
          /\/spark-worker\//.test(page.url()) && /Spark Worker/i.test(wTitle),
          { wHref, url: page.url(), title: wTitle, text: wText.replace(/\n/g, ' | ').slice(0, 200) }
        )
        await shot(page, 'qa073-run6-worker-from-master.png')
      }
    }
  } catch (err) {
    step('fatal', false, String(err && err.stack ? err.stack : err))
    try {
      await shot(page, 'qa073-run6-fatal.png')
    } catch {}
  } finally {
    saveResult('results-master-directions.json', {
      script: 'qa073-6-master-directions.js',
      base: BASE,
      deployed: 'main@34342e9 (Deploy #46410040346, #77 修复已上线)',
      steps,
      summary: summarize(steps),
    })
    await browser.close()
  }
})()
