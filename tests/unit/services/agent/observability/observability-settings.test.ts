/**
 * Settings resolution tests — scope priority (digital-human > global > off),
 * credential degradation, and format selection.
 *
 * The digital-human override is read through services/app-bridge (the seam
 * services use for app data), so the app manager is mocked there.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'

const getConfigMock = vi.hoisted(() => vi.fn())
const overridesByApp = vi.hoisted(() => ({ current: new Map<string, boolean>() }))
const getAppManagerMock = vi.hoisted(() => vi.fn((): { getApp: (appId: string) => { userOverrides: { observabilityEnabled: boolean } } | null } | null => ({
  // The general accessor — getSkillRecord only returns skill-type records and
  // would ignore every digital-human (automation) override.
  getApp: (appId: string) => {
    const value = overridesByApp.current.get(appId)
    return value === undefined ? null : { userOverrides: { observabilityEnabled: value } }
  },
})))

vi.mock('../../../../../src/main/foundation/config.service', () => ({ getConfig: getConfigMock }))
vi.mock('../../../../../src/main/services/app-bridge', () => ({ getAppManager: getAppManagerMock }))

import { resolveObservability, redactedPublicKey, __resetConfigSnapshotForTests } from '../../../../../src/main/services/agent/observability/observability-settings'

beforeEach(() => {
  vi.clearAllMocks()
  overridesByApp.current.clear()
  setMockConfig({ observability: { langfuse: { enabled: true, baseUrl: 'https://lf', publicKey: 'pk', secretKey: 'sk' } } })
  __resetConfigSnapshotForTests()
})

/** Simulate a settings write reaching the resolver (refresh the snapshot). */
function setMockConfig(value: unknown): void {
  getConfigMock.mockReturnValue(value)
  __resetConfigSnapshotForTests()
}

describe('resolveObservability', () => {
  it('is disabled when the global switch is off', () => {
    setMockConfig({ observability: { langfuse: { enabled: false } } })
    expect(resolveObservability().enabled).toBe(false)
  })

  it('is disabled when observability config is absent entirely', () => {
    setMockConfig({})
    expect(resolveObservability().enabled).toBe(false)
  })

  it('enables with global config when credentials are complete', () => {
    const resolved = resolveObservability()
    expect(resolved.enabled).toBe(true)
    expect(resolved.format).toBe('langfuse')
    expect(resolved.config?.baseUrl).toBe('https://lf')
  })

  it('maps the retired ingestion wire format to the langfuse target', () => {
    setMockConfig({ observability: { langfuse: { enabled: true, baseUrl: 'https://lf', publicKey: 'p', secretKey: 's', format: 'langfuse' } } })
    expect(resolveObservability().format).toBe('langfuse')
  })

  it('degrades to disabled when baseUrl or secret is missing', () => {
    setMockConfig({ observability: { langfuse: { enabled: true, secretKey: 'sk' } } })
    expect(resolveObservability().enabled).toBe(false)
    setMockConfig({ observability: { langfuse: { enabled: true, baseUrl: 'https://lf' } } })
    expect(resolveObservability().enabled).toBe(false)
  })

  it('honors the otlp and langsmith target selections', () => {
    setMockConfig({ observability: { langfuse: { enabled: true, baseUrl: 'https://ls', publicKey: 'p', secretKey: 's', format: 'otlp' } } })
    expect(resolveObservability().format).toBe('otlp')
    setMockConfig({ observability: { langfuse: { enabled: true, baseUrl: 'https://ls', publicKey: 'p', secretKey: 's', format: 'langsmith' } } })
    expect(resolveObservability().format).toBe('langsmith')
  })

  it('skips the app lookup entirely when no observability config exists', () => {
    setMockConfig({})
    overridesByApp.current.set('dh-1', true)
    expect(resolveObservability('dh-1').enabled).toBe(false)
    expect(getAppManagerMock).not.toHaveBeenCalled()
  })

  it('digital-human override ON beats a global OFF', () => {
    setMockConfig({ observability: { langfuse: { enabled: false, baseUrl: 'https://lf', publicKey: 'p', secretKey: 's' } } })
    overridesByApp.current.set('dh-1', true)
    expect(resolveObservability('dh-1').enabled).toBe(true)
  })

  it('digital-human override OFF beats a global ON', () => {
    overridesByApp.current.set('dh-1', false)
    expect(resolveObservability('dh-1').enabled).toBe(false)
  })

  it('unset override inherits the global switch', () => {
    expect(resolveObservability('dh-1').enabled).toBe(true)
    setMockConfig({ observability: { langfuse: { enabled: false } } })
    expect(resolveObservability('dh-1').enabled).toBe(false)
  })

  it('no app manager registered means global applies to everyone', () => {
    getAppManagerMock.mockReturnValueOnce(null)
    expect(resolveObservability('dh-1').enabled).toBe(true)
  })

  it('an app-level ON still needs global connection fields', () => {
    setMockConfig({ observability: { langfuse: { enabled: false, baseUrl: '', publicKey: '', secretKey: '' } } })
    overridesByApp.current.set('dh-1', true)
    expect(resolveObservability('dh-1').enabled).toBe(false)
  })
})

describe('redactedPublicKey', () => {
  it('shows at most the first 8 characters', () => {
    expect(redactedPublicKey({ publicKey: 'pk-lf-1234567890' })).toBe('pk-lf-12…')
    expect(redactedPublicKey({})).toBe('(none)')
    expect(redactedPublicKey(null)).toBe('(none)')
  })
})

describe('per-target credential requirements', () => {
  it('generic OTLP works without a secret (unauthenticated collector)', () => {
    setMockConfig({ observability: { langfuse: { enabled: true, baseUrl: 'http://localhost:4318', format: 'otlp' } } })
    const resolved = resolveObservability()
    expect(resolved.enabled).toBe(true)
    expect(resolved.format).toBe('otlp')
  })

  it('vendor targets still require a secret', () => {
    setMockConfig({ observability: { langfuse: { enabled: true, baseUrl: 'https://lf', publicKey: 'p', format: 'langfuse' } } })
    expect(resolveObservability().enabled).toBe(false)
  })
})
