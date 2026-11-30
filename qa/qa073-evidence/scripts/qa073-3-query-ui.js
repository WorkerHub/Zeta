// QA #73 · script 3 — 验收项 4a：查询页提交（真实点击：选目标 → 连接 → 输入 SQL → 运行）
'use strict'

const { chromium } = require('playwright')
const { BASE, proxyConfig, uiLogin, apiCall, waitForSparkMachine, saveResult, shot, summarize, log } = require('./qa073-lib')

;(async () => {
  const steps = []
  const step = (name, ok, detail) => {
    steps.push({ name, ok, detail })
    log(`${ok ? 'PASS' : 'FAIL'}  ${name}  ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`)
  }

  const browser = await chromium.launch({ headless: true, ...proxyConfig() })
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
  const page = await context.newPage()
  const consoleErrors = []
  const failedRequests = []
  page.on('console', (m) => {
    if (m.type() === 'error') consoleErrors.push(m.text().slice(0, 300))
  })
  page.on('requestfailed', (r) => failedRequests.push(`${r.method()} ${r.url()} :: ${r.failure()?.errorText}`))

  try {
    await uiLogin(page)
    await page.goto(`${BASE}/query`, { waitUntil: 'domcontentloaded' })

    const dbs = await apiCall(page, 'GET', '/api/databases')
    const rows = (dbs.json && (dbs.json.databases || dbs.json)) || []
    const apollo = rows.find((d) => d.kind === 'spark')
    step('存在 Spark 数据源', !!apollo, apollo ? { id: apollo.id, name: apollo.name } : null)
    if (!apollo) throw new Error('没有 Spark 数据源')

    // ── Pre-flight: the upstream Spark machine may be in a cooldown window ──
    const machine = await waitForSparkMachine(page, apollo.id)
    step('Spark 机器可应答（探针通过）', machine.ok, {
      attempts: machine.attempts,
      waitedMs: machine.waitedMs,
      timedOut: !!machine.timedOut,
      last: machine.last,
    })
    if (!machine.ok) throw new Error('Spark 机器持续冷却，查询项无法验证')

    // ── Pick the Spark target from the target switcher ──
    const targetBtn = page.locator('button[class*="w-[140px]"]').first()
    await targetBtn.waitFor({ timeout: 20000 })
    await targetBtn.click()
    const menu = page.locator('div.absolute.w-80').first()
    await menu.waitFor({ timeout: 10000 })
    const targetItem = menu.locator('button', { hasText: apollo.name }).first()
    await targetItem.click()
    await page.waitForTimeout(500)
    const label = await targetBtn.innerText()
    step('目标切换到 Spark 数据源', label.includes(apollo.name), { label: label.replace(/\n/g, ' | ') })

    // ── Connect ──
    const connectBtn = page.getByRole('button', { name: /连接|Connect/i }).first()
    await connectBtn.waitFor({ timeout: 15000 })
    await connectBtn.click()
    // The connected state is a button whose accessible name is the disconnect label (the
    // aria-label wins over the visible text), so the run button's enabled state is the real proof.
    const connected = page.getByRole('button', { name: /断开|Disconnect/i }).first()
    let connectedOk = true
    try {
      await connected.waitFor({ timeout: 45000 })
    } catch {
      connectedOk = false
    }
    const bannerText = await page.locator('body').innerText()
    const connectFailed = /connect_failed|Could not connect|连接失败/.test(bannerText)
    const runEnabled = await page
      .getByRole('button', { name: /^(运行|运行选中|Run|Run Selection|Run All)$/i })
      .first()
      .isEnabled()
      .catch(() => false)
    step('连接成功（探针通过）', connectedOk && !connectFailed && runEnabled, {
      connectedOk,
      connectFailed,
      runEnabled,
      banner: bannerText.match(/.{0,60}(连接失败|Could not connect).{0,60}/)?.[0] ?? null,
    })
    await shot(page, 'qa073-run3-connected.png')

    // ── Type SQL and run ──
    const editor = page.locator('.cm-content').first()
    await editor.waitFor({ timeout: 15000 })
    await editor.click()
    // The editor ships with a sample statement: clear it before typing the QA statement.
    await page.keyboard.press('Meta+A')
    await page.keyboard.press('Backspace')
    await page.keyboard.type('SELECT 1 AS qa073_one')
    await page.waitForTimeout(300)
    const editorText = await editor.innerText()
    step('编辑器输入 SQL（已清空默认语句）', editorText.trim() === 'SELECT 1 AS qa073_one', { editorText })

    const runBtn = page.getByRole('button', { name: /^(运行|运行选中|Run|Run Selection|Run All)$/i }).first()
    await runBtn.waitFor({ timeout: 15000 })
    const runDisabled = await runBtn.isDisabled()
    step('运行按钮可用（已连接）', runDisabled === false, { runDisabled })
    await shot(page, 'qa073-run3-before-run.png')

    await runBtn.click()
    // The result grid renders as a table; wait for it to appear.
    let resultOk = false
    let gridText = ''
    try {
      const grid = page.locator('table').last()
      await grid.waitFor({ timeout: 60000 })
      await page.waitForTimeout(1500)
      gridText = await grid.innerText()
      resultOk = /qa073_one/.test(gridText)
    } catch (err) {
      gridText = String(err && err.message).slice(0, 200)
    }
    step('查询返回结果（含 qa073_one 列）', resultOk, { gridText: gridText.slice(0, 400) })
    await shot(page, 'qa073-run3-result.png')

    // The run must also be recorded as a history row (the UI's own contract).
    const hist = await apiCall(page, 'GET', '/api/query/history')
    const histRows = (hist.json && (hist.json.results || hist.json)) || []
    const mine = histRows.filter((h) => JSON.stringify(h).includes('qa073_one'))
    step('查询历史已落库', mine.length > 0, { total: histRows.length, matched: mine.length })
  } catch (err) {
    step('fatal', false, String(err && err.stack ? err.stack : err))
    try {
      await shot(page, 'qa073-run3-fatal.png')
    } catch {}
  } finally {
    saveResult('results-query-ui.json', {
      script: 'qa073-3-query-ui.js',
      base: BASE,
      deployed: 'main@c40373b (Deploy #46401707719)',
      consoleErrors,
      failedRequests: failedRequests.slice(0, 20),
      steps,
      summary: summarize(steps),
    })
    await browser.close()
  }
})()
