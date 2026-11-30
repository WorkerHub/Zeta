import { describe, expect, it } from 'vitest'
import { rewriteSparkWorkerLink, rewriteSparkWorkerLinksInJson } from '../spark-worker-link'

describe('rewriteSparkWorkerLink', () => {
  it('rewrites the bare, http, https and protocol-relative Worker UI spellings', () => {
    expect(rewriteSparkWorkerLink('spark:8082/logPage/?appId=app-1&executorId=0&logType=stdout')).toBe(
      '/spark-worker/logPage/?appId=app-1&executorId=0&logType=stdout'
    )
    expect(rewriteSparkWorkerLink('http://spark:8082/logPage/?appId=app-1&executorId=0&logType=stderr')).toBe(
      '/spark-worker/logPage/?appId=app-1&executorId=0&logType=stderr'
    )
    expect(rewriteSparkWorkerLink('https://spark:8082/logPage/?appId=app-1')).toBe('/spark-worker/logPage/?appId=app-1')
    expect(rewriteSparkWorkerLink('//spark:8082/logPage/?appId=app-1')).toBe('/spark-worker/logPage/?appId=app-1')
  })

  it('leaves unrelated values untouched', () => {
    expect(rewriteSparkWorkerLink('https://spark.apache.org/docs')).toBeNull()
    expect(rewriteSparkWorkerLink('spark:80820/logPage/?appId=app-1')).toBeNull()
    expect(rewriteSparkWorkerLink('spark:8082oops')).toBeNull()
    expect(rewriteSparkWorkerLink('')).toBeNull()
    expect(rewriteSparkWorkerLink(undefined as unknown as string)).toBeNull()
  })
})

describe('rewriteSparkWorkerLinksInJson', () => {
  it('rewrites executorLogs links inside a real allexecutors-shaped payload without a JSON round-trip', () => {
    // Raw JSON text so the >2^53 integer stays byte-for-byte; a JSON round-trip would collapse it.
    const raw =
      '[{"id":"0","hostPort":"worker-0.internal:8082","totalInputBytes":9007199254740993,' +
      '"executorLogs":{"stdout":"http://spark:8082/logPage/?appId=app-1&executorId=0&logType=stdout",' +
      '"stderr":"spark:8082/logPage/?appId=app-1&executorId=0&logType=stderr"}}]'
    const rewritten = rewriteSparkWorkerLinksInJson(raw)
    expect(rewritten).toContain('/spark-worker/logPage/?appId=app-1&executorId=0&logType=stdout')
    expect(rewritten).toContain('/spark-worker/logPage/?appId=app-1&executorId=0&logType=stderr')
    expect(rewritten).not.toContain('spark:8082')
    // Non-string fields must survive byte-for-byte, including integers beyond 2^53.
    expect(rewritten).toContain('9007199254740993')
  })

  it('leaves similar host:port tokens and unrelated JSON alone', () => {
    const raw = '{"a":"spark:80820/logPage/?appId=app-1","b":"http://spark:80820/logPage","c":123}'
    expect(rewriteSparkWorkerLinksInJson(raw)).toBe(raw)
  })
})
