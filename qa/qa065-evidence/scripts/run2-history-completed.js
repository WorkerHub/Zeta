// QA065 run2 v3 — 验收①（续）：复用批次 50（appId 已回填 app-20261130062517-0001）
// spark-jobs 页 → 定位我的行（最新 success + 抽屉头部 #<batch_id> 校验）→「Spark UI」按钮
// → HS 应用页(已完成) → Executors → Logs 列 stdout/stderr DOM 取证 → 点击 stdout
const { chromium } = require('/Users/mapan/.qa-harness-zeta018/node_modules/playwright')
const fs = require('fs')
const path = require('path')

const BASE = 'https://zeta.pama.workers.dev'
const PROXY = 'http://127.0.0.1:7890'
const APOLLO = 'ddda2673-29d0-4292-af9f-ea51c0e653c1'
const MY_BATCH = Number(process.env.QA065_BATCH_ID || 50)
const OUT = path.join(__dirname, '..', 'results-run2.json')
const SHOTS = path.join(__dirname, '..', 'shots')

const results = { startedAt: new Date().toISOString(), myBatch: MY_BATCH, steps: [] }
function step(name, data) {
  results.steps.push({ name, at: new Date().toISOString(), ...data })
  console.log(`[${name}]`, JSON.stringify(data).slice(0, 700))
}

;(async () => {
  const browser = await chromium.launch({ headless: true })
  const context = await browser.newContext({ proxy: { server: PROXY }, viewport: { width: 1440, height: 900 } })
  const page = await context.newPage()
  const failedRequests = []
  page.on('requestfailed', (r) => failedRequests.push({ url: r.url().slice(0, 140), error: r.failure()?.errorText }))
  const jsonBodies = []
  page.on('response', async (r) => {
    if (r.url().includes('/allexecutors')) {
      let body = null
      try { body = await r.text() } catch {}
      jsonBodies.push({ url: r.url().slice(0, 180), status: r.status(), body: body ? body.slice(0, 5000) : null })
    }
  })
  const sessionResponses = []
  page.on('response', (r) => {
    if (r.url().includes('/spark-history/session')) sessionResponses.push({ status: r.status(), url: r.url().slice(0, 140) })
  })

  // 登录
  await page.goto(`${BASE}/login`, { waitUntil: 'networkidle' })
  await page.fill('#login-email', process.env.ZETA_QA_USERNAME)
  await page.fill('#login-password', process.env.ZETA_QA_PASSWORD)
  await Promise.all([page.waitForURL('**/query', { timeout: 20000 }), page.press('#login-password', 'Enter')])
  step('login', { ok: true })

  // spark-jobs 页：定位我的行
  await page.goto(`${BASE}/datasources/${APOLLO}/spark-jobs`, { waitUntil: 'networkidle' })
  await page.waitForTimeout(1500)
  const successRows = page.locator('tbody tr:has(.badge-success)')
  const rowCount = await successRows.count()
  step('success-rows', { count: rowCount })
  let myRow = null
  for (let i = 0; i < Math.min(rowCount, 6); i++) {
    const row = successRows.nth(i)
    await row.locator('button:has-text("Driver Log")').click()
    await page.waitForTimeout(900)
    const drawerText = (await row.locator('xpath=following-sibling::tr[1]').textContent().catch(() => '')) || ''
    const matched = drawerText.includes(`#${MY_BATCH}`)
    step('row-probe', { index: i, matched, drawerHead: drawerText.replace(/\s+/g, ' ').slice(0, 80) })
    if (matched) { myRow = row; break }
    await row.locator('button:has-text("Driver Log")').click() // 收起，恢复原状
    await page.waitForTimeout(400)
  }
  if (!myRow) throw new Error(`row for batch ${MY_BATCH} not found among success rows`)

  // 行内 appId 徽标 / Spark UI 按钮
  const uiButton = myRow.locator('button:has-text("Spark UI")')
  const buttonVisible = await uiButton.isVisible().catch(() => false)
  step('spark-ui-button', { visible: buttonVisible })
  await page.screenshot({ path: path.join(SHOTS, 'qa065-run2-jobs-row-button.png'), fullPage: true })
  if (!buttonVisible) throw new Error('Spark UI button not visible on my row')

  // 点击 → 新标签 HS 应用页
  const [popup] = await Promise.all([
    context.waitForEvent('page', { timeout: 20000 }),
    uiButton.click(),
  ])
  await popup.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {})
  await popup.waitForTimeout(2500)
  step('popup-opened', { url: popup.url(), title: await popup.title(), hsSessionCalls: sessionResponses })
  await popup.screenshot({ path: path.join(SHOTS, 'qa065-run2-hs-jobs-completed.png'), fullPage: true })

  // HS 应用页 → Executors 导航
  const execNav = popup.locator('a:has-text("Executors")').first()
  const navVisible = await execNav.isVisible().catch(() => false)
  step('executors-nav', { visible: navVisible })
  if (navVisible) {
    await Promise.all([popup.waitForNavigation({ waitUntil: 'networkidle', timeout: 30000 }).catch(() => {}), execNav.click()])
    await popup.waitForTimeout(3500)
  }
  step('executors-page', { url: popup.url(), title: await popup.title() })
  await popup.screenshot({ path: path.join(SHOTS, 'qa065-run2-hs-executors.png'), fullPage: true })

  // Logs 列 stdout/stderr 链接形态（DOM 实测）+ 服务端 HTML 载体检查
  const logLinks = await popup.evaluate(() =>
    Array.from(document.querySelectorAll('a[href*="logPage"]')).map((a) => ({ href: a.getAttribute('href'), text: a.textContent.trim() }))
  )
  const htmlCarrier = await popup.evaluate(() => {
    const html = document.documentElement.outerHTML
    return {
      len: html.length,
      has_spark8082: html.includes('spark:8082'),
      spark8082_count: (html.match(/spark:8082/g) || []).length,
      has_spark_worker: html.includes('/spark-worker'),
      has_logPage: html.includes('logPage'),
    }
  })
  step('executors-log-links', { count: logLinks.length, links: logLinks, htmlCarrier })

  // 点击 stdout → 结果取证
  const stdoutLink = popup.locator('a[href*="logPage"]:has-text("stdout")').first()
  const clickResult = { present: await stdoutLink.isVisible().catch(() => false) }
  if (clickResult.present) {
    clickResult.href = await stdoutLink.getAttribute('href')
    try {
      await Promise.all([
        popup.waitForNavigation({ timeout: 12000 }).catch((e) => { clickResult.navWait = String(e).slice(0, 120) }),
        stdoutLink.click({ timeout: 5000, noWaitAfter: true }),
      ])
      await popup.waitForTimeout(2500)
    } catch (e) {
      clickResult.clickError = String(e).slice(0, 200)
    }
    clickResult.landedUrl = popup.url()
    clickResult.landedTitle = await popup.title().catch(() => null)
    clickResult.bodyText = (await popup.textContent('body').catch(() => '') || '').replace(/\s+/g, ' ').slice(0, 400)
  }
  step('stdout-click', clickResult)
  await popup.screenshot({ path: path.join(SHOTS, 'qa065-run2-stdout-click-result.png'), fullPage: true })

  // 浏览器收到的 allexecutors JSON
  step('captured-json', jsonBodies.map((b) => ({
    url: b.url, status: b.status,
    has_spark8082: (b.body || '').includes('spark:8082'),
    has_worker_mount: (b.body || '').includes('/spark-worker'),
    executorLogs_sample: ((b.body || '').match(/"executorLogs":\{[^}]*\}/) || [])[0] || null,
  })))
  step('failed-requests', failedRequests)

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
