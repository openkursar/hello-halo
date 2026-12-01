import { describe, expect, it } from 'vitest'
import { normalizeApiKey } from '../../../src/shared/api-key'

describe('normalizeApiKey', () => {
  it('removes the invisible padding a copied key arrives with', () => {
    expect(normalizeApiKey('\u200Bsk-abc123\u2060')).toBe('sk-abc123')
    expect(normalizeApiKey('\uFEFF  sk-abc123\u00A0\n')).toBe('sk-abc123')
    expect(normalizeApiKey('\u200C\u200Dsk-abc123\u200D')).toBe('sk-abc123')
  })

  it('leaves an ordinary key exactly as it is', () => {
    expect(normalizeApiKey('sk-zh_ABC-123.def')).toBe('sk-zh_ABC-123.def')
  })

  it('yields a key the Headers API accepts as a bearer token', () => {
    const key = normalizeApiKey('\u200Bsk-abc123\u2060')
    expect(() => new Headers({ Authorization: `Bearer ${key}` })).not.toThrow()
  })

  it('reads a missing key as empty', () => {
    expect(normalizeApiKey(undefined)).toBe('')
    expect(normalizeApiKey(null)).toBe('')
  })
})
