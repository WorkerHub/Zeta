// QA042 复测（#41 修复后）：真实代码面（Query 页 CodeMirror 编辑器）等宽 rendered font = JetBrains Mono（isCustomFont:true）
//   ② 控制台无 CSP 回归（connect-src / font-src 报错 = 0）
//   ③ 字体仍同源 /assets/* 加载、无 data:、无 Google 域名请求
// 依赖：ZETA_QA_USERNAME / ZETA_QA_PASSWORD 项目级 secret 注入本 shell；走生产登录流拿会话（可重跑，非一次性令牌）。
// 承接 #39 phase2 v1 测量教训（Courier 判定）与 phase2b 设计（未及运行）：
//   1) 测量前显式 await document.fonts.ready + JetBrains Mono face 终态轮询（loaded/error），排除 font-display:swap 回退窗口伪象；
//   2) 每次测量前重新 DOM.getDocument（防跨 React/CodeMirror DOM 变更的陈旧节点）；
//   3) 字体请求补 requestfinished（body 完成证据）；
//   4) 测量首行 + 前 5 条 .cm-line 逐条留证；另留 .cm-editor / .cm-scroller computed fontFamily（#41 修复规则生效证据）。
// 范围仅三点（本单口径），不做全量回归：只进 Query 页看编辑器与字体，不跑查询。凭据不落盘、输出脱敏。
const path = require('node:path')
const fs = require('node:fs')
const os = require('node:os')
const { chromium } = require(
  path.join(process.env.QA042_PW_HOME || path.join(os.homedir(), '.qa-harness-zeta018'), 'node_modules', 'playwright')
)

const BASE = process.env.QA042_BASE || 'https://zeta.pama.workers.dev'
const USERNAME = process.env.ZETA_QA_USERNAME
const PASSWORD = process.env.ZETA_QA_PASSWORD
const OUT = process.env.QA042_OUT || path.join(__dirname, '..')
const EXEC =
  '/Users/mapan/Library/Caches/ms-playwright/chromium-1255/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'
const redact = (s) => {
  let out = String(s)
  if (USERNAME) out = out.replace(new RegExp(USERNAME.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'), '<redacted-user>')
  if (PASSWORD) out = out.replace(new RegExp(PASSWORD.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'), '<redacted-pass>')
  return out
}

if (!USERNAME || !PASSWORD) {
  console.error('FATAL: ZETA_QA_USERNAME / ZETA_QA_PASSWORD not set（secret 不可见）')
  process.exit(1)
}

const checks = []
function record(id, name, pass, detail) {
  checks.push({ id, name, pass: !!pass, detail: redact(String(detail || '')).slice(0, 3000) })
  console.log(`${pass ? 'PASS' : 'FAIL'} ${id} ${name}${detail ? ' — ' + redact(String(detail)).slice(0, 300) : ''}`)
}

;(async () => {
  fs.mkdirSync(path.join(OUT, 'shots'), { recursive: true })
  const browser = await chromium.launch({ executablePath: EXEC })
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })

  // ── 网络监听（context 级，含 SW 请求；font 请求补 body 完成事件） ──
  const net = []
  const fontFinished = []
  const apiResponses = []
  const requestfailed = []
  context.on('request', (req) => {
    const u = req.url()
    if (u.startsWith('data:')) {
      net.push({ via: req.serviceWorker() ? 'sw' : 'page', url: '<data: uri>', rtype: req.resourceType(), isdata: true })
      return
    }
    net.push({ via: req.serviceWorker() ? 'sw' : 'page', url: u, rtype: req.resourceType() })
  })
  context.on('response', (res) => {
    const u = res.url()
    if (/\/api\//.test(u)) apiResponses.push({ url: u.replace(BASE, ''), status: res.status() })
    if (res.request().resourceType() === 'font' || /\.(woff2?)(\?|$)/.test(u) || /googleapis|gstatic/.test(u)) {
      net.push({
        via: res.request().serviceWorker() ? 'sw' : 'page',
        url: u,
        rtype: res.request().resourceType(),
        status: res.status(),
        ctype: (res.headers()['content-type'] || '').split(';')[0],
      })
    }
  })
  context.on('requestfinished', (req) => {
    if (req.resourceType() === 'font' || /\.(woff2?)(\?|$)/.test(req.url())) fontFinished.push(req.url().replace(BASE, ''))
  })
  context.on('requestfailed', (req) => {
    requestfailed.push({ via: req.serviceWorker() ? 'sw' : 'page', url: req.url(), rtype: req.resourceType(), failure: req.failure() && req.failure().errorText })
  })

  // ── 双上下文控制台捕获（browser CDP flatten：page + service_worker） ──
  const consoleAll = []
  const targetNames = new Map()
  const bcdp = await browser.newBrowserCDPSession()
  bcdp.on('Target.attachedToTarget', async (ev) => {
    const { sessionId, targetInfo } = ev.params || ev
    targetNames.set(sessionId, targetInfo.type === 'service_worker' ? `sw:${targetInfo.url}` : targetInfo.type)
    for (const m of ['Runtime.enable', 'Log.enable', 'Page.enable']) await bcdp.send(m, {}, { sessionId }).catch(() => {})
  })
  const pushConsole = (sessionId, text) => consoleAll.push({ target: targetNames.get(sessionId) || 'unknown', text: redact(String(text)).slice(0, 600) })
  bcdp.on('Runtime.consoleAPICalled', (ev) => {
    const p = ev.params || ev
    if (p.type === 'error' || p.type === 'warning') {
      const parts = (p.args || []).map((a) => (a.value !== undefined ? String(a.value) : a.description || '')).filter(Boolean)
      pushConsole(p.sessionId, `[console.${p.type}] ` + parts.join(' '))
    }
  })
  bcdp.on('Runtime.exceptionThrown', (ev) => {
    const p = ev.params || ev
    const d = p.exceptionDetails || {}
    pushConsole(p.sessionId, `[exception] ${d.text || ''} ${d.exception && d.exception.description ? d.exception.description : ''}`)
  })
  bcdp.on('Log.entryAdded', (ev) => {
    const p = ev.params || ev
    const e = p.entry || {}
    if (e.level === 'error' || e.level === 'warning') pushConsole(p.sessionId, `[${e.source}] ${e.text || ''} ${e.url || ''}`)
  })

  const page = await context.newPage()
  page.on('console', (m) => {
    if (m.type() === 'error' || m.type() === 'warning') consoleAll.push({ target: 'page(playwright)', text: redact(`${m.type()}: ${m.text() || ''}`).slice(0, 600) })
  })
  page.on('pageerror', (e) => consoleAll.push({ target: 'page(playwright)', text: redact(`pageerror: ${String(e)}`).slice(0, 600) }))
  const shot = (n) => page.screenshot({ path: path.join(OUT, 'shots', `qa042-${n}.png`) }).catch(() => {})
  const t = (ms) => new Promise((r) => setTimeout(r, ms))

  // ── 登录流：/login 表单提交（QA 账户，可重跑） ──
  let loginApiStatus = null
  context.on('response', (res) => {
    if (res.url().includes('/api/auth/login') && res.request().method() === 'POST' && loginApiStatus === null) loginApiStatus = res.status()
  })
  await page.goto(BASE + '/login', { waitUntil: 'networkidle', timeout: 45000 })
  await shot('login-page') // 填凭据前截图（凭据不入证据图）
  await page.fill('#login-email', USERNAME)
  await page.fill('#login-password', PASSWORD)
  await page.click('button[type="submit"]')
  // 等登录成功跳转（成功→/query；失败→留在 /login 且表单出现错误文案；2FA→留在 /login 出现验证码输入）
  try {
    await page.waitForURL(/\/query/, { timeout: 20000 })
  } catch {}
  const afterLoginUrl = page.url()
  const loginErr = await page
    .evaluate(() => {
      const el = document.querySelector('[role="alert"], .text-red, .text-error, [class*="error"]')
      return el && el.textContent ? el.textContent.trim().slice(0, 120) : null
    })
    .catch(() => null)
  await t(2000)
  if (!/\/query/.test(afterLoginUrl)) await page.goto(BASE + '/query', { waitUntil: 'networkidle', timeout: 45000 })
  await t(3000)
  await shot('query-landing')

  // ── 等 CodeMirror 编辑器出现 ──
  let editorOk = true
  try {
    await page.waitForSelector('.cm-content', { state: 'visible', timeout: 20000 })
  } catch {
    editorOk = false
  }
  // 空编辑器无字形会导致 CDP rendered fonts 为空：仅当无文本时键入最小内容（不运行查询，仅触发自动保存的 notebook 编辑）
  let typedToFill = false
  if (editorOk) {
    const hasText = await page
      .evaluate(() => {
        const c = document.querySelector('.cm-content')
        return c ? (c.textContent || '').trim().length > 0 : false
      })
      .catch(() => false)
    if (!hasText) {
      await page.focus('.cm-content').catch(() => {})
      await page.keyboard.type('SELECT 1', { delay: 20 }).catch(() => {})
      typedToFill = true
      await t(500)
    }
  }
  await shot('query-editor')

  // ── 等字体终态（#39 v1 教训：swap 窗口/加载未完成时 CDP 如实报 fallback） ──
  // 1) 显式 await document.fonts.ready（本单规格口径）
  const fontsReady = await page.evaluate(async () => {
    await document.fonts.ready
    // 双 rAF：确保加载完成后的重排/重绘已经发生
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
    return true
  }).catch(() => false)
  // 2) JetBrains Mono face 终态轮询：无悬挂 loading 即终态（unloaded = 未命中子集的正常终态，
  //    浏览器只为被渲染文本用到的 face 发起加载，要求全部 loaded 是不可达的过严条件）
  const faceTimeline = []
  let faceTerminal = null
  for (let i = 0; i < 30; i++) {
    const st = await page.evaluate(() =>
      [...document.fonts].filter((f) => /JetBrains/.test(f.family)).map((f) => `${f.family}/${f.weight}/${f.style}:${f.status}`)
    ).catch(() => ['<eval-error>'])
    faceTimeline.push({ t: Date.now(), states: st })
    if (st.length && !st.some((s) => /:loading$/.test(s))) { faceTerminal = st; break }
    await t(500)
  }
  console.log(`fonts.ready=${fontsReady}; face 终态: ${JSON.stringify(faceTerminal || faceTimeline[faceTimeline.length - 1].states)}`)

  // ── CDP 渲染字体（= DevTools Computed→Rendered Fonts） ──
  const cdp = await context.newCDPSession(page)
  await cdp.send('DOM.enable').catch(() => {})
  await cdp.send('CSS.enable').catch(() => {})
  // 每次测量前重新 getDocument（v1 教训：跨 DOM 变更的陈旧 root 可能取到 detach 节点的旧布局）
  async function renderedFontsAllLines(selector, maxNodes) {
    const { root } = await cdp.send('DOM.getDocument', { depth: -1 }).catch(() => ({ root: null }))
    if (!root) return { found: false, err: 'no-root' }
    const q = await cdp
      .send('DOM.querySelectorAll', { nodeId: root.nodeId, selector })
      .catch(() => null)
    if (!q || !q.nodeIds || !q.nodeIds.length) return { found: false }
    const nodes = []
    for (const nodeId of q.nodeIds.slice(0, maxNodes || 5)) {
      const { fonts } = await cdp.send('CSS.getPlatformFontsForNode', { nodeId }).catch((e) => ({ fonts: null, err: String(e) }))
      nodes.push(fonts)
    }
    return { found: true, count: q.nodeIds.length, nodes }
  }
  // tag+文档序索引精确定位（tag-only 选择器会命中首个同类元素，可能不可见/无字形）
  async function renderedFontsAt(tag, idx) {
    const { root } = await cdp.send('DOM.getDocument', { depth: -1 }).catch(() => ({ root: null }))
    if (!root) return { found: false, err: 'no-root' }
    const q = await cdp
      .send('DOM.querySelectorAll', { nodeId: root.nodeId, selector: tag })
      .catch(() => null)
    if (!q || !q.nodeIds || q.nodeIds[idx] === undefined) return { found: false }
    const { fonts } = await cdp.send('CSS.getPlatformFontsForNode', { nodeId: q.nodeIds[idx] }).catch((e) => ({ fonts: null, err: String(e) }))
    return { found: true, fonts }
  }
  // 修复规则生效证据：.cm-editor 与 .cm-scroller 的 computed fontFamily
  const computedFam = editorOk
    ? await page
        .evaluate(() => ({
          editor: (document.querySelector('.cm-editor') && getComputedStyle(document.querySelector('.cm-editor')).fontFamily) || null,
          scroller: (document.querySelector('.cm-editor .cm-scroller') && getComputedStyle(document.querySelector('.cm-editor .cm-scroller')).fontFamily) || null,
          line: (document.querySelector('.cm-content .cm-line') && getComputedStyle(document.querySelector('.cm-content .cm-line')).fontFamily) || null,
        }))
        .catch(() => null)
    : null

  // 正文（sans）观测量：实际含文字且 computed family 非 mono 的元素（范围外观察，不定级）
  const sansSel = await page.evaluate(() => {
    const cands = []
    for (const el of document.querySelectorAll('h1, h2, button, a, span, p, div')) {
      if (el.offsetParent === null) continue
      const hasOwn = el.childNodes && [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim())
      if (hasOwn && el.textContent.trim().length > 2) {
        const r = el.getBoundingClientRect()
        if (r.width > 0 && r.height > 0) {
          const fam = getComputedStyle(el).fontFamily || ''
          if (!/JetBrains|mono/i.test(fam))
            cands.push({ tag: el.tagName, ti: [...document.querySelectorAll(el.tagName)].indexOf(el), text: el.textContent.trim().slice(0, 24), fam })
          if (cands.length >= 5) break
        }
      }
    }
    return cands
  }).catch(() => [])
  let sansRendered = null
  for (const c of sansSel) {
    const res = await renderedFontsAt(c.tag.toLowerCase(), c.ti).catch(() => ({ found: false }))
    if (res.found && res.fonts && res.fonts.length) { sansRendered = { pick: c, ...res }; break }
  }

  // 等宽主面：CodeMirror 编辑器内容行——首行 + 前 5 行逐条测量，带重试（防陈旧节点/swap 时序伪象）
  let editorLines = null
  let editorAttempts = []
  if (editorOk) {
    for (let i = 0; i < 4; i++) {
      const res = await renderedFontsAllLines('.cm-content .cm-line', 5).catch((e) => ({ found: false, err: String(e) }))
      editorAttempts.push({ found: res.found, first: res.nodes && res.nodes[0] })
      editorLines = res
      const got =
        res.found &&
        res.nodes &&
        res.nodes.some((fonts) => fonts && fonts.some((f) => /JetBrains/i.test(f.familyName) && f.isCustomFont))
      if (got) break
      await t(800)
    }
  }

  // 等宽第二面（范围外观察）：Query 页可见的 font-mono 元素，如有
  const monoEls = await page.evaluate(() => {
    const out = []
    for (const el of document.querySelectorAll('[class*="font-mono"]')) {
      if (el.offsetParent === null || !el.textContent.trim()) continue
      const r = el.getBoundingClientRect()
      if (r.width > 0 && r.height > 0)
        out.push({ tag: el.tagName, ti: [...document.querySelectorAll(el.tagName)].indexOf(el), cls: (el.className || '').toString().slice(0, 60), text: el.textContent.trim().slice(0, 40) })
      if (out.length >= 3) break
    }
    return out
  }).catch(() => [])
  let monoElFonts = null
  if (monoEls.length) {
    const { root } = await cdp.send('DOM.getDocument', { depth: -1 }).catch(() => ({ root: null }))
    if (root) {
      const q = await cdp
        .send('DOM.querySelectorAll', { nodeId: root.nodeId, selector: monoEls[0].tag.toLowerCase() })
        .catch(() => null)
      if (q && q.nodeIds && q.nodeIds[monoEls[0].ti] !== undefined) {
        const { fonts } = await cdp.send('CSS.getPlatformFontsForNode', { nodeId: q.nodeIds[monoEls[0].ti] }).catch((e) => ({ fonts: null, err: String(e) }))
        monoElFonts = fonts
      }
    }
  }

  // ── SW 状态（复用 #39 口径） ──
  const swState = await page.evaluate(async () => {
    await navigator.serviceWorker.ready.catch(() => {})
    const regs = await navigator.serviceWorker.getRegistrations()
    return regs.map((r) => ({ scope: r.scope, active: r.active ? { scriptURL: r.active.scriptURL, state: r.active.state } : null }))
  }).catch((e) => [{ error: String(e) }])

  // document.fonts 终态留证（含 Inter）
  const fontFaceStates = await page.evaluate(() =>
    [...document.fonts].map((f) => `${f.family}/${f.weight}/${f.style}:${f.status}`)
  ).catch(() => [])

  await shot('query-final')
  const finalUrl = page.url()
  await browser.close()

  // ── 判定 ──
  const classify = (text) => {
    if (/Refused to (load|connect|execute)|violates the following Content Security Policy/i.test(text)) {
      if (/font-src/i.test(text)) return 'csp-font-src'
      if (/connect-src/i.test(text)) return 'csp-connect-src'
      if (/script-src/i.test(text)) return /__CF\$cv\$params|challenges\.cloudflare\.com|cdn-cgi/i.test(text) ? 'csp-script-src-cf-expected' : 'csp-script-src-other'
      return 'csp-other'
    }
    if (/Failed to load resource.*status of 40[13]/.test(text)) return 'expected-401-403-probe'
    if (/error|failed/i.test(text)) return 'other-error'
    return 'other'
  }
  const consoleBuckets = {}
  for (const c of consoleAll) {
    const b = classify(c.text)
    ;(consoleBuckets[b] = consoleBuckets[b] || []).push({ target: c.target, text: c.text })
  }
  const fontReqs = net.filter((n) => n.rtype === 'font' && n.status !== undefined)
  const googleReqs = net.filter((n) => /fonts\.googleapis\.com|fonts\.gstatic\.com/.test(n.url || ''))
  const dataFontReqs = net.filter((n) => n.isdata && /font/.test(n.rtype || 'font'))
  const sameOriginOk = fontReqs.length > 0 && fontReqs.every((n) => new URL(n.url).origin === BASE && new URL(n.url).pathname.startsWith('/assets/'))
  const fontStatusOk = fontReqs.every((n) => n.status === 200 || n.status === 304)

  // ① 编辑器 .cm-line 渲染字体 = JetBrains Mono（isCustomFont:true）
  const lineFontsOk =
    editorLines &&
    editorLines.found &&
    editorLines.nodes &&
    editorLines.nodes.some((fonts) => fonts && fonts.some((f) => /JetBrains/i.test(f.familyName) && f.isCustomFont))

  record('QA042-login-ok', 'QA 账户登录成功并到达 Query 页（前置条件）', loginApiStatus === 200 && /\/query/.test(finalUrl) && editorOk,
    `login api=${loginApiStatus}; 落地=${afterLoginUrl}; 最终=${finalUrl}; 编辑器可见=${editorOk}; 空编辑器补字=${typedToFill}; 表单错误=${loginErr || '无'}`)
  record('QA042-editor-font-jetbrains', '① 代码面(CodeMirror .cm-line)渲染字体为 JetBrains Mono（CDP rendered fonts, isCustomFont:true）', lineFontsOk,
    `lines=${JSON.stringify(editorLines)}; attempts=${JSON.stringify(editorAttempts)}; computed=${JSON.stringify(computedFam)}; face 终态=${JSON.stringify(faceTerminal)}`)
  record('QA042-csp-connect-src', '②a 控制台(含SW上下文)无 connect-src CSP 报错', (consoleBuckets['csp-connect-src'] || []).length === 0,
    `connect-src 类=${(consoleBuckets['csp-connect-src'] || []).length}; 全部 console=${consoleAll.length}`)
  record('QA042-csp-font-src', '②b 控制台(含SW上下文)无 font-src CSP 报错（含 data: 字体拦截）', (consoleBuckets['csp-font-src'] || []).length === 0,
    `font-src 类=${(consoleBuckets['csp-font-src'] || []).length}`)
  record('QA042-net-font-same-origin', '③a 全部字体请求同源 /assets/* 且加载成功(200/304)，body 完成', sameOriginOk && fontStatusOk && fontFinished.length > 0,
    `字体请求(响应)=${JSON.stringify(fontReqs.map((n) => ({ u: n.url.replace(BASE, ''), s: n.status, t: n.ctype })))}; body完成=${JSON.stringify(fontFinished)}`)
  record('QA042-net-no-google-fonts', '③b 0 次 fonts.googleapis.com / fonts.gstatic.com 请求（页面+SW）', googleReqs.length === 0,
    `命中=${googleReqs.length} ${JSON.stringify(googleReqs.slice(0, 5))}`)
  record('QA042-net-no-data-font', '③c 无 data: 字体请求、无 data: font 拦截', dataFontReqs.length === 0 && (consoleBuckets['csp-font-src'] || []).length === 0,
    `data: 请求=${dataFontReqs.length}`)
  record('QA042-face-terminal', '支撑：JetBrains Mono face 无悬挂 loading（unloaded 为未命中子集的正常终态）且被用 face 已 loaded', !!faceTerminal && !faceTerminal.some((s) => /:loading$/.test(s)) && faceTerminal.some((s) => /:loaded$/.test(s)),
    `终态=${JSON.stringify(faceTerminal || '超时未终态')}; fonts.ready=${fontsReady}`)
  record('QA042-no-unexpected-console', '支撑：除 CF challenge 与 401-403 探测（均预期）外无其他 console error/warning', (consoleBuckets['other-error'] || []).length === 0,
    `buckets=${JSON.stringify(Object.fromEntries(Object.entries(consoleBuckets).map(([k, v]) => [k, v.length])))}; detail=${JSON.stringify(consoleAll).slice(0, 1800)}`)

  const result = {
    todo: '42',
    phase: 'retest-after-41',
    base: BASE,
    started_at: new Date().toISOString(),
    login_api_status: loginApiStatus,
    after_login_url: afterLoginUrl,
    final_url: finalUrl,
    login_form_error: loginErr,
    typed_to_fill: typedToFill,
    checks,
    computedFontFamily: computedFam,
    editorLines: editorLines,
    monoSecondSurface: { els: monoEls, fonts: monoElFonts },
    sansObservation: sansRendered,
    consoleAll,
    consoleBuckets: Object.fromEntries(Object.entries(consoleBuckets).map(([k, v]) => [k, v.length])),
    fontRequests: fontReqs,
    fontBodyFinished: fontFinished,
    fontFaceStates,
    faceTimeline: faceTerminal ? null : faceTimeline,
    googleRequests: googleReqs,
    apiResponses: apiResponses.map((a) => ({ ...a })),
    requestfailed,
    swState,
  }
  fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify(result, null, 2))
  const fails = checks.filter((c) => !c.pass)
  console.log(`\n== QA042 复测完成：${checks.length - fails.length}/${checks.length} PASS ==`)
  if (fails.length) {
    console.log('FAIL 项: ' + fails.map((f) => f.id).join(', '))
    process.exitCode = 1
  }
})().catch((e) => {
  console.error('FATAL', redact(String(e && e.message || e)))
  process.exit(2)
})