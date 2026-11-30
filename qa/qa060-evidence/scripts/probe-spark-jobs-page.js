#!/usr/bin/env node
// 探测 spark-jobs 页面渲染完成的可等待选择器（QA 辅助，不改动生产代码）
'use strict'
const path = require('node:path')
const os = require('node:os')
const { chromium } = require(path.join(process.env.QA060_PW_HOME || path.join(os.homedir(), '.qa-harness-zeta018'), 'node_modules', 'playwright'))

const BASE = 'https://zeta.pama.workers.dev'
const DB = 'ddda2673-29d0-4292-af9f-ea51c0e653c1'
const EXEC =
  '/Users/mapan/Library/Caches/ms-playwright/chromium-1255/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'

;(async () => {
  const browser = await chromium.launch({ executablePath: EXEC, headless: true, proxy: { server: process.env.https_proxy } })
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' })
  const page = await ctx.newPage()
  const apiHits = []
  page.on('response', (r) => {
    if (r.url().includes('/api/')) apiHits.push(r.status() + ' ' + r.url().replace(BASE, ''))
  })
  await page.goto(BASE + '/login', { waitUntil: 'domcontentloaded' })
  await page.fill('#login-email', process.env.ZETA_QA_USERNAME)
  await page.fill('#login-password', process.env.ZETA_QA_PASSWORD)
  await page.click('form button[type=submit]')
  await page.waitForURL(/\/query/, { timeout: 30000 })
  await page.goto(`${BASE}/datasources/${DB}/spark-jobs`, { waitUntil: 'domcontentloaded' })
  for (const s of [2000, 4000, 8000, 15000]) {
    await page.waitForTimeout(s === 2000 ? 2000 : s - 2000)
    const txt = (await page.locator('body').innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 300)
    console.log(`--- t=${s}ms body: ${txt}`)
  }
  console.log('--- api calls:')
  console.log(apiHits.join('\n'))
  const buttons = await page.locator('button').allInnerTexts()
  console.log('--- buttons:', JSON.stringify(buttons.map((b) => b.replace(/\s+/g, ' ').trim()).slice(0, 25)))
  const tables = await page.locator('table').count()
  const rows = await page.locator('tbody tr').count()
  console.log('--- tables:', tables, 'rows:', rows)
  await page.screenshot({ path: path.join(os.tmpdir(), 'qa060-probe-spark-jobs.png'), fullPage: true })
  await browser.close()
})().catch((e) => {
  console.error(e)
  process.exit(1)
})
