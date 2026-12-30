import type { MiddlewareHandler } from 'hono'
import { r2Host } from '../lib/r2-presign'
import { matchesMount } from '../lib/spark-proxy-guard'
import { SPARK_MASTER_MOUNT, SPARK_WORKER_MOUNT } from '../lib/spark-worker-link'
import type { Env, Variables } from '../types'

// Secure whenever the app is configured for HTTPS *or* this request actually arrived over HTTPS,
// so a mistyped http:// APP_URL behind TLS cannot strip the refresh cookie's Secure flag or HSTS.
type SecureCtx = { env: Pick<Env, 'APP_URL'>; req: { url: string } }
export const isSecure = (c: SecureCtx) =>
  Boolean(c.env.APP_URL?.trim().startsWith('https')) || new URL(c.req.url).protocol === 'https:'

export const securityHeaders: MiddlewareHandler<{ Bindings: Env; Variables: Variables }> = async (c, next) => {
  await next()
  c.header('X-Content-Type-Options', 'nosniff')
  c.header('Referrer-Policy', 'strict-origin-when-cross-origin')
  c.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=()')
  if (
    matchesMount(c.req.path, '/spark-ui') ||
    matchesMount(c.req.path, '/spark-history') ||
    matchesMount(c.req.path, SPARK_WORKER_MOUNT) ||
    matchesMount(c.req.path, SPARK_MASTER_MOUNT)
  ) {
    c.header('X-Frame-Options', 'SAMEORIGIN')
    c.header(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data:; connect-src 'self'; frame-ancestors 'self'; base-uri 'self'; form-action 'self'"
    )
  } else {
    c.header('X-Frame-Options', 'DENY')
    // R2 直传/直拉（预签名 PUT/GET）是浏览器直连，SPA 的 connect-src 必须放行精确的账号级
    // R2 host（<accountId>.r2.cloudflarestorage.com）。最小权限：不用 *.r2.cloudflarestorage.com
    // 通配；R2 未配置时保持 'self'，与上传接口在该状态下 fail-closed 返回 503 的行为一致。
    const r2 = r2Host(c.env)
    const r2Source = r2 ? ` https://${r2}` : ''
    c.header(
      'Content-Security-Policy',
      `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'${r2Source}; frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'`
    )
  }
  if (isSecure(c)) {
    c.header('Strict-Transport-Security', 'max-age=63072000; includeSubDomains; preload')
  }
}
