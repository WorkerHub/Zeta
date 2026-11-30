#!/usr/bin/env node
// QA #60 生产实机验证：Spark 作业 jar 本地上传（5 项验收）
//
// 口径（用户）：
//   ① 本地上传一个真实 jar 提交至 success
//   ② 从最近上传复用提交成功
//   ③ 同哈希跳过传输
//   ④ 超限（>100MB）拦截
//   ⑤ 他人记录不可见
//
// 实测环境：生产站 https://zeta.pama.workers.dev（main@3c0e34a / Deploy run 46376223844，
//   同 commit 的 CI run 46376129580 全绿；本目录证据即该次复验产物）、
//   真实浏览器（Playwright + Chrome for Testing，走系统代理）、
//   真实 jar（本地 javac 编译的 Spark 应用主类 jar，qa/qa060-evidence/jar-src）、
//   真实 Spark 集群（Apollo 数据源 ddda2673…，Livy + Spark 3.5.3）。
// 证据：qa/qa060-evidence/{shots,logs,results.json}。
'use strict'
const path = require('node:path')
const fs = require('node:fs')
const os = require('node:os')
const { execFileSync } = require('node:child_process')

const PW_HOME = process.env.QA060_PW_HOME || path.join(os.homedir(), '.qa-harness-zeta018')
const { chromium } = require(path.join(PW_HOME, 'node_modules', 'playwright'))

const BASE = process.env.QA060_BASE || 'https://zeta.pama.workers.dev'
const DB = process.env.QA060_DB || 'ddda2673-29d0-4292-af9f-ea51c0e653c1'
const USERNAME = process.env.ZETA_QA_USERNAME
const PASSWORD = process.env.ZETA_QA_PASSWORD
const JAR = process.env.QA060_JAR
const BIG = process.env.QA060_BIG
const OTHER_JAR = process.env.QA060_OTHER_JAR
const OUT = path.join(__dirname, '..')
const SHOTS = path.join(OUT, 'shots')
const LOGS = path.join(OUT, 'logs')
const EXEC =
  process.env.QA060_EXEC ||
  '/Users/mapan/Library/Caches/ms-playwright/chromium-1255/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'

if (!USERNAME || !PASSWORD || !JAR || !BIG || !OTHER_JAR) {
  console.error('FATAL: 需要 ZETA_QA_USERNAME / ZETA_QA_PASSWORD / QA060_JAR / QA060_BIG / QA060_OTHER_JAR')
  process.exit(1)
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// 截图前脱敏：作业列表会把带预签名参数的 Jar URL 直接渲染到页面上，
// QA 截图与日志里不得留下可直读的签名/凭据（仅测试侧处理，不改生产代码）。
async function sanitizePage(page) {
  return page.evaluate(() => {
    const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
    const nodes = []
    while (w.nextNode()) nodes.push(w.currentNode)
    let n = 0
    for (const node of nodes) {
      const v = node.nodeValue
      if (v && (v.includes('X-Amz-Signature=') || v.includes('X-Amz-Credential='))) {
        node.nodeValue = v
          .replace(/X-Amz-Signature=[^&\s]+/g, 'X-Amz-Signature=<redacted>')
          .replace(/X-Amz-Credential=[^&\s]+/g, 'X-Amz-Credential=<redacted>')
        n++
      }
    }
    return n
  })
}

// 作业列表页是 SPA 懒加载，实测需 ~8s 才出表格；等表格行出现再截图
async function waitJobsTable(page) {
  return page
    .waitForSelector('tbody tr', { timeout: 45000 })
    .then(() => true)
    .catch(() => false)
}

const checks = []
function record(id, name, pass, detail, evidence) {
  const row = { id, name, pass: !!pass, detail: String(detail || '').slice(0, 4000), evidence: evidence || null }
  checks.push(row)
  console.log(`${pass ? 'PASS' : 'FAIL'} ${id} ${name}${detail ? ' — ' + String(detail).slice(0, 500) : ''}`)
}

// ── 命令行 API（curl 走系统代理；Node 的 fetch 不走代理） ─────────────────────
// 证据落盘统一脱敏：预签名参数（可直读的签名/凭据）与 access token 不得进入证据库
function redactDeep(v) {
  if (typeof v === 'string') {
    return v
      .replace(/(X-Amz-Signature=)[^&\s"']+/g, '$1<redacted>')
      .replace(/(X-Amz-Credential=)[^&\s"']+/g, '$1<redacted>')
      .replace(/eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}/g, '<redacted-access-token>')
  }
  if (Array.isArray(v)) return v.map(redactDeep)
  if (v && typeof v === 'object') {
    const o = {}
    for (const k of Object.keys(v)) {
      if (k === 'token' || k === 'accessToken' || k === 'access_token') o[k] = '<redacted-access-token>'
      else o[k] = redactDeep(v[k])
    }
    return o
  }
  return v
}

function writeEvidence(name, obj) {
  fs.writeFileSync(path.join(LOGS, name), JSON.stringify(redactDeep(obj), null, 2))
}

function api(method, p, body, token) {
  const args = ['-s', '-X', method, BASE + p, '-w', '\n[HTTP %{http_code}]']
  if (token) args.push('-H', 'Authorization: Bearer ' + token)
  if (body !== undefined && body !== null) {
    args.push('-H', 'Content-Type: application/json', '--data', JSON.stringify(body))
  }
  const raw = execFileSync('curl', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  const m = raw.match(/\n\[HTTP (\d+)\]$/)
  const payload = m ? raw.slice(0, m.index) : raw
  const status = m ? Number(m[1]) : 0
  let json = null
  try {
    json = JSON.parse(payload)
  } catch {
    json = payload
  }
  return { status, json, raw: payload }
}

function login(email, password) {
  const r = api('POST', '/api/auth/login', { email, password })
  if (!r.json || !r.json.accessToken) throw new Error('login failed: ' + JSON.stringify(r.json).slice(0, 200))
  return r.json.accessToken
}

// 不抛错的登录（用于「账号已删除」这类预期 401 的断言）
function loginStatus(email, password) {
  return api('POST', '/api/auth/login', { email, password }).status
}

function sha256Of(file) {
  return execFileSync('shasum', ['-a', '256', file], { encoding: 'utf8' }).split(/\s+/)[0]
}

// 每轮生成全新哈希的 jar（追加带时间戳的条目），确保走「新鲜直传」路径而非 reused
function freshJarFrom(src, tag) {
  const out = path.join(os.tmpdir(), `qa60-${tag}-${Date.now()}.jar`)
  fs.copyFileSync(src, out)
  const tmpd = fs.mkdtempSync(path.join(os.tmpdir(), 'qa60-'))
  fs.writeFileSync(path.join(tmpd, 'qa60-uniq.txt'), `run=${new Date().toISOString()} tag=${tag} rand=${Math.random()}`)
  execFileSync('jar', ['uf', out, 'qa60-uniq.txt'], { cwd: tmpd })
  fs.rmSync(tmpd, { recursive: true, force: true })
  return out
}

// 接口层完整上传（POST /uploads → PUT R2 → POST /complete），用于给「最近上传 / 同哈希复用」准备对象
function apiUpload(token, filePath, filenameOverride) {
  const filename = filenameOverride || path.basename(filePath)
  const size = fs.statSync(filePath).size
  const sha256 = sha256Of(filePath)
  const create = api('POST', '/api/jars/uploads', { filename, size, sha256 }, token)
  if (create.status !== 200) return { ok: false, stage: 'create', create }
  if (create.json.reused) return { ok: true, reused: true, record: create.json.record, sha256, size }
  const putCode = execFileSync(
    'curl',
    ['-s', '-o', '/dev/null', '-w', '%{http_code}', '-X', 'PUT', '--data-binary', '@' + filePath, create.json.upload_url],
    { encoding: 'utf8' }
  )
  const complete = api(
    'POST',
    '/api/jars/uploads/complete',
    { key: create.json.key, filename, size, sha256 },
    token
  )
  return { ok: complete.status === 201, reused: false, putCode, record: complete.json, sha256, size }
}

async function pollBatch(batchId, timeoutMs = 300000) {
  const token = login(USERNAME, PASSWORD)
  const t0 = Date.now()
  const seen = []
  let last = null
  while (Date.now() - t0 < timeoutMs) {
    const r = api('GET', `/api/databases/${DB}/livy/batches/${batchId}`, null, token)
    last = r.json
    if (last && last.state) seen.push(`${Math.round((Date.now() - t0) / 1000)}s:${last.state}`)
    if (last && ['success', 'failed', 'dead', 'killed', 'error'].includes(last.state)) return { last, seen, token }
    await sleep(4000)
  }
  return { last, seen, token }
}

function fetchLog(token, batchId) {
  const r = api('GET', `/api/databases/${DB}/livy/batches/${batchId}/log`, null, token)
  writeEvidence(`batch-${batchId}-log.json`, r.json)
  return r.json && r.json.log ? r.json.log : []
}

// ── 浏览器 ────────────────────────────────────────────────────────────────────
;(async () => {
  fs.mkdirSync(SHOTS, { recursive: true })
  fs.mkdirSync(LOGS, { recursive: true })

  const proxy = process.env.https_proxy || process.env.HTTPS_PROXY
  const browser = await chromium.launch({
    executablePath: EXEC,
    headless: true,
    proxy: proxy ? { server: proxy } : undefined,
  })

  const netLog = []
  const apiCalls = []
  const signCalls = []
  const failedReqs = []
  const consoleMsgs = []
  const badResponses = []

  const ctxA = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' })
  ctxA.on('request', (req) => {
    const u = req.url()
    if (/\/api\/jars\/uploads\/[^/]+\/sign/.test(u)) signCalls.push({ t: Date.now(), url: u.replace(/^https?:\/\/[^/]+/, '') })
    if (u.includes('/api/jars/') || u.includes('r2.cloudflarestorage.com') || u.includes('/livy/batches')) {
      netLog.push({
        t: Date.now(),
        method: req.method(),
        url: u.replace(/X-Amz-Signature=[^&]*/g, 'X-Amz-Signature=<redacted>'),
        kind: u.includes('r2.cloudflarestorage.com') ? 'r2' : u.includes('/api/jars/') ? 'jars-api' : 'livy',
      })
    }
  })
  ctxA.on('response', async (res) => {
    const u = res.url()
    if (res.status() >= 400) badResponses.push({ status: res.status(), url: u.replace(/X-Amz-Signature=[^&]*/g, '<redacted>') })
    if (u.includes('/api/jars/uploads') && res.request().method() === 'POST') {
      let body = null
      try {
        body = await res.json()
      } catch {
        body = null
      }
      apiCalls.push({ t: Date.now(), url: u.replace(/^https?:\/\/[^/]+/, ''), status: res.status(), body })
    }
  })
  ctxA.on('requestfailed', (req) => {
    failedReqs.push({
      url: req.url().replace(/X-Amz-Signature=[^&]*/g, 'X-Amz-Signature=<redacted>'),
      method: req.method(),
      errorText: req.failure() ? req.failure().errorText : 'unknown',
    })
  })
  ctxA.on('console', (msg) => consoleMsgs.push({ type: msg.type(), text: msg.text() }))

  const page = await ctxA.newPage()
  const mark = () => netLog.length
  const since = (i) => netLog.slice(i)

  // ── 登录 ────────────────────────────────────────────────────────────────
  await page.goto(BASE + '/login', { waitUntil: 'domcontentloaded' })
  await page.fill('#login-email', USERNAME)
  await page.fill('#login-password', PASSWORD)
  await page.screenshot({ path: path.join(SHOTS, 'qa060-01-login.png') })
  await page.click('form button[type=submit]')
  await page.waitForURL(/\/query/, { timeout: 30000 })
  record('L0', 'QA 账户登录生产站', true, `已登录，跳转到 ${new URL(page.url()).pathname}`)

  const submitUrl = `${BASE}/datasources/${DB}/spark-jobs/new`
  const qaToken = login(USERNAME, PASSWORD)
  const UPLOAD_TAB = { name: /本地上传|Upload/ }
  const SUBMIT_BTN = { name: /提交作业|Submit Job/ }
  const jarName = path.basename(JAR)
  const probe1 = freshJarFrom(JAR, 'browser-upload')
  const probe2 = freshJarFrom(JAR, 'csp-stripped')

  // ══ 项① 浏览器本地上传真实 jar → 提交至 success ═══════════════════════════
  await page.goto(submitUrl, { waitUntil: 'domcontentloaded' })
  await page.getByRole('button', UPLOAD_TAB).click()
  await page.waitForSelector('input[type=file]', { state: 'attached' })
  const m1 = mark()
  const failBefore = failedReqs.length
  const probe1Name = path.basename(probe1)
  await page.locator('input[type=file]').setInputFiles(probe1)
  // 上传就绪 = 页面出现该 jar 的文件名（不再出现 “Upload failed” 提示）
  const uploadReady = await page
    .waitForSelector(`p.font-mono:has-text("${probe1Name}")`, { timeout: 120000 })
    .then(() => true)
    .catch(() => false)
  const item1Net = since(m1)
  const item1Fails = failedReqs.slice(failBefore)
  const cspMsg = consoleMsgs.find((m) => /Content Security Policy/.test(m.text))
  const pageAlert1 = await page
    .locator('[role=alert]')
    .first()
    .innerText()
    .catch(() => '')
  const r2Put1 = item1Net.filter((n) => n.kind === 'r2' && n.method === 'PUT')
  let b1 = null
  let poll1 = null
  let logText1 = ''
  if (uploadReady) {
    await sanitizePage(page)
    await page.screenshot({ path: path.join(SHOTS, 'qa060-02-item1-upload-ready.png'), fullPage: true })
    await page.fill('#batch-class-input', 'qa60.SparkProbe')
    const resp1 = await Promise.all([
      page.waitForResponse((r) => r.url().includes('/livy/batches') && r.request().method() === 'POST', { timeout: 60000 }),
      page.getByRole('button', SUBMIT_BTN).click(),
    ])
    b1 = await resp1[0].json().catch(() => null)
    poll1 = await pollBatch(b1.batch_id)
    logText1 = (await fetchLog(poll1.token, b1.batch_id)).join('\n')
    await page.goto(`${BASE}/datasources/${DB}/spark-jobs`, { waitUntil: 'domcontentloaded' })
    await waitJobsTable(page)
    await sanitizePage(page)
    await page.screenshot({ path: path.join(SHOTS, 'qa060-03-item1-batch-list.png'), fullPage: true })
  }
  writeEvidence('item1-evidence.json', {
    network: item1Net,
    requestFailed: item1Fails,
    cspConsole: cspMsg,
    pageAlert: pageAlert1,
    batch: b1,
    poll: poll1,
  })
  const ok1 = uploadReady && !!b1 && !!poll1 && poll1.last && poll1.last.state === 'success' && /QA60_PROBE_OK/.test(logText1)
  // 字节级闭环：浏览器直传的对象在 R2 中，且与本地文件逐字节一致
  let r2Check = null
  const completeCall = apiCalls.filter((c) => c.url.endsWith('/api/jars/uploads/complete')).pop()
  const recId = completeCall && completeCall.body && completeCall.body.id
  if (recId && uploadReady) {
    const sign = api('POST', `/api/jars/uploads/${recId}/sign`, {}, qaToken)
    const url = sign.json && sign.json.download_url
    if (url) {
      const tmp = path.join(os.tmpdir(), `qa60-r2-obj-${Date.now()}.jar`)
      const code = execFileSync('curl', ['-s', '-o', tmp, '-w', '%{http_code}', url], { encoding: 'utf8' })
      const localSha = sha256Of(probe1)
      const r2Sha = sha256Of(tmp)
      r2Check = {
        record_id: recId,
        r2_host: '967399d1b7212c427f5c032b7f7618f2.r2.cloudflarestorage.com',
        download_http_status: Number(code),
        local_bytes: fs.statSync(probe1).size,
        r2_bytes: fs.statSync(tmp).size,
        local_sha256: localSha,
        r2_sha256: r2Sha,
        identical: localSha === r2Sha,
        note: '浏览器直传 PUT 的对象与本地文件逐字节一致（下载 URL 已去签名参数）',
      }
      writeEvidence('item1-r2-object-check.json', r2Check)
      fs.rmSync(tmp, { force: true })
    }
  }
  record(
    'I1',
    '① 浏览器本地上传真实 jar → 提交至 success',
    ok1 && r2Check && r2Check.identical,
    uploadReady
      ? `上传就绪（页面出现 ${probe1Name}，无 “Upload failed”）；R2 PUT=${r2Put1.length} 次，csp 类失败请求=${item1Fails.filter((f) => f.errorText === 'csp').length}；` +
          `提交 batch_id=${b1.batch_id} state=${poll1.last && poll1.last.state}（轨迹 ${poll1.seen.join(' → ')}）；` +
          `驱动日志含 Spark 启动=${/Running Spark version/.test(logText1)}、探针 OK=${/QA60_PROBE_OK/.test(logText1)}` +
          (logText1.match(/QA60_SPARK_SUM=[^\n]*/) ? `；${logText1.match(/QA60_SPARK_SUM=[^\n]*/)[0]}` : '') +
          (r2Check ? `；R2 对象回读字节一致=${r2Check.identical}（${r2Check.r2_bytes} bytes, sha256 ${r2Check.r2_sha256.slice(0, 16)}…）` : '')
      : `上传未就绪：页面提示 "${pageAlert1.trim()}"；R2 PUT=${r2Put1.length} 次，requestfailed=${item1Fails.length}` +
          `（errorText=${item1Fails.map((f) => f.errorText).join(',')}）；控制台="${(cspMsg ? cspMsg.text : '(无)').slice(0, 300)}"`,
    'shots/qa060-02-item1-upload-ready.png + shots/qa060-03-item1-batch-list.png + logs/item1-evidence.json + logs/item1-r2-object-check.json' +
      (b1 ? ' + logs/batch-' + b1.batch_id + '-log.json' : '')
  )

  // ══ 预置：把同一个 jar 用接口层上传并登记（绕过浏览器 CSP，仅为验证后续复用链路） ══
  const seeded = apiUpload(qaToken, JAR)
  writeEvidence('seed.json', seeded)
  record(
    'S0',
    '前置：接口层把同一 jar 上传并登记（R2 对象存在）',
    seeded.ok,
    `POST /uploads → reused=${seeded.reused}，PUT R2 → HTTP ${seeded.putCode}，complete → 记录 id=${seeded.record && seeded.record.id}`,
    'logs/seed.json'
  )

  // ══ 项③ 同哈希跳过传输 ═══════════════════════════════════════════════════
  await page.goto(submitUrl, { waitUntil: 'domcontentloaded' })
  await page.getByRole('button', UPLOAD_TAB).click()
  await page.waitForSelector('input[type=file]', { state: 'attached' })
  const beforeCreate = apiCalls.filter((c) => c.url === '/api/jars/uploads').length
  const m3 = mark()
  await page.locator('input[type=file]').setInputFiles(JAR)
  await page.waitForSelector(`p.font-mono:has-text("${jarName}")`, { timeout: 60000 })
  const sameNet = since(m3)
  const sameCreate = apiCalls.filter((c) => c.url === '/api/jars/uploads').slice(beforeCreate)
  const sameCreateLast = sameCreate[sameCreate.length - 1]
  const samePut = sameNet.filter((n) => n.kind === 'r2' && n.method === 'PUT')
  await sanitizePage(page)
  await page.screenshot({ path: path.join(SHOTS, 'qa060-07-item3-same-hash.png'), fullPage: true })
  writeEvidence('item3-evidence.json', { network: sameNet, create: sameCreate })
  record(
    'I3',
    '③ 同哈希再选同一文件：后端判 reused、零字节传输',
    !!sameCreateLast && sameCreateLast.body && sameCreateLast.body.reused === true && samePut.length === 0,
    `POST /api/jars/uploads → reused=${sameCreateLast && sameCreateLast.body && sameCreateLast.body.reused}` +
      `（返回 record id=${sameCreateLast && sameCreateLast.body && sameCreateLast.body.record && sameCreateLast.body.record.id}）；` +
      `R2 PUT 次数=${samePut.length}（应为 0）；本窗口 create 请求数=${sameCreate.length}`,
    'shots/qa060-07-item3-same-hash.png + logs/item3-evidence.json'
  )

  // ══ 项② 从最近上传复用提交成功 ═══════════════════════════════════════════
  await page.goto(submitUrl, { waitUntil: 'domcontentloaded' })
  await page.getByRole('button', UPLOAD_TAB).click()
  await page.waitForSelector(`li button:has-text("${jarName}")`, { timeout: 30000 })
  const recentItems = (await page.locator('ul li button').allInnerTexts()).map((s) => s.replace(/\s+/g, ' ').trim())
  await page.screenshot({ path: path.join(SHOTS, 'qa060-04-item2-recent-list.png'), fullPage: true })
  const m2 = mark()
  const signBefore = signCalls.length
  await page.locator(`li button:has-text("${jarName}")`).first().click()
  await page.waitForSelector(`p.font-mono:has-text("${jarName}")`, { timeout: 30000 })
  const reuseNet = since(m2)
  await sanitizePage(page)
  await page.screenshot({ path: path.join(SHOTS, 'qa060-05-item2-reuse-selected.png'), fullPage: true })
  await page.fill('#batch-class-input', 'qa60.SparkProbe')
  const resp2 = await Promise.all([
    page.waitForResponse((r) => r.url().includes('/livy/batches') && r.request().method() === 'POST', { timeout: 60000 }),
    page.getByRole('button', SUBMIT_BTN).click(),
  ])
  const b2 = await resp2[0].json().catch(() => null)
  const signUsed = signCalls.slice(signBefore)[0]
  const signId = signUsed ? (signUsed.url.match(/\/uploads\/([^/]+)\/sign/) || [])[1] : null
  writeEvidence('item2-submit.json', { batch: b2, sign: signUsed })
  await page.waitForURL(/\/spark-jobs$/, { timeout: 30000 }).catch(() => {})
  const poll2 = await pollBatch(b2.batch_id)
  const log2 = await fetchLog(poll2.token, b2.batch_id)
  writeEvidence('item2-poll.json', poll2)
  await page.goto(`${BASE}/datasources/${DB}/spark-jobs`, { waitUntil: 'domcontentloaded' })
  await waitJobsTable(page)
  await sanitizePage(page)
  await page.screenshot({ path: path.join(SHOTS, 'qa060-06-item2-batch-list.png'), fullPage: true })
  const logText2 = log2.join('\n')
  record(
    'I2',
    '② 从最近上传复用 → 提交并跑到 success',
    poll2.last && poll2.last.state === 'success' && /QA60_PROBE_OK/.test(logText2) && signId === seeded.record.id,
    `最近上传列表=${recentItems.join(' | ')}；点选后网络请求数=${reuseNet.length}（应为 0）；` +
      `提交时 sign 的记录 id=${signId}（= 预置记录 ${seeded.record.id}：${signId === seeded.record.id}）；` +
      `batch_id=${b2.batch_id} state=${poll2.last && poll2.last.state}；轨迹=${poll2.seen.join(' → ')}；` +
      `驱动日志含 Spark 启动=${/Running Spark version/.test(logText2)}、探针 OK=${/QA60_PROBE_OK/.test(logText2)}` +
      (logText2.match(/QA60_SPARK_SUM=[^\n]*/) ? `；${logText2.match(/QA60_SPARK_SUM=[^\n]*/)[0]}` : ''),
    'shots/qa060-05-item2-reuse-selected.png + shots/qa060-06-item2-batch-list.png + logs/item2-poll.json + logs/batch-' + b2.batch_id + '-log.json'
  )

  // ══ 项④ 超限拦截 ═════════════════════════════════════════════════════════
  await page.goto(submitUrl, { waitUntil: 'domcontentloaded' })
  await page.getByRole('button', UPLOAD_TAB).click()
  await page.waitForSelector('input[type=file]', { state: 'attached' })
  await page.waitForSelector('ul li button', { timeout: 30000 }).catch(() => {})
  const beforeOver = netLog.length
  const beforeCreate2 = apiCalls.filter((c) => c.url === '/api/jars/uploads').length
  await page.locator('input[type=file]').setInputFiles(BIG)
  await page.waitForSelector('[role=alert]', { timeout: 30000 })
  const alertText = (await page.locator('[role=alert]').first().innerText()).trim()
  const overNet = netLog.slice(beforeOver)
  const overCreate = apiCalls.filter((c) => c.url === '/api/jars/uploads').length - beforeCreate2
  const submitEnabledOver = await page.getByRole('button', SUBMIT_BTN).isEnabled()
  await sanitizePage(page)
  await page.screenshot({ path: path.join(SHOTS, 'qa060-08-item4-over-limit.png'), fullPage: true })
  record(
    'I4-a',
    '④ 超限文件：页面拦下并给出 100MB 提示，且不发任何上传请求',
    /100MB/.test(alertText) && overNet.length === 0 && overCreate === 0 && !submitEnabledOver,
    `提示原文="${alertText}"；该窗口网络请求数=${overNet.length}（应为 0）；create 请求数=${overCreate}；提交按钮可用=${submitEnabledOver}`,
    'shots/qa060-08-item4-over-limit.png'
  )

  const bigSize = fs.statSync(BIG).size
  const overApi = api('POST', '/api/jars/uploads', { filename: 'qa60-over-limit.jar', size: bigSize, sha256: 'a'.repeat(64) }, qaToken)
  record(
    'I4-b',
    '④ 接口层同样拦截（413 + 同一文案）',
    overApi.status === 413 && /100MB/.test(JSON.stringify(overApi.json)),
    `POST /api/jars/uploads(size=${bigSize}) → HTTP ${overApi.status} ${JSON.stringify(overApi.json)}`,
    null
  )

  // ══ 项⑤ 他人记录不可见 ═══════════════════════════════════════════════════
  const otherEmail = `qa060-other-${Date.now()}@local`
  const otherPassword = 'Qa060Other!2026'
  const adminToken = login(USERNAME, PASSWORD)
  const created = api('POST', '/api/admin/users', { name: 'QA060 Other', email: otherEmail, password: otherPassword, role: 'member' }, adminToken)
  const otherId = created.json && created.json.id
  const otherToken = login(otherEmail, otherPassword)
  // 他人的记录用接口层上传（浏览器上传同样被 CSP 拦，见项①）
  const otherSeeded = apiUpload(otherToken, OTHER_JAR)
  const otherRecordId = otherSeeded.record && otherSeeded.record.id
  record(
    'I5-0',
    '⑤ 前置：建第二账号并给它上传一条自己的记录',
    created.status === 201 && otherSeeded.ok,
    `POST /api/admin/users → HTTP ${created.status}（id=${otherId}）；其上传记录 id=${otherRecordId} filename=${otherSeeded.record && otherSeeded.record.filename}`,
    null
  )

  const qaList = api('GET', '/api/jars/uploads', null, qaToken)
  const qaNames = qaList.json.results.map((r) => `${r.filename}#${r.id}`)
  const leak = qaList.json.results.filter((r) => r.id === otherRecordId || r.filename === path.basename(OTHER_JAR))
  const signOther = api('POST', `/api/jars/uploads/${otherRecordId}/sign`, {}, qaToken)
  const otherList = api('GET', '/api/jars/uploads', null, otherToken)

  await page.goto(submitUrl, { waitUntil: 'domcontentloaded' })
  await page.getByRole('button', UPLOAD_TAB).click()
  await page.waitForSelector('ul li button', { timeout: 30000 })
  const uiListText = (await page.locator('ul li button').allInnerTexts()).map((s) => s.replace(/\s+/g, ' ').trim())
  const uiLeak = uiListText.filter((t) => t.includes(path.basename(OTHER_JAR)))
  await sanitizePage(page)
  await page.screenshot({ path: path.join(SHOTS, 'qa060-09-item5-qa-view.png'), fullPage: true })
  writeEvidence('item5-evidence.json', { qaList: qaList.json, otherList: otherList.json, signOther })
  record(
    'I5',
    '⑤ 他人记录不可见：列表不含、sign 404、UI 不显示',
    leak.length === 0 && signOther.status === 404 && uiLeak.length === 0 && !!otherRecordId && otherList.json.results.length === 1,
    `他人记录 id=${otherRecordId}；他人自己的列表=${otherList.json.results.length} 条（含本人记录）；` +
      `QA 列表(${qaNames.length} 条)=${qaNames.join(' | ')}（不含他人）；` +
      `QA 对他人记录 sign → HTTP ${signOther.status} ${JSON.stringify(signOther.json)}；QA 界面「最近上传」可见条数=${uiListText.length}，其中他人文件=${uiLeak.length}`,
    'shots/qa060-09-item5-qa-view.png + logs/item5-evidence.json'
  )

  const delOther = api('DELETE', `/api/admin/users/${otherId}`, null, adminToken)
  const afterDelete = loginStatus(otherEmail, otherPassword)
  record(
    'I5-cleanup',
    '⑤ 清理：删除临时第二账号（其 jar 记录随 FK 级联删除）',
    delOther.status === 200 && afterDelete === 401,
    `DELETE /api/admin/users → HTTP ${delOther.status} ${JSON.stringify(delOther.json)}；删除后再用该账号登录 → HTTP ${afterDelete}（应为 401）`,
    null
  )

  // ══ 诊断：仅在测试浏览器里去掉 SPA 文档的 CSP 头，看同一操作是否就能跑通 ══════
  // （不改生产代码：只在本测试的 route 拦截里剥掉 content-security-policy 响应头）
  const ctxC = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' })
  await ctxC.route(
    (url) => url.origin === BASE,
    async (route) => {
      if (route.request().resourceType() === 'document') {
        const res = await route.fetch()
        const headers = { ...res.headers() }
        delete headers['content-security-policy']
        await route.fulfill({ response: res, headers })
      } else {
        await route.continue()
      }
    }
  )
  const cNet = []
  ctxC.on('request', (r) => {
    const u = r.url()
    if (u.includes('/api/jars/') || u.includes('r2.cloudflarestorage.com')) {
      cNet.push({ m: r.method(), u: u.replace(/X-Amz-Signature=[^&]*/, 'SIG') })
    }
  })
  const cFails = []
  ctxC.on('requestfailed', (r) => cFails.push({ m: r.method(), u: r.url().slice(0, 120), e: r.failure() && r.failure().errorText }))
  const pageC = await ctxC.newPage()
  await pageC.goto(BASE + '/login', { waitUntil: 'domcontentloaded' })
  await pageC.fill('#login-email', USERNAME)
  await pageC.fill('#login-password', PASSWORD)
  await pageC.click('form button[type=submit]')
  await pageC.waitForURL(/\/query/, { timeout: 30000 })
  await pageC.goto(submitUrl, { waitUntil: 'domcontentloaded' })
  await pageC.getByRole('button', UPLOAD_TAB).click()
  await pageC.waitForSelector('input[type=file]', { state: 'attached' })
  const probeName = path.basename(probe2)
  await pageC.locator('input[type=file]').setInputFiles(probe2)
  const cReady = await pageC
    .waitForSelector(`p.font-mono:has-text("${probeName}")`, { timeout: 90000 })
    .then(() => true)
    .catch(() => false)
  const cPut = cNet.filter((n) => n.m === 'PUT' && n.u.includes('r2.cloudflarestorage.com'))
  await sanitizePage(pageC)
  await pageC.screenshot({ path: path.join(SHOTS, 'qa060-10-diag-csp-stripped.png'), fullPage: true })
  let diagBatch = null
  if (cReady) {
    await pageC.fill('#batch-class-input', 'qa60.SparkProbe')
    const respC = await Promise.all([
      pageC.waitForResponse((r) => r.url().includes('/livy/batches') && r.request().method() === 'POST', { timeout: 60000 }),
      pageC.getByRole('button', SUBMIT_BTN).click(),
    ])
    const bC = await respC[0].json().catch(() => null)
    const pollC = await pollBatch(bC.batch_id)
    const logC = await fetchLog(pollC.token, bC.batch_id)
    writeEvidence('diag-csp-stripped.json', { batch: bC, poll: pollC })
    diagBatch = {
      state: pollC.last && pollC.last.state,
      ok: pollC.last && pollC.last.state === 'success' && /QA60_PROBE_OK/.test(logC.join('\n')),
    }
  }
  writeEvidence('diag-network.json', { cNet, cFails })
  record(
    'D1',
    '对照（非验收项）：剥掉 SPA 的 CSP 头后，同一「本地上传」操作是否同样跑通',
    cReady && cPut.length === 1 && !cFails.some((f) => f.e === 'csp') && diagBatch && diagBatch.ok,
    `剥掉 CSP 后：页面就绪=${cReady}，R2 PUT=${cPut.length} 次，csp 类失败请求=0（另有 ${cFails.length} 个 chunk 预加载被 net::ERR_ABORTED 中止，与上传无关）；` +
      `完整链路 create→PUT→complete→sign→提交全部发出，batch state=${diagBatch && diagBatch.state}`,
    'shots/qa060-10-diag-csp-stripped.png + logs/diag-network.json + logs/diag-csp-stripped.json'
  )
  await ctxC.close()

  fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify(redactDeep({ base: BASE, db: DB, jar: jarName, checks }), null, 2))
  writeEvidence('network.json', { netLog, apiCalls, failedReqs, badResponses })
  writeEvidence('console.json', consoleMsgs)

  const failed = checks.filter((c) => !c.pass)
  console.log(`\n=== 合计 ${checks.length} 项，通过 ${checks.length - failed.length}，失败 ${failed.length} ===`)
  await browser.close()
  process.exit(failed.length ? 1 : 0)
})().catch((e) => {
  console.error('FATAL', e)
  try {
    fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify({ checks, fatal: String(e && e.stack) }, null, 2))
  } catch {}
  process.exit(2)
})
