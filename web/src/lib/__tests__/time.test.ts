import { describe, expect, it } from 'vitest'
import { formatDateTime, formatTtl } from '../time'

describe('formatDateTime', () => {
  it('formats a fixed YYYY-MM-DD HH:mm:ss in local time, zero-padded', () => {
    expect(formatDateTime(new Date(2025, 9, 9, 16, 53, 20).getTime())).toBe('2025-10-09 16:53:20')
    expect(formatDateTime(new Date(2026, 0, 1, 3, 4, 5).getTime())).toBe('2026-01-01 03:04:05')
  })
})

describe('formatTtl', () => {
  it('formats Chinese with the largest whole unit', () => {
    expect(formatTtl(59, 'zh')).toBe('不足1分钟')
    expect(formatTtl(60, 'zh')).toBe('1分钟')
    expect(formatTtl(3599, 'zh')).toBe('59分钟')
    expect(formatTtl(3600, 'zh')).toBe('1小时')
    expect(formatTtl(86399, 'zh')).toBe('23小时')
    expect(formatTtl(86400, 'zh')).toBe('1天')
    expect(formatTtl(2 * 86400, 'zh')).toBe('2天')
  })

  it('formats English with the largest whole unit', () => {
    expect(formatTtl(59, 'en')).toBe('<1m')
    expect(formatTtl(60, 'en')).toBe('1m')
    expect(formatTtl(3600, 'en')).toBe('1h')
    expect(formatTtl(86400, 'en')).toBe('1d')
  })

  it('clamps negative input to zero', () => {
    expect(formatTtl(-5, 'en')).toBe('<1m')
    expect(formatTtl(-5, 'zh')).toBe('不足1分钟')
  })
})
