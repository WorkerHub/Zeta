// ── Spark 作业 jar 本地上传：浏览器侧直传 R2 的纯逻辑 ──────────────────────────────
// 与 worker 的 /api/jars/* 契约配套：前端先算 SHA-256 做复用预检，未命中则对预签名
// PUT URL 直传（fetch 无上传进度，故用 XMLHttpRequest），完成后由 /uploads/complete 登记。

/** 单文件上限 100MB；前端拦截，文案与后端 413 一致。 */
export const MAX_JAR_BYTES = 100 * 1024 * 1024

/** 计算文件 SHA-256，返回 64 位小写 hex（匹配后端 validateSha256 的 /^[0-9a-f]{64}$/）。 */
export async function fileSha256(file: File): Promise<string> {
  const buf = await file.arrayBuffer()
  const digest = await crypto.subtle.digest('SHA-256', buf)
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

/** 对预签名 upload_url 发 PUT 直传；onProgress 回传 0-100 整数百分比，可选 signal 支持取消。 */
export function putToUploadUrl(
  url: string,
  file: File,
  onProgress: (percent: number) => void,
  signal?: AbortSignal
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Upload aborted', 'AbortError'))
      return
    }
    const xhr = new XMLHttpRequest()
    const onAbort = () => xhr.abort()
    signal?.addEventListener('abort', onAbort, { once: true })
    const cleanup = () => signal?.removeEventListener('abort', onAbort)

    xhr.open('PUT', url)
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(Math.round((e.loaded / e.total) * 100))
    }
    xhr.onload = () => {
      cleanup()
      if (xhr.status >= 200 && xhr.status < 300) resolve()
      else reject(new Error(`Upload failed (${xhr.status})`))
    }
    xhr.onerror = () => {
      cleanup()
      reject(new Error('Upload failed'))
    }
    xhr.onabort = () => {
      cleanup()
      reject(new DOMException('Upload aborted', 'AbortError'))
    }
    xhr.send(file)
  })
}
