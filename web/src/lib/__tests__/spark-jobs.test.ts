import { describe, expect, it } from 'vitest'
import {
  EXECUTOR_MEMORY_LIMIT,
  historyServerAppUrl,
  parseCsvList,
  parseSparkMemory,
  RESERVED_CONF_KEYS,
} from '../spark-jobs'

describe('parseCsvList', () => {
  it('splits on commas, trims and drops blanks', () => {
    expect(parseCsvList('a.jar, https://example.com/b.jar ,, c.py')).toEqual([
      'a.jar',
      'https://example.com/b.jar',
      'c.py',
    ])
    expect(parseCsvList('')).toEqual([])
    expect(parseCsvList('  ')).toEqual([])
  })
})

describe('parseSparkMemory', () => {
  it('parses Spark memory sizes into bytes', () => {
    expect(parseSparkMemory('1g')).toBe(1024 ** 3)
    expect(parseSparkMemory('1536m')).toBe(1536 * 1024 ** 2)
    expect(parseSparkMemory('1.5g')).toBe(1.5 * 1024 ** 3)
    expect(parseSparkMemory('4G')).toBe(4 * 1024 ** 3)
  })

  it('returns null for invalid sizes', () => {
    expect(parseSparkMemory('')).toBeNull()
    expect(parseSparkMemory('g')).toBeNull()
    expect(parseSparkMemory('abc')).toBeNull()
  })
})

describe('executor memory limit', () => {
  it('rejects sizes above 1.5g', () => {
    expect(EXECUTOR_MEMORY_LIMIT).toBe(1.5 * 1024 ** 3)
    expect((parseSparkMemory('1.6g') ?? 0) > (EXECUTOR_MEMORY_LIMIT ?? 0)).toBe(true)
    expect((parseSparkMemory('1.5g') ?? 0) > (EXECUTOR_MEMORY_LIMIT ?? 0)).toBe(false)
  })
})

describe('RESERVED_CONF_KEYS', () => {
  it('contains the two memory keys owned by the Resources section', () => {
    expect(RESERVED_CONF_KEYS).toContain('spark.driver.memory')
    expect(RESERVED_CONF_KEYS).toContain('spark.executor.memory')
  })
})

describe('historyServerAppUrl', () => {
  it('builds the History Server application page behind the reverse proxy', () => {
    expect(historyServerAppUrl('app-202611290001-0001')).toBe('/spark-history/history/app-202611290001-0001/')
  })

  it('encodes the appId', () => {
    expect(historyServerAppUrl('app a/b')).toBe('/spark-history/history/app%20a%2Fb/')
  })
})
