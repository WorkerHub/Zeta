// QA #73 · script 4 — 验收项 4b：作业提交（SparkPi）+ 作业列表 + Worker UI 相关跳转
// 作业走真实页面提交；按「提交前最大 batch_id」定位自己这一批，再用行内 Driver Log 抽屉头的
// #<batch_id> 二次确认（列表本身没有 batch_id 列）。成功后从同一行的「Spark UI」进 History Server，
// 再从 Executors 的 executor 日志链接进 /spark-worker/logPage（qa065 结论回归）。收尾删除自建作业。
'use strict'

const { chromium } = require('playwright')
const {
  BASE,
  proxyConfig,
  uiLogin,
  apiCall,
  mountGet,
  waitForSparkMachine,
  collectExternalRefs,
  countOccurrences,
  saveResult,
  shot,
  summarize,
  log,
} = require('./qa073-lib')

const JAR = '/opt/spark/examples/jars/spark-examples_2.12-3.5.3.jar'
const CLASS = 'org.apache.spark.examples.SparkPi'
const TERMINAL = ['success', 'dead', 'killed', 'error', 'unknown']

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
  page.on('console', (m) => {
    if (m.type() === 'error') consoleErrors.push(m.text().slice(0, 300))
  })

  let myBatchId = null
  let myDbId = null
  let hsUrl = null
  let executorLogUrl = null
  let executorLogText = ''

  try {
    await uiLogin(page)
    const dbs = await apiCall(page, 'GET', '/api/databases')
    const rows = (dbs.json && (dbs.json.databases || dbs.json)) || []
    const apollo = rows.find((d) => d.kind === 'spark')
    if (!apollo) throw new Error('没有 Spark 数据源')
    myDbId = apollo.id

    // ── Pre-flight: the upstream Spark machine may be in a cooldown window ──
    const machine = await waitForSparkMachine(page, apollo.id)
    step('Spark 机器可应答（提交前探针）', machine.ok, {
      attempts: machine.attempts,
      waitedMs: machine.waitedMs,
      timedOut: !!machine.timedOut,
      last: machine.last,
    })
    if (!machine.ok) throw new Error('Spark 机器持续冷却，作业提交项无法验证')

    // ── Pre-flight: no other active batch (the submit is single-flight) ──
    const before = await apiCall(page, 'GET', `/api/databases/${myDbId}/livy/batches`)
    const beforeRows = (before.json && before.json.results) || []
    const activeOthers = beforeRows.filter((b) => !TERMINAL.includes(String(b.state).toLowerCase()))
    const maxBefore = beforeRows.reduce((m, b) => Math.max(m, Number(b.batch_id) || 0), 0)
    step('提交前无他人运行中作业', activeOthers.length === 0, {
      activeOthers: activeOthers.map((b) => ({ batch_id: b.batch_id, state: b.state })),
      maxBatchIdBefore: maxBefore,
    })

    // ── Submit through the page ──
    await page.goto(`${BASE}/datasources/${myDbId}/spark-jobs/new`, { waitUntil: 'domcontentloaded' })
    await page.waitForSelector('#batch-jar-input', { timeout: 20000 })
    const blocking = await page.locator('body').innerText()
    const hasActiveWarn = /有作业正在运行|正在运行|active/i.test(blocking)
    step('提交页可打开（无运行中作业拦截提示）', !hasActiveWarn, {
      hasActiveWarn,
      snippet: blocking.match(/.{0,50}(正在运行|active).{0,50}/)?.[0] ?? null,
    })

    await page.locator('#batch-jar-input').fill(JAR)
    await page.locator('#batch-class-input').fill(CLASS)
    await page.locator('#batch-args-input').fill('8')
    await shot(page, 'qa073-run4-submit-form.png')

    await Promise.all([
      page.waitForURL(/\/spark-jobs(\?|$)/, { timeout: 30000 }),
      page.locator('button[type=submit]').first().click(),
    ])
    step('提交后跳转到作业列表', /\/spark-jobs$/.test(new URL(page.url()).pathname), { url: page.url() })

    // ── Wait for MY batch (batch_id above the pre-submit maximum) to settle ──
    let batch = null
    const deadline = Date.now() + 240000
    while (Date.now() < deadline) {
      const list = await apiCall(page, 'GET', `/api/databases/${myDbId}/livy/batches`)
      const listRows = (list.json && list.json.results) || []
      const mine = listRows
        .filter((b) => (Number(b.batch_id) || 0) > maxBefore)
        .sort((a, b) => b.batch_id - a.batch_id)[0]
      if (mine) {
        myBatchId = mine.batch_id
        batch = mine
        if (TERMINAL.includes(String(mine.state).toLowerCase())) break
      }
      await page.waitForTimeout(3000)
    }
    step('作业跑到终态', !!batch && TERMINAL.includes(String(batch.state).toLowerCase()), {
      batch_id: myBatchId,
      state: batch?.state,
      appId: batch?.appId,
      file: batch?.file,
    })
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.waitForTimeout(1500)
    await shot(page, 'qa073-run4-jobs-list.png')

    // ── Identify my row in the UI: newest row, then the Driver Log drawer header #batchId ──
    const firstRow = page.locator('tbody tr').first()
    const rowText = await firstRow.innerText()
    step('作业列表首行即本轮作业（按创建时间倒序）', rowText.includes(JAR), { rowText: rowText.replace(/\n/g, ' | ') })
    const logBtn = firstRow.getByRole('button', { name: /作业日志|Driver Log/i }).first()
    await logBtn.click()
    const drawerHead = page.locator('tbody tr').nth(1)
    await drawerHead.waitFor({ timeout: 20000 }).catch(() => {})
    const headText = await drawerHead.innerText().catch(() => '')
    const drawerBatchId = headText.match(/#(\d+)/)?.[1]
    step('Driver Log 抽屉头确认是本轮批次', drawerBatchId === String(myBatchId), {
      drawerBatchId,
      myBatchId,
      headText: headText.slice(0, 120),
    })
    await shot(page, 'qa073-run4-driver-log.png')

    // ── Spark UI → History Server → Executors → executor log (Worker UI jump) ──
    const sparkUiBtn = firstRow.getByRole('button', { name: /Spark UI/i }).first()
    const sparkUiCount = await sparkUiBtn.count()
    step('本行出现 Spark UI 按钮（appId 已回填）', sparkUiCount > 0, {
      sparkUiCount,
      appId: batch?.appId,
    })

    if (sparkUiCount > 0) {
      const [popup] = await Promise.all([
        context.waitForEvent('page', { timeout: 30000 }).catch(() => null),
        sparkUiBtn.click(),
      ])
      const target = popup || page
      await target.waitForLoadState('domcontentloaded').catch(() => {})
      await target.waitForTimeout(3000)
      hsUrl = target.url()
      step('点击 Spark UI 打开 History Server 应用页', /\/spark-history\//.test(hsUrl), { hsUrl })
      await shot(target, 'qa073-run4-hs-app.png')

      const executorsLink = target.getByRole('link', { name: /Executors|执行器/i }).first()
      if ((await executorsLink.count()) > 0) {
        await executorsLink.click()
        await target.waitForLoadState('domcontentloaded').catch(() => {})
        await target.waitForTimeout(2500)
        const execUrl = target.url()
        const logLinks = target.locator('a[href*="logPage"]')
        const logCount = await logLinks.count()
        step('Executors 页列出 executor 日志链接', logCount > 0, { execUrl, logCount })
        if (logCount > 0) {
          executorLogUrl = await logLinks.first().getAttribute('href')
          await logLinks.first().click()
          await target.waitForLoadState('domcontentloaded').catch(() => {})
          await target.waitForTimeout(3000)
          executorLogText = (await target.locator('body').innerText()).slice(0, 800)
          step(
            'executor 日志经 /spark-worker 反代可达且有正文',
            /\/spark-worker\//.test(target.url()) && executorLogText.trim().length > 20,
            { url: target.url(), text: executorLogText.slice(0, 300) }
          )
          await shot(target, 'qa073-run4-executor-log.png')
        }
      } else {
        step('Executors 链接存在', false, { hsUrl })
      }
    }

    // ── Worker UI mount root (page-level jump) ──
    const workerSession = await apiCall(page, 'POST', '/api/spark-worker/session', { db: myDbId })
    step('POST /api/spark-worker/session', workerSession.status === 204, { status: workerSession.status })
    const workerRoot = await mountGet(page, '/spark-worker/')
    const workerRefs = collectExternalRefs(workerRoot.body || '')
    step(
      '/spark-worker/ 根可达且标题为 Spark Worker',
      workerRoot.status === 200 && /Spark Worker/i.test(workerRoot.title || ''),
      { status: workerRoot.status, title: workerRoot.title }
    )
    step(
      '/spark-worker/ HTML 无裸固定主机（spark:8081/8082 已改写）',
      countOccurrences(workerRoot.body || '', 'spark:8081') === 0 && countOccurrences(workerRoot.body || '', 'spark:8082') === 0,
      {
        refs: workerRefs,
        c8081: countOccurrences(workerRoot.body || '', 'spark:8081'),
        c8082: countOccurrences(workerRoot.body || '', 'spark:8082'),
      }
    )
    const masterLinkInWorker = (workerRoot.body || '').match(/href="([^"]*\/spark-master[^"]*)"/g) || []
    step('OBS(已知缺陷#77) Worker UI 的 Master 链接已改写为 /spark-master', masterLinkInWorker.length > 0, {
      links: masterLinkInWorker.slice(0, 3),
    })
    await shot(page, 'qa073-run4-worker-root.png')

    // ── Spark 应用 UI 挂载根（需自己的会话） ──
    const uiSession = await apiCall(page, 'POST', '/api/spark-ui/session', { db: myDbId })
    step('POST /api/spark-ui/session', uiSession.status === 204, { status: uiSession.status })
    const uiRoot = await mountGet(page, '/spark-ui/')
    step('/spark-ui/ 可达', uiRoot.status === 200, { status: uiRoot.status, title: uiRoot.title })
  } catch (err) {
    step('fatal', false, String(err && err.stack ? err.stack : err))
    try {
      await shot(page, 'qa073-run4-fatal.png')
    } catch {}
  } finally {
    // ── Cleanup: remove the batch this run created ──
    if (myBatchId != null && myDbId) {
      try {
        const del = await apiCall(page, 'DELETE', `/api/databases/${myDbId}/livy/batches/${myBatchId}`)
        steps.push({ name: '清理：删除自建作业', ok: del.status === 200 || del.status === 404, detail: { status: del.status, body: del.json } })
        log(`cleanup DELETE batch ${myBatchId}: ${del.status}`)
      } catch (err) {
        steps.push({ name: '清理：删除自建作业', ok: false, detail: String(err) })
      }
    }
    saveResult('results-jobs-ui.json', {
      script: 'qa073-4-jobs-ui.js',
      base: BASE,
      deployed: 'main@c40373b (Deploy #46401707719)',
      jar: JAR,
      class: CLASS,
      args: '8',
      batch_id: myBatchId,
      hsUrl,
      executorLogUrl,
      consoleErrors: consoleErrors.slice(0, 20),
      steps,
      summary: summarize(steps),
    })
    await browser.close()
  }
})()
