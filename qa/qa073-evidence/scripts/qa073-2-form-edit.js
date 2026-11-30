// QA #73 · script 2 — 验收项 3：瘦身后的新登记表单编辑现有 Spark 数据源并保存成功
// 步骤：/admin/databases → Apollo 行编辑 → 断言瘦身后的字段集合（全部留空=保持原值）→
//       描述加 QA 标记 → 保存 → 断言落库 → 再编辑还原描述 → 再保存 → 断言已还原。
// 只改描述，不动任何连接/令牌字段。
'use strict'

const { chromium } = require('playwright')
const { BASE, proxyConfig, uiLogin, apiCall, saveResult, shot, summarize, log } = require('./qa073-lib')

const EXPECTED_SPARK_FIELD_IDS = [
  'db-display-name',
  'db-description',
  'db-provider',
  'db-connection-url',
  'db-app-token',
  'db-spark-ui-url',
  'db-spark-jobs-url',
  'db-history-server-url',
  'db-worker-url',
  'db-master-url',
]

;(async () => {
  const steps = []
  const step = (name, ok, detail) => {
    steps.push({ name, ok, detail })
    log(`${ok ? 'PASS' : 'FAIL'}  ${name}  ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`)
  }
  const marker = `[QA073-${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}]`

  const browser = await chromium.launch({ headless: true, ...proxyConfig() })
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
  const page = await context.newPage()

  try {
    await uiLogin(page)

    // Role must be admin for the admin panel.
    const me = await apiCall(page, 'GET', '/api/profile/me')
    step('登录且为管理员', me.status === 200 && me.json?.role === 'admin', {
      email: me.json?.email,
      role: me.json?.role,
    })
    if (me.json?.role !== 'admin') throw new Error('QA 账户不是管理员，表单编辑项无法验收')

    // The Spark source under test.
    const dbs = await apiCall(page, 'GET', '/api/databases')
    const rows = (dbs.json && (dbs.json.databases || dbs.json)) || []
    const apollo = rows.find((d) => d.kind === 'spark')
    if (!apollo) throw new Error('找不到 Spark 数据源')
    const originalDescription = apollo.description ?? ''
    step('目标 Spark 数据源', true, { id: apollo.id, name: apollo.name, description: originalDescription })

    // ── Open the edit form ──
    await page.goto(`${BASE}/admin/databases`, { waitUntil: 'domcontentloaded' })
    const row = page.locator('tr', { hasText: apollo.name }).first()
    await row.waitFor({ timeout: 20000 })
    await row.locator('button:has(svg.lucide-pencil)').first().click()
    const card = page.locator('div.card', { has: page.locator('h2', { hasText: apollo.name }) }).first()
    await card.waitFor({ timeout: 20000 })
    step('打开 Apollo 编辑表单', true, 'card visible')

    // ── Slim form shape: exactly the expected field set, all blank ──
    const present = []
    const missing = []
    for (const id of EXPECTED_SPARK_FIELD_IDS) {
      const loc = page.locator(`#${id}`)
      if ((await loc.count()) === 1 && (await loc.isVisible())) present.push(id)
      else missing.push(id)
    }
    step('瘦身后 Spark 表单字段齐全', missing.length === 0, missing.length ? { missing } : { present })

    // Any other input id inside the form card would mean the old fat fields are still there.
    const cardInputIds = await card.locator('input, textarea, select').evaluateAll((els) =>
      els
        .map((e) => e.id || `(${e.tagName.toLowerCase()}[name=${e.getAttribute('name') || ''}])`)
        .filter((x) => x)
    )
    const unexpected = cardInputIds.filter((id) => !EXPECTED_SPARK_FIELD_IDS.includes(id))
    step('表单内无多余（旧胖）字段', unexpected.length === 0, unexpected.length ? { unexpected } : { count: cardInputIds.length })

    const values = {}
    for (const id of EXPECTED_SPARK_FIELD_IDS) {
      values[id] = await page.locator(`#${id}`).inputValue()
    }
    const nonBlank = Object.entries(values)
      .filter(([id, v]) => v !== '')
      .filter(([id]) => id !== 'db-display-name' && id !== 'db-description' && id !== 'db-provider')
    step(
      '编辑态连接/发布链接字段全部留空（留空=保持原值）',
      nonBlank.length === 0,
      nonBlank.length ? { nonBlank } : { blankFields: EXPECTED_SPARK_FIELD_IDS.length - 3 }
    )

    const placeholders = {}
    for (const id of ['db-connection-url', 'db-app-token', 'db-spark-ui-url', 'db-spark-jobs-url', 'db-history-server-url', 'db-worker-url', 'db-master-url']) {
      placeholders[id] = await page.locator(`#${id}`).getAttribute('placeholder')
    }
    step('留空提示文案存在', Object.values(placeholders).every((p) => !!p && p.length > 0), placeholders)

    const saveBtn = card.locator('button.btn-primary')
    const saveDisabledAtOpen = await saveBtn.isDisabled()
    step('未改动连接字段时可直接保存（无需重测连接）', saveDisabledAtOpen === false, { saveDisabledAtOpen })
    await shot(page, 'qa073-run2-form-open.png')

    // ── Save with a description marker ──
    const marked = `${originalDescription} ${marker}`.trim()
    await page.locator('#db-description').fill(marked)
    await saveBtn.click()
    await card.waitFor({ state: 'detached', timeout: 30000 }).catch(() => {})
    const afterMark = await apiCall(page, 'GET', '/api/databases')
    const markedRow = ((afterMark.json && (afterMark.json.databases || afterMark.json)) || []).find((d) => d.id === apollo.id)
    step('保存后描述已落库（含 QA 标记）', markedRow?.description === marked, {
      saved: markedRow?.description,
      expected: marked,
    })
    await shot(page, 'qa073-run2-after-save.png')

    // ── Restore ──
    const row2 = page.locator('tr', { hasText: apollo.name }).first()
    await row2.locator('button:has(svg.lucide-pencil)').first().click()
    const card2 = page.locator('div.card', { has: page.locator('h2', { hasText: apollo.name }) }).first()
    await card2.waitFor({ timeout: 20000 })
    const prefilled = await page.locator('#db-description').inputValue()
    step('再次编辑时描述回填为上次保存值', prefilled === marked, { prefilled })
    await page.locator('#db-description').fill(originalDescription)
    await card2.locator('button.btn-primary').click()
    await card2.waitFor({ state: 'detached', timeout: 30000 }).catch(() => {})
    const afterRestore = await apiCall(page, 'GET', '/api/databases')
    const restoredRow = ((afterRestore.json && (afterRestore.json.databases || afterRestore.json)) || []).find((d) => d.id === apollo.id)
    step('描述已还原为原值', restoredRow?.description === originalDescription, {
      restored: restoredRow?.description,
      original: originalDescription,
    })
    await shot(page, 'qa073-run2-restored.png')
  } catch (err) {
    step('fatal', false, String(err && err.stack ? err.stack : err))
    try {
      await shot(page, 'qa073-run2-fatal.png')
    } catch {}
  } finally {
    saveResult('results-form-edit.json', {
      script: 'qa073-2-form-edit.js',
      base: BASE,
      deployed: 'main@c40373b (Deploy #46401707719)',
      marker,
      steps,
      summary: summarize(steps),
    })
    await browser.close()
  }
})()
