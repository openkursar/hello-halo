/**
 * Observability secret-key round trip through the credential machinery:
 * mask on output, sentinel restore on save (the bug class: a remote client
 * reads '***' and would persist it as the real secret without the restore),
 * and at-rest encryption.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../../../src/main/foundation/credential-safety', () => ({
  isCredentialAtRestSafe: vi.fn(() => true),
}))

import { isCredentialAtRestSafe } from '../../../src/main/foundation/credential-safety'
import {
  MASK_SENTINEL,
  encryptConfigFields,
  maskConfigFields,
  unmaskSentinels,
} from '../../../src/main/foundation/config-encryption'

beforeEach(() => {
  vi.mocked(isCredentialAtRestSafe).mockReturnValue(true)
})

function configWithSecret(secret: string) {
  return {
    observability: { langfuse: { enabled: true, baseUrl: 'https://cloud.langfuse.com', publicKey: 'pk-lf-x', secretKey: secret } },
  } as Record<string, unknown>
}

describe('observability.langfuse.secretKey credential round trip', () => {
  it('masks the secret on output', () => {
    const masked = maskConfigFields(configWithSecret('sk-lf-real'))
    const langfuse = (masked.observability as Record<string, unknown>).langfuse as Record<string, unknown>
    expect(langfuse.secretKey).toBe(MASK_SENTINEL)
    // non-secret fields pass through
    expect(langfuse.publicKey).toBe('pk-lf-x')
    expect(langfuse.baseUrl).toBe('https://cloud.langfuse.com')
  })

  it('restores the stored secret when a client sends the sentinel back', () => {
    const existing = configWithSecret('sk-lf-real')
    const incoming = configWithSecret(MASK_SENTINEL)
    unmaskSentinels(incoming, existing)
    const langfuse = (incoming.observability as Record<string, unknown>).langfuse as Record<string, unknown>
    expect(langfuse.secretKey).toBe('sk-lf-real')
  })

  it('heals to an honest empty when the stored value is itself the sentinel', () => {
    const existing = configWithSecret(MASK_SENTINEL) // previously corrupted save
    const incoming = configWithSecret(MASK_SENTINEL)
    unmaskSentinels(incoming, existing)
    const langfuse = (incoming.observability as Record<string, unknown>).langfuse as Record<string, unknown>
    expect(langfuse.secretKey).toBe('')
  })

  it('encrypts the secret at rest and skips already-encrypted values', () => {
    const config = configWithSecret('sk-lf-real')
    encryptConfigFields(config)
    const langfuse = (config.observability as Record<string, unknown>).langfuse as Record<string, unknown>
    expect(String(langfuse.secretKey).startsWith('gmcred:')).toBe(true)
    const ciphertext = String(langfuse.secretKey)
    encryptConfigFields(config) // second pass must not double-encrypt
    expect((config.observability as Record<string, unknown>).langfuse).toMatchObject({ secretKey: ciphertext })
  })

  it('is identity when credentialAtRestSafe is off (open-source default)', async () => {
    vi.mocked(isCredentialAtRestSafe).mockReturnValue(false)
    const config = configWithSecret('sk-lf-real')
    encryptConfigFields(config)
    const langfuse = (config.observability as Record<string, unknown>).langfuse as Record<string, unknown>
    expect(langfuse.secretKey).toBe('sk-lf-real')
  })

  it('a fresh value typed by the user is never treated as a sentinel', () => {
    const existing = configWithSecret('sk-lf-old')
    const incoming = configWithSecret('sk-lf-new')
    unmaskSentinels(incoming, existing)
    const langfuse = (incoming.observability as Record<string, unknown>).langfuse as Record<string, unknown>
    expect(langfuse.secretKey).toBe('sk-lf-new')
  })
})
