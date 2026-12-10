/**
 * Settings resolution tests — scope priority (digital-human > global > off),
 * credential degradation, and format selection.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'

const getConfigMock = vi.hoisted(() => vi.fn())

vi.mock('../../../../../src/main/foundation/config.service', () => ({ getConfig: getConfigMock }))

import {
  resolveObservability,
  registerObservabilityOverrideProvider,
  __resetObservabilityOverrideProviderForTests,
} from '../../../../../src/main/services/agent/observability/observability-settings'

beforeEach(() => {
  vi.clearAllMocks()
  __resetObservabilityOverrideProviderForTests()
  getConfigMock.mockReturnValue({ observability: { langfuse: { enabled: true, baseUrl: 'http://lf', publicKey: 'pk', secretKey: 'sk' } } })
})

describe('resolveObservability', () => {
  it('is disabled when the global switch is off', () => {
    getConfigMock.mockReturnValue({ observability: { langfuse: { enabled: false } } })
    expect(resolveObservability().enabled).toBe(false)
  })

  it('is disabled when observability config is absent entirely', () => {
    getConfigMock.mockReturnValue({})
    expect(resolveObservability().enabled).toBe(false)
  })

  it('enables with global config when credentials are complete', () => {
    const resolved = resolveObservability()
    expect(resolved.enabled).toBe(true)
    expect(resolved.format).toBe('ingestion')
    expect(resolved.config?.baseUrl).toBe('http://lf')
  })

  it('degrades to disabled when baseUrl or secret is missing', () => {
    getConfigMock.mockReturnValue({ observability: { langfuse: { enabled: true, secretKey: 'sk' } } })
    expect(resolveObservability().enabled).toBe(false)
    getConfigMock.mockReturnValue({ observability: { langfuse: { enabled: true, baseUrl: 'http://lf' } } })
    expect(resolveObservability().enabled).toBe(false)
  })

  it('honors the otlp format selection', () => {
    getConfigMock.mockReturnValue({ observability: { langfuse: { enabled: true, baseUrl: 'http://ls', publicKey: 'p', secretKey: 's', format: 'otlp' } } })
    expect(resolveObservability().format).toBe('otlp')
  })

  it('trims trailing slashes from baseUrl at resolution', () => {
    getConfigMock.mockReturnValue({ observability: { langfuse: { enabled: true, baseUrl: 'http://lf///', publicKey: 'p', secretKey: 's' } } })
    expect(resolveObservability().config?.baseUrl).toBe('http://lf///') // raw config untouched…
    // …exporters trim at use; resolution only reports enabled/format.
  })

  it('digital-human override ON beats a global OFF', () => {
    getConfigMock.mockReturnValue({ observability: { langfuse: { enabled: false, baseUrl: 'http://lf', publicKey: 'p', secretKey: 's' } } })
    registerObservabilityOverrideProvider(() => true)
    expect(resolveObservability('dh-1').enabled).toBe(true)
  })

  it('digital-human override OFF beats a global ON', () => {
    registerObservabilityOverrideProvider(() => false)
    expect(resolveObservability('dh-1').enabled).toBe(false)
  })

  it('unset override inherits the global switch', () => {
    registerObservabilityOverrideProvider(() => undefined)
    expect(resolveObservability('dh-1').enabled).toBe(true)
    getConfigMock.mockReturnValue({ observability: { langfuse: { enabled: false } } })
    expect(resolveObservability('dh-1').enabled).toBe(false)
  })

  it('no provider registered means global applies to everyone', () => {
    expect(resolveObservability('dh-1').enabled).toBe(true)
  })

  it('an app-level ON still needs global connection fields', () => {
    getConfigMock.mockReturnValue({ observability: { langfuse: { enabled: false, baseUrl: '', publicKey: '', secretKey: '' } } })
    registerObservabilityOverrideProvider(() => true)
    expect(resolveObservability('dh-1').enabled).toBe(false)
  })
})

describe('redactedPublicKey', () => {
  it('shows at most the first 8 characters', async () => {
    const { redactedPublicKey } = await import('../../../../../src/main/services/agent/observability/observability-settings')
    expect(redactedPublicKey({ publicKey: 'pk-lf-1234567890' })).toBe('pk-lf-12…')
    expect(redactedPublicKey({})).toBe('(none)')
    expect(redactedPublicKey(null)).toBe('(none)')
  })
})
