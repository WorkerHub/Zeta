import { describe, expect, it } from 'vitest'
import { fileSha256, MAX_JAR_BYTES } from '../jar-upload'

describe('MAX_JAR_BYTES', () => {
  it('caps a single upload at 100MB', () => {
    expect(MAX_JAR_BYTES).toBe(100 * 1024 * 1024)
  })
})

describe('fileSha256', () => {
  it('hashes an empty file', async () => {
    const file = new File([], 'empty.jar')
    expect(await fileSha256(file)).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
  })

  it('hashes bytes into lowercase hex', async () => {
    const file = new File([new TextEncoder().encode('abc')], 'a.jar')
    expect(await fileSha256(file)).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  })
})
