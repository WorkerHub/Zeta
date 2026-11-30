#!/usr/bin/env node
// 调试：只跑「选文件 → 上传」一段，把网络、控制台、页面文案全部打出来。
'use strict'
const path = require('node:path')
const fs = require('node:fs')
const os = require('node:os')
const { chromium } = require(path.join(process.env.QA060_PW_HOME || path.join(os.homedir(), '.qa-harness-zeta018'), 'node_modules', 'playwright'))

const BASE = 'https://zeta.pama.workers.dev'
const DB = 'ddda2673-29d0-4292-af9f-ea51c0e653c1'
const JAR = process.env.QA060_JAR
const EXEC =
  '/Users/mapan/Library/Caches/ms-playwright/chromium-1255/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'

;(async () => {
  const proxy = process.env.https_proxy
  const browser = await chromium.launch({ executablePath: EXEC, headless: true, proxy: proxy ? { server: proxy } : undefined })
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' })
  const net = []
  ctx.on('request', (r) => net.push({ m: r.method(), u: r.url().replace(/X-Amz-Signature=[^&]*/, 'SIG') }))
  ctx.on('response', async (r) => {
    if (r.url().includes('/api/jars') || r.url().includes('r2.cloudflarestorage.com')) {
      let b = ''
      try {
        b = JSON.stringify(await r.json()).slice(0, 300)
      } catch {
        b = '<non-json>'
      }
      net.push({ m: 'RESP ' + r.status(), u: r.url().replace(/X-Amz-Signature=[^&]*/, 'SIG'), body: b })
    }
  })
  ctx.on('requestfailed', (r) => net.push({ m: 'FAILED ' + (r.failure() && r.failure().errorText), u: r.url().slice(0, 160) }))
  const logs = []
  ctx.on('console', (m) => logs.push(m.type() + ': ' + m.text()))
  ctx.on('weberror', (e) => logs.push('weberror: ' + String(e.error()).slice(0, 300)))

  const page = await ctx.newPage()
  await page.goto(BASE + '/login', { waitUntil: 'domcontentloaded' })
  await page.fill('#login-email', process.env.ZETA_QA_USERNAME)
  await page.fill('#login-password', process.env.ZETA_QA_PASSWORD)
  await page.click('form button[type=submit]')
  await page.waitForURL(/\/query/, { timeout: 30000 })
  await page.goto(`${BASE}/datasources/${DB}/spark-jobs/new`, { waitUntil: 'domcontentloaded' })
  await page.getByRole('button', { name: /本地上传|Upload/ }).click()
  await page.waitForSelector('input[type=file]', { state: 'attached' })
  await page.locator('input[type=file]').setInputFiles(JAR)
  await new Promise((r) => setTimeout(r, 20000))
  console.log('--- page text ---')
  console.log((await page.locator('body').innerText()).slice(0, 2500))
  console.log('--- network (jars/r2 only) ---')
  for (const n of net.filter((n) => n.u.includes('/api/jars') || n.u.includes('r2.cloudflarestorage.com'))) console.log(JSON.stringify(n))
  console.log('--- console ---')
  for (const l of logs.slice(0, 40)) console.log(l)
  await page.screenshot({ path: path.join(os.tmpdir(), 'qa60-debug-upload.png'), fullPage: true })
  await browser.close()
})()
