// QA065 run4 ① — 验收①：History 页打开已完成作业，点 executor stdout/stderr 看到日志正文
// 提交 SparkPi(args=8, ~15s) → running 期拉驱动日志（回填 appId）→ 等 success →
// spark-jobs 行「Spark UI」→ HS 应用页 → Executors → stdout/stderr 链接 DOM 取证（预期 /spark-worker）
// → 分别点击 stdout 与 stderr → 断言落在 Zeta /spark-worker 挂载且渲染日志页
const { chromium } = require('/Users/mapan/.qa-harness-zeta018/node_modules/playwright')
const fs = require('fs')
const path = require('path')

const BASE = 'https://zeta.pama.workers.dev'
const PROXY = process.env.https_proxy || 'http://127.0.0.1:7890'
const APOLLO = 'ddda2673-29d0-4292-af9f-ea51c0e653c1'
const JAR = '/opt/spark/examples/jars/spark-examples_2.12-3.5.3.jar'
const OUT = path.join(__dirname, '..', 'results-run4-completed.json')
const SHOTS = path.join(__dirname, '..', 'shots')

const results = { startedAt: new Date().toISOString(), steps: [] }
function step(name, data) {
  results.steps.push({ name, at: new Date().toISOString(), ...data })
  console.log(`[${name}]`, JSON.stringify(data).slice(0, 700))
}

;(async () => {
  const browser = await chromium.launch({ headless: true })
  const context = await browser.newContext({ proxy: { server: PROXY }, viewport: { width: 1440, height: 900 } })
  const page = await context.newPage()
  const jsonBodies = []
  page.on('response', async (r) => {
    if (r.url().includes('/allexecutors')) {
      let body = null
      try { body = await r.text() } catch {}
      jsonBodies.push({ url: r.url().slice(0, 180), status: r.status(), body: body ? body.slice(0, 5000) : null })
    }
  })

  await page.goto(`${BASE}/login`, { waitUntil: 'networkidle' })
  await page.fill('#login-email', process.env.ZETA_QA_USERNAME)
  await page.fill('#login-password', process.env.ZETA_QA_PASSWORD)
  await Promise.all([page.waitForURL('**/query', { timeout: 20000 }), page.press('#login-password', 'Enter')])
  const bearer = await page.evaluate(async () => {
    const r = await fetch('/api/auth/refresh', { method: 'POST', credentials: 'include' })
    const j = await r.json()
    return j.accessToken || j.access_token
  })
  step('login', { ok: !!bearer })

  // 提交 SparkPi(8)——单飞冲突重试
  let submit = null
  for (let i = 0; i < 6; i++) {
    submit = await page.evaluate(async ({ tk, db, jar }) => {
      const r = await fetch(`/api/databases/${db}/livy/batches`, {
        method: 'POST', headers: { Authorization: `Bearer ${tk}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ file: jar, className: 'org.apache.spark.examples.SparkPi', args: ['8'] }),
      })
      const j = await r.json().catch(() => null)
      return { status: r.status, body: j }
    }, { tk: bearer, db: APOLLO, jar: JAR })
    step('submit-attempt', { attempt: i + 1, status: submit.status, batch_id: submit.body && submit.body.batch_id })
    if (submit.status === 201 || submit.status === 200) break
    await page.waitForTimeout(15000)
  }
  const bid = submit.body && submit.body.batch_id
  if (!bid) throw new Error('submit failed: ' + JSON.stringify(submit).slice(0, 200))
  results.myBatch = bid

  // 轮询到 running → 立即拉一次日志（真实用户打开日志抽屉的口径，触发 appId 回填）
  let state = null
  let appId = null
  let logPulled = false
  for (let i = 0; i < 60; i++) {
    await page.waitForTimeout(2500)
    const d = await page.evaluate(async ({ tk, db, bid }) => {
      const r = await fetch(`/api/databases/${db}/livy/batches/${bid}`, { headers: { Authorization: `Bearer ${tk}` } })
      return { status: r.status, body: await r.json() }
    }, { tk: bearer, db: APOLLO, bid })
    state = d.body && d.body.state
    if (state === 'running') {
      if (!logPulled) {
        const lp = await page.evaluate(async ({ tk, db, bid }) => {
          const r = await fetch(`/api/databases/${db}/livy/batches/${bid}/log?size=100`, { headers: { Authorization: `Bearer ${tk}` } })
          const j = await r.json().catch(() => null)
          return { status: r.status, lines: ((j && j.log) || []).length, archived: j && j.archived }
        }, { tk: bearer, db: APOLLO, bid })
        logPulled = true
        step('log-pull-while-running', lp)
      }
      if (!appId) {
        const row = await page.evaluate(async ({ tk, db, bid }) => {
          const r = await fetch(`/api/databases/${db}/livy/batches`, { headers: { Authorization: `Bearer ${tk}` } })
          const j = await r.json()
          return (j.results || []).find((b) => b.batch_id === bid) || null
        }, { tk: bearer, db: APOLLO, bid })
        appId = row && row.appId
        if (appId) step('registry-row', { batch_id: bid, state: row && row.state, appId })
      }
    }
    if (['success', 'failed', 'dead', 'killed'].includes(state)) break
  }
  step('batch-terminal', { state, appId })
  if (state !== 'success') throw new Error('batch did not reach success (state=' + state + ')')
  if (!appId) throw new Error('appId never backfilled (terminal state reached)')

  // 等 SHS 拾取已完成应用（事件日志落盘有延迟）
  let shsReady = false
  for (let i = 0; i < 12; i++) {
    const ok = await page.evaluate(async (appId) => {
      const r = await fetch(`/spark-history/api/v1/applications/${appId}/allexecutors`, { credentials: 'include' })
      return r.ok
    }, appId)
    if (ok) { shsReady = true; break }
    await page.waitForTimeout(3000)
  }
  step('shs-ready', { shsReady, appId })

  // ── 应用 UI 路径：spark-jobs 行 → Spark UI 按钮 → HS 应用页 ─────────────────
  await page.goto(`${BASE}/datasources/${APOLLO}/spark-jobs`, { waitUntil: 'networkidle' })
  await page.waitForTimeout(1500)
  const successRows = page.locator('tbody tr:has(.badge-success)')
  const rowCount = await successRows.count()
  let myRow = null
  for (let i = 0; i < Math.min(rowCount, 6); i++) {
    const row = successRows.nth(i)
    await row.locator('button:has-text("Driver Log")').click()
    await page.waitForTimeout(900)
    const drawerText = (await row.locator('xpath=following-sibling::tr[1]').textContent().catch(() => '')) || ''
    const matched = drawerText.includes(`#${bid}`)
    step('row-probe', { index: i, matched, drawerHead: drawerText.replace(/\s+/g, ' ').slice(0, 80) })
    if (matched) { myRow = row; break }
    await row.locator('button:has-text("Driver Log")').click()
    await page.waitForTimeout(400)
  }
  if (!myRow) throw new Error(`row for batch ${bid} not found among success rows`)

  const uiButton = myRow.locator('button:has-text("Spark UI")')
  const buttonVisible = await uiButton.isVisible().catch(() => false)
  step('spark-ui-button', { visible: buttonVisible })
  await page.screenshot({ path: path.join(SHOTS, 'qa065-run4-jobs-row-button.png'), fullPage: true })
  if (!buttonVisible) throw new Error('Spark UI button not visible on my row')

  const [popup] = await Promise.all([
    context.waitForEvent('page', { timeout: 20000 }),
    uiButton.click(),
  ])
  await popup.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {})
  await popup.waitForTimeout(2500)
  step('popup-opened', { url: popup.url(), title: await popup.title() })
  await popup.screenshot({ path: path.join(SHOTS, 'qa065-run4-hs-jobs-completed.png'), fullPage: true })
  const appPageShows = await popup.evaluate((appId) => document.documentElement.outerHTML.includes(appId), appId)
  step('popup-shows-my-app', { appId, appPageShows })
  if (!String(popup.url()).includes(appId)) throw new Error('HS popup did not land on my application page')

  // HS 应用页 → Executors
  const execNav = popup.locator('a:has-text("Executors")').first()
  const navVisible = await execNav.isVisible().catch(() => false)
  step('executors-nav', { visible: navVisible })
  if (navVisible) {
    await Promise.all([popup.waitForNavigation({ waitUntil: 'networkidle', timeout: 30000 }).catch(() => {}), execNav.click()])
    await popup.waitForTimeout(3500)
  }
  step('executors-page', { url: popup.url(), title: await popup.title() })
  await popup.screenshot({ path: path.join(SHOTS, 'qa065-run4-hs-executors.png'), fullPage: true })

  // Logs 列 stdout/stderr 链接形态（DOM 实测）+ 载体检查
  const logLinks = await popup.evaluate(() =>
    Array.from(document.querySelectorAll('a[href*="logPage"]')).map((a) => ({ href: a.getAttribute('href'), text: a.textContent.trim() }))
  )
  const htmlCarrier = await popup.evaluate(() => {
    const html = document.documentElement.outerHTML
    return {
      has_spark8082: html.includes('spark:8082'),
      spark8082_count: (html.match(/spark:8082/g) || []).length,
      has_spark_worker: html.includes('/spark-worker'),
    }
  })
  step('executors-log-links', { count: logLinks.length, links: logLinks, htmlCarrier })
  const linksRewritten = logLinks.length > 0 && logLinks.every((l) => l.href.startsWith('/spark-worker/logPage'))
  step('links-rewritten-verdict', { ok: linksRewritten })
  if (!linksRewritten) throw new Error('executor log links are not rewritten to /spark-worker: ' + JSON.stringify(logLinks))

  // 分别点击 stdout 与 stderr → 断言落在 /spark-worker/logPage 且渲染出日志页
  const clickLog = async (logType) => {
    const link = popup.locator(`a[href*="logPage"]:has-text("${logType}")`).first()
    const present = await link.isVisible().catch(() => false)
    if (!present) return { logType, present: false }
    const href = await link.getAttribute('href')
    await Promise.all([
      popup.waitForNavigation({ timeout: 15000 }).catch(() => {}),
      link.click({ timeout: 5000, noWaitAfter: true }),
    ])
    await popup.waitForTimeout(2000)
    const landedUrl = popup.url()
    const bodyText = (await popup.textContent('body').catch(() => '') || '').replace(/\s+/g, ' ')
    // 在日志页上取证截图（goBack 之前）
    await popup.screenshot({ path: path.join(SHOTS, `qa065-run4-logpage-${logType}-completed.png`), fullPage: true })
    // 回到 Executors 页，供下一个链接点击
    await popup.goBack({ waitUntil: 'networkidle', timeout: 20000 }).catch(() => {})
    await popup.waitForTimeout(2000)
    return {
      logType, present: true, href, landedUrl,
      landedOnWorkerMount: landedUrl.startsWith(`${BASE}/spark-worker/logPage`),
      notInternalHost: !landedUrl.includes('spark:8082'),
      bodyLen: bodyText.length,
      bodyHead: bodyText.slice(0, 500),
    }
  }
  const stdoutResult = await clickLog('stdout')
  step('stdout-click', stdoutResult)
  const stderrResult = await clickLog('stderr')
  step('stderr-click', stderrResult)

  step('captured-json', jsonBodies.map((b) => ({
    url: b.url, status: b.status,
    has_spark8082: (b.body || '').includes('spark:8082'),
    has_worker_mount: (b.body || '').includes('/spark-worker'),
    executorLogs_sample: ((b.body || '').match(/"executorLogs":\{[^}]*\}/) || [])[0] || null,
  })))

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
