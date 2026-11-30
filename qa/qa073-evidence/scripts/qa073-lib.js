// ── QA #73 shared helpers ────────────────────────────────────────────────────────────────────────
// Production live verification against the deployed build main@c40373b (Deploy run #46401707719,
// 2026-11-30 18:37 UTC+8). Credentials come from ZETA_QA_USERNAME / ZETA_QA_PASSWORD env vars and
// are never written to disk or to the evidence files.
'use strict'

const fs = require('fs')
const path = require('path')

const BASE = process.env.ZETA_QA_BASE_URL || 'https://zeta.pama.workers.dev'
const USER = process.env.ZETA_QA_USERNAME
const PASS = process.env.ZETA_QA_PASSWORD
const OUT_DIR = path.resolve(__dirname, '..')
const SHOTS_DIR = path.join(OUT_DIR, 'shots')

function proxyConfig() {
  const server = process.env.https_proxy || process.env.HTTPS_PROXY || process.env.http_proxy || process.env.HTTP_PROXY
  return server ? { proxy: { server } } : {}
}

function log(msg) {
  console.log(msg)
}

// ── Login through the production /login form ─────────────────────────────────────────────────────
async function uiLogin(page) {
  await page.goto(`${BASE}/login`, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('#login-email', { timeout: 30000 })
  await page.fill('#login-email', USER)
  await page.fill('#login-password', PASS)
  await Promise.all([
    page.waitForURL(/\/(query|admin)/, { timeout: 30000 }),
    page.click('button[type=submit]'),
  ])
  await page.waitForLoadState('networkidle')
  // The pre-login (unauthenticated) token cache entry is stale now.
  tokenCache.delete(page)
}

// The SPA keeps its access token in memory only; a fresh one is minted from the refresh cookie.
const tokenCache = new WeakMap()

async function apiToken(page, force = false) {
  if (!force && tokenCache.has(page)) return tokenCache.get(page)
  const token = await page.evaluate(async () => {
    const res = await fetch('/api/auth/refresh', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
    })
    if (!res.ok) return null
    const body = await res.json()
    return body.accessToken ?? null
  })
  tokenCache.set(page, token)
  return token
}

// ── Authenticated API call from the page context (same shape as the SPA's apiFetch) ──────────────
async function apiCall(page, method, path, body) {
  const doCall = async (token) =>
    page.evaluate(
      async ({ method, path, body, token }) => {
        const headers = { 'Content-Type': 'application/json' }
        if (token) headers.Authorization = `Bearer ${token}`
        const res = await fetch(path, {
          method,
          credentials: 'include',
          headers,
          ...(body ? { body: JSON.stringify(body) } : {}),
        })
        const text = await res.text()
        let json = null
        try {
          json = JSON.parse(text)
        } catch {}
        return { status: res.status, json, text: json ? undefined : text.slice(0, 400) }
      },
      { method, path, body, token }
    )

  let token = await apiToken(page)
  let res = await doCall(token)
  // One forced refresh + retry when the cached access token expired.
  if (res.status === 401 && token) {
    token = await apiToken(page, true)
    res = await doCall(token)
  }
  return res
}

// ── Mounts as plain requests inside the page context (cookies ride along) ────────────────────────
async function mountGet(page, path) {
  // A relative fetch needs a document origin: land on the site first (unauthenticated is fine).
  if (!page.url().startsWith(BASE)) {
    await page.goto(`${BASE}/login`, { waitUntil: 'domcontentloaded' })
  }
  return page.evaluate(async (path) => {
    const res = await fetch(path, { credentials: 'include' })
    const text = await res.text()
    const titleMatch = text.match(/<title[^>]*>([^<]*)<\/title>/i)
    return {
      status: res.status,
      contentType: res.headers.get('content-type') || '',
      title: titleMatch ? titleMatch[1] : null,
      bodyLength: text.length,
      body: text,
    }
  }, path)
}

// Distinct absolute origins referenced by href/src attributes in an HTML document.
function collectExternalRefs(html) {
  const origins = new Set()
  const re = /(?:href|src)\s*=\s*(["'])(.*?)\1/gi
  let m
  while ((m = re.exec(html))) {
    const v = m[2]
    const abs = v.match(/^https?:\/\/([^/]+)/i)
    if (abs) origins.add(abs[1])
  }
  return [...origins]
}

function countOccurrences(haystack, needle) {
  if (!needle) return 0
  return haystack.split(needle).length - 1
}

function saveResult(name, data) {
  fs.mkdirSync(OUT_DIR, { recursive: true })
  fs.writeFileSync(path.join(OUT_DIR, name), JSON.stringify(data, null, 2))
}

async function shot(page, name) {
  fs.mkdirSync(SHOTS_DIR, { recursive: true })
  await page.screenshot({ path: path.join(SHOTS_DIR, name), fullPage: false })
}

function summarize(steps) {
  const pass = steps.filter((s) => s.ok).length
  return { total: steps.length, pass, fail: steps.length - pass }
}

// ── Wait for the Spark machine to leave its upstream cooldown ───────────────────────────────────
// The Spark machine (query service, Livy, master/worker UIs) sits behind an upstream rate limiter
// that answers 409 machine_cooldown / 500 spark_transport while it cools down. This polls the
// read-only probe until the machine answers, so a cooldown is not mistaken for a product defect.
async function waitForSparkMachine(page, databaseId, { maxWaitMs = 15 * 60 * 1000, intervalMs = 30000 } = {}) {
  const started = Date.now()
  let attempts = 0
  let last = null
  while (Date.now() - started < maxWaitMs) {
    attempts++
    const res = await apiCall(page, 'POST', '/api/query/probe', { databaseId })
    last = { status: res.status, body: res.json ?? res.text }
    if (res.status === 200) {
      return { ok: true, attempts, waitedMs: Date.now() - started, last }
    }
    const retryAfter = Number(last.body?.error?.retryAfterSeconds ?? 0)
    const body = JSON.stringify(last.body).slice(0, 300)
    log(`      Spark machine probe #${attempts}: status=${res.status} ${body}`)
    if (res.status !== 500 && res.status !== 409 && res.status !== 502) {
      // A non-transport failure (bad credentials, permission) will not fix itself by waiting.
      return { ok: false, attempts, waitedMs: Date.now() - started, last, fatal: true }
    }
    await page.waitForTimeout(retryAfter ? Math.min(retryAfter * 1000 + 5000, intervalMs * 2) : intervalMs)
  }
  return { ok: false, attempts, waitedMs: Date.now() - started, last, timedOut: true }
}

module.exports = {
  BASE,
  USER,
  PASS,
  OUT_DIR,
  SHOTS_DIR,
  proxyConfig,
  log,
  uiLogin,
  apiToken,
  apiCall,
  mountGet,
  waitForSparkMachine,
  collectExternalRefs,
  countOccurrences,
  saveResult,
  shot,
  summarize,
}
