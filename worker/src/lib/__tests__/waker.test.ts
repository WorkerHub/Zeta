import { describe, expect, it } from 'vitest'
import type { Env } from '../../types'
import {
  CALLBACK_SIGNATURE_PREFIX,
  buildSignaturePayload,
  verifyWakerSignature,
  wakerGateState,
  wakerSigningKey,
} from '../waker'

const envWithKey = (key: string | undefined): Pick<Env, 'WAKER_SIGNING_KEY'> => ({ WAKER_SIGNING_KEY: key })

async function signWaker(
  secret: string,
  input: { timestamp: string; executionId: string; jobId: string; body: string }
): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  )
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(buildSignaturePayload(input)))
  const hex = Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
  return `${CALLBACK_SIGNATURE_PREFIX}${hex}`
}

describe('waker three-state gate', () => {
  it('normalizes unconfigured, disabled and configured states', () => {
    expect(wakerGateState(envWithKey(undefined))).toBe('unconfigured')
    expect(wakerGateState(envWithKey(''))).toBe('unconfigured')
    expect(wakerGateState(envWithKey('   '))).toBe('unconfigured')
    expect(wakerGateState(envWithKey('WAKER_SIGNING_KEY_PLACEHOLDER'))).toBe('unconfigured')
    expect(wakerGateState(envWithKey('false'))).toBe('disabled')
    expect(wakerGateState(envWithKey('  false  '))).toBe('disabled')
    expect(wakerGateState(envWithKey('False'))).toBe('configured')
    expect(wakerGateState(envWithKey('  secret-key  '))).toBe('configured')

    expect(wakerSigningKey(envWithKey('false'))).toBeNull()
    expect(wakerSigningKey(envWithKey(undefined))).toBeNull()
    expect(wakerSigningKey(envWithKey('  secret-key  '))).toBe('secret-key')
  })
})

describe('verifyWakerSignature (frozen contract v2)', () => {
  const secret = 'signing-key-for-test'
  const payload = {
    timestamp: '1700000000',
    executionId: 'exec-1',
    jobId: 'job-1',
    body: '{"jobName":"log-archive-cleanup"}',
  }

  it('accepts a valid v2 signature', async () => {
    const signature = await signWaker(secret, payload)
    const result = await verifyWakerSignature({ secret, signature, ...payload, now: 1700000000 * 1000 })
    expect(result).toEqual({ ok: true })
  })

  it('rejects a wrong secret', async () => {
    const signature = await signWaker(secret, payload)
    const result = await verifyWakerSignature({ secret: 'other', signature, ...payload, now: 1700000000 * 1000 })
    expect(result).toEqual({ ok: false, reason: 'bad_signature' })
  })

  it('rejects a signature without the v2= prefix', async () => {
    const signature = await signWaker(secret, payload)
    const result = await verifyWakerSignature({
      secret,
      signature: signature.slice(CALLBACK_SIGNATURE_PREFIX.length),
      ...payload,
      now: 1700000000 * 1000,
    })
    expect(result).toEqual({ ok: false, reason: 'malformed_signature' })
  })

  it('rejects a stale timestamp outside the 300s window', async () => {
    const signature = await signWaker(secret, payload)
    const result = await verifyWakerSignature({ secret, signature, ...payload, now: 1700000000 * 1000 + 301_000 })
    expect(result).toEqual({ ok: false, reason: 'stale_timestamp' })
  })

  it('rejects a missing signed field', async () => {
    const result = await verifyWakerSignature({
      secret,
      signature: 'v2=abcd',
      timestamp: '',
      executionId: 'exec-1',
      jobId: 'job-1',
      body: '{}',
      now: 1700000000 * 1000,
    })
    expect(result).toEqual({ ok: false, reason: 'missing_signed_field' })
  })
})
