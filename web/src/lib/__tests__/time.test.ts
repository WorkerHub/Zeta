import { describe, expect, it } from 'vitest'
import { formatTtl } from '../time'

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
