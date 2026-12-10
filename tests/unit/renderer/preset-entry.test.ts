import { describe, expect, it } from 'vitest'
import type { AuthProviderConfig } from '../../../src/shared/types'
import { defaultAccountName, isAccountOfPreset, presetEntryFor } from '../../../src/renderer/components/settings/preset-entry'

function entry(type: string, baseUrl?: string, extra: Partial<AuthProviderConfig> = {}): AuthProviderConfig {
  return {
    type, displayName: type, description: '', icon: 'key', iconBgColor: '#000000', recommended: false, enabled: true,
    ...(baseUrl ? { preset: { baseUrl, apiType: 'chat_completions' as const, preferredModels: [type] } } : {}),
    ...extra,
  }
}

describe('presetEntryFor', () => {
  const providers = [
    entry('tencent'),
    entry('preset-api', 'http://coding.example/public'),
    entry('acme-gw', 'http://gw.example/v1'),
  ]

  it('finds the entry an account was created from by its gateway address', () => {
    expect(presetEntryFor(providers, { isPreset: true, apiUrl: 'http://gw.example/v1' })?.type).toBe('acme-gw')
    expect(presetEntryFor(providers, { isPreset: true, apiUrl: 'http://coding.example/public' })?.preset?.preferredModels).toEqual(['preset-api'])
  })

  it('finds it when a connection test stored the chat endpoint instead of the base URL', () => {
    expect(presetEntryFor(providers, { isPreset: true, apiUrl: 'http://gw.example/v1/chat/completions' })?.type).toBe('acme-gw')
    expect(presetEntryFor(providers, { isPreset: true, apiUrl: 'http://coding.example/public/chat/completions/' })?.type).toBe('preset-api')
    expect(presetEntryFor(providers, { isPreset: true, apiUrl: 'gw.example/v1' })?.type).toBe('acme-gw')
  })

  it('knows no entry for an account that is not a preset', () => {
    expect(presetEntryFor(providers, { isPreset: false, apiUrl: 'http://gw.example/v1' })).toBeUndefined()
    expect(presetEntryFor(providers, undefined)).toBeUndefined()
  })

  it('knows no entry when the product no longer lists the gateway', () => {
    expect(presetEntryFor(providers, { isPreset: true, apiUrl: 'http://elsewhere.example/v1' })).toBeUndefined()
    expect(presetEntryFor([], { isPreset: true, apiUrl: 'http://gw.example/v1' })).toBeUndefined()
  })
})

describe('isAccountOfPreset', () => {
  const [, coding] = [entry('tencent'), entry('preset-api', 'http://coding.example/public')]

  it('hides a preset once a preset account of that gateway exists, however its address is stored', () => {
    expect(isAccountOfPreset({ isPreset: true, apiUrl: 'http://coding.example/public' }, coding)).toBe(true)
    expect(isAccountOfPreset({ isPreset: true, apiUrl: 'http://coding.example/public/chat/completions' }, coding)).toBe(true)
  })

  it('does not count another gateway or an account that is not a preset', () => {
    expect(isAccountOfPreset({ isPreset: true, apiUrl: 'http://elsewhere.example/public' }, coding)).toBe(false)
    expect(isAccountOfPreset({ isPreset: false, apiUrl: 'http://coding.example/public' }, coding)).toBe(false)
    expect(isAccountOfPreset({ isPreset: true, apiUrl: '' }, coding)).toBe(false)
  })
})

describe('defaultAccountName', () => {
  it('names a new account after its entry\'s accountName, in the interface language', () => {
    const named = { ...entry('acme-gw', 'http://gw.example/v1'), displayName: { en: 'I have an Acme key', 'zh-CN': '我有 Acme Key' } }
    named.preset = { ...named.preset!, accountName: { en: 'Acme', 'zh-CN': 'Acme 网关' } }
    expect(defaultAccountName(named, 'zh-CN')).toBe('Acme 网关')
    expect(defaultAccountName(named, 'en')).toBe('Acme')
  })

  it('falls back to the entry\'s own title', () => {
    const plain = { ...entry('preset-api', 'http://coding.example/public'), displayName: { en: 'I have a gateway key', 'zh-CN': '我有网关 Key' } }
    expect(defaultAccountName(plain, 'zh-CN')).toBe('我有网关 Key')
    expect(defaultAccountName({ ...plain, displayName: 'Plain title' }, 'en')).toBe('Plain title')
  })
})
