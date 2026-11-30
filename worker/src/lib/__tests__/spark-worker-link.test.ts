import { describe, expect, it } from 'vitest'
import { rewriteSparkFixedHostLink, rewriteSparkFixedHostLinksInJson } from '../spark-worker-link'

describe('rewriteSparkFixedHostLink', () => {
  it('rewrites the bare, http, https and protocol-relative Worker UI spellings', () => {
    expect(rewriteSparkFixedHostLink('spark:8082/logPage/?appId=app-1&executorId=0&logType=stdout')).toBe(
      '/spark-worker/logPage/?appId=app-1&executorId=0&logType=stdout'
    )
    expect(rewriteSparkFixedHostLink('http://spark:8082/logPage/?appId=app-1&executorId=0&logType=stderr')).toBe(
      '/spark-worker/logPage/?appId=app-1&executorId=0&logType=stderr'
    )
    expect(rewriteSparkFixedHostLink('https://spark:8082/logPage/?appId=app-1')).toBe(
      '/spark-worker/logPage/?appId=app-1'
    )
    expect(rewriteSparkFixedHostLink('//spark:8082/logPage/?appId=app-1')).toBe('/spark-worker/logPage/?appId=app-1')
  })

  it('rewrites the fixed Master UI host into the /spark-master mount', () => {
    expect(rewriteSparkFixedHostLink('spark:8081/')).toBe('/spark-master/')
    expect(rewriteSparkFixedHostLink('http://spark:8081/app/')).toBe('/spark-master/app/')
    expect(rewriteSparkFixedHostLink('https://spark:8081/json/')).toBe('/spark-master/json/')
    expect(rewriteSparkFixedHostLink('//spark:8081/static/master.css')).toBe('/spark-master/static/master.css')
  })

  it('leaves unrelated values untouched', () => {
    expect(rewriteSparkFixedHostLink('https://spark.apache.org/docs')).toBeNull()
    expect(rewriteSparkFixedHostLink('spark:80820/logPage/?appId=app-1')).toBeNull()
    expect(rewriteSparkFixedHostLink('spark:80810/')).toBeNull()
    expect(rewriteSparkFixedHostLink('spark:8082oops')).toBeNull()
    expect(rewriteSparkFixedHostLink('')).toBeNull()
    expect(rewriteSparkFixedHostLink(undefined as unknown as string)).toBeNull()
  })
})

describe('rewriteSparkFixedHostLinksInJson', () => {
  it('rewrites executorLogs links inside a real allexecutors-shaped payload without a JSON round-trip', () => {
    // Raw JSON text so the >2^53 integer stays byte-for-byte; a JSON round-trip would collapse it.
    const raw =
      '[{"id":"0","hostPort":"worker-0.internal:8082","totalInputBytes":9007199254740993,' +
      '"executorLogs":{"stdout":"http://spark:8082/logPage/?appId=app-1&executorId=0&logType=stdout",' +
      '"stderr":"spark:8082/logPage/?appId=app-1&executorId=0&logType=stderr"}}]'
    const rewritten = rewriteSparkFixedHostLinksInJson(raw)
    expect(rewritten).toContain('/spark-worker/logPage/?appId=app-1&executorId=0&logType=stdout')
    expect(rewritten).toContain('/spark-worker/logPage/?appId=app-1&executorId=0&logType=stderr')
    expect(rewritten).not.toContain('spark:8082')
    // Non-string fields must survive byte-for-byte, including integers beyond 2^53.
    expect(rewritten).toContain('9007199254740993')
  })

  it('leaves similar host:port tokens and unrelated JSON alone', () => {
    const raw = '{"a":"spark:80820/logPage/?appId=app-1","b":"http://spark:80820/logPage","c":123}'
    expect(rewriteSparkFixedHostLinksInJson(raw)).toBe(raw)
  })

  it('rewrites both fixed hosts in the same JSON document', () => {
    const raw = '{"master":"spark:8081/","worker":"http://spark:8082/logPage/?appId=app-1"}'
    const rewritten = rewriteSparkFixedHostLinksInJson(raw)
    expect(rewritten).toContain('/spark-master/')
    expect(rewritten).toContain('/spark-worker/logPage/?appId=app-1')
    expect(rewritten).not.toContain('spark:8081')
    expect(rewritten).not.toContain('spark:8082')
  })
})
