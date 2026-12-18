import { describe, expect, it } from 'vitest'
import type { InstalledApp } from '../../../../src/shared/apps/app-types'
import {
  buildToolDiscoveryOptions, getMcpContextAppIds, markInstalledMcpContext, toolDiscoveryFingerprint, usesOnDemandToolLoading,
} from '../../../../src/main/services/agent/tool-discovery'

function app(overrides: Record<string, unknown> = {}, id = 'installed-1', description = 'Customer orders'): InstalledApp {
  return { id, spec: { type: 'mcp', description }, userOverrides: overrides } as InstalledApp
}

describe('Halo tool discovery policy', () => {
  it('tracks exact installed instances from the final pool without parsing server names', () => {
    const global = markInstalledMcpContext({}, app({}, 'global-installation'))
    const local = markInstalledMcpContext({}, app({}, 'space-installation'))
    expect([...getMcpContextAppIds({ same_name: global, alias: global, 'mcp__global_installation': {}, builtin: { type: 'sdk' } })])
      .toEqual(['global-installation'])
    expect([...getMcpContextAppIds({ same_name: local })]).toEqual(['space-installation'])
    expect(getMcpContextAppIds({}).size).toBe(0)
    expect(buildToolDiscoveryOptions({ same_name: local })!.services.same_name).not.toHaveProperty('appId')
  })

  it('keeps installed preferences and identity out of every transport field', () => {
    const transport = { type: 'http', url: 'https://example.test/mcp', headers: { Authorization: 'fixture-token' } }
    const before = JSON.stringify(transport)
    const server = markInstalledMcpContext(transport, app({ mcpContext: { loading: 'eager', summary: 'Orders and invoices' } }))
    expect(server).toBe(transport)
    expect(JSON.stringify(server)).toBe(before)
    expect(buildToolDiscoveryOptions({ customer: server })).toEqual({ services: {
      customer: { identity: 'app:installed-1', loading: 'eager', summary: 'Orders and invoices' },
    } })
    expect(JSON.stringify(buildToolDiscoveryOptions({ customer: server }))).not.toContain('fixture-token')
  })

  it('defaults installed MCP to eager and falls back from blank overrides to its description', () => {
    const server = markInstalledMcpContext({}, app({ mcpContext: { summary: '  ' } }))
    expect(buildToolDiscoveryOptions({ customer: server })?.services.customer).toEqual({
      identity: 'app:installed-1', loading: 'eager', summary: 'Customer orders',
    })
  })

  it('leaves a missing summary for SDK server metadata and hands long summaries to the SDK whole', () => {
    const empty = markInstalledMcpContext({}, app({}, 'empty', ''))
    const long = markInstalledMcpContext({}, app({}, 'large', ` ${'😀'.repeat(600)} `))
    const policies = buildToolDiscoveryOptions({ empty, long })!.services
    expect(policies.empty).not.toHaveProperty('summary')
    expect(policies.long.summary).toBe('😀'.repeat(600))
  })

  it('only configures mounted servers and freezes the preferences selected for that preparation', () => {
    const record = app({ mcpContext: { loading: 'eager', summary: 'Original' } })
    const customer = markInstalledMcpContext({}, record)
    record.userOverrides.mcpContext!.summary = 'Later'
    expect(buildToolDiscoveryOptions({ customer })?.services.customer.summary).toBe('Original')
    expect(buildToolDiscoveryOptions({})).toBeUndefined()
  })

  it('separates global and space installations of the same service', () => {
    const global = markInstalledMcpContext({}, app({}, 'global'))
    const local = markInstalledMcpContext({}, app({}, 'local'))
    expect(buildToolDiscoveryOptions({ service: global })?.services.service.identity)
      .not.toBe(buildToolDiscoveryOptions({ service: local })?.services.service.identity)
  })

  it('defers terminal while retaining browser, core and unknown services eagerly', () => {
    const policies = buildToolDiscoveryOptions({
      canvas: { type: 'sdk' }, 'image-gen': { type: 'sdk' },
      'halo-apps': { type: 'sdk' }, 'halo-email': { type: 'sdk' }, 'halo-notify': { type: 'sdk' },
      'ai-browser': { type: 'sdk' }, 'ai-terminal': { type: 'sdk' },
      'halo-docs': { type: 'sdk' }, 'halo-api-ref': { type: 'sdk' },
      'halo-team': { type: 'sdk' }, 'halo-report': { type: 'sdk' },
      custom: { type: 'http' }, unknown: { type: 'sdk' },
    })!
    expect(Object.keys(policies.services)).toEqual(['ai-terminal', 'canvas', 'halo-apps', 'halo-email', 'image-gen'])
    expect(policies.services['image-gen']).toEqual({ identity: 'builtin:image-gen', loading: 'deferred' })
    // Rarely called: one summary line stays in every request instead of the whole definition.
    expect(policies.services.canvas).toEqual({ identity: 'builtin:canvas', loading: 'deferred', summary: expect.stringContaining('in front of the user') })
    expect(Object.values(policies.services).every(service => service.loading === 'deferred')).toBe(true)
    expect(policies.services['ai-terminal']).not.toHaveProperty('summary')
    expect(buildToolDiscoveryOptions({ 'halo-email': { type: 'http' }, 'ai-browser': { type: 'http' }, toString: { type: 'sdk' } })).toEqual({ services: {} })
  })

  it('keeps notifications in every request of a digital human\'s chat and automation run', () => {
    // notify_bot's definition is where the model reads whom it can reach; deferring it would hide that list.
    const policies = buildToolDiscoveryOptions({ 'halo-notify': { type: 'sdk' }, 'halo-report': { type: 'sdk' } })!
    expect(policies.services).not.toHaveProperty('halo-notify')
  })

  it('uses installed provenance even when a service name matches a built-in', () => {
    const server = markInstalledMcpContext({ type: 'sdk' }, app({ mcpContext: { loading: 'eager' } }))
    expect(buildToolDiscoveryOptions({ 'halo-apps': server })?.services['halo-apps']).toMatchObject({
      identity: 'app:installed-1', loading: 'eager', summary: 'Customer orders',
    })
  })

  it('supports prototype-named installed services without mutating the catalog prototype', () => {
    const server = markInstalledMcpContext({}, app())
    const policies = buildToolDiscoveryOptions(Object.fromEntries([['__proto__', server]]))!
    expect(Object.keys(policies.services)).toEqual(['__proto__'])
    expect(JSON.parse(JSON.stringify(policies)).services.__proto__.identity).toBe('app:installed-1')
  })
})

describe('Whether a session loads tools on demand', () => {
  const onList = { apiCredentials: { model: 'claude-sonnet-4-6' } }

  it('requires the Halo engine, native tool calling and a model on the on-demand list', () => {
    expect(usesOnDemandToolLoading('halo', onList)).toBe(true)
    expect(usesOnDemandToolLoading('halo', { ...onList, toolCallingMode: 'native' })).toBe(true)
    expect(usesOnDemandToolLoading('halo', { apiCredentials: { model: 'glm-5.3-flash' } })).toBe(false)
    expect(usesOnDemandToolLoading('halo', {})).toBe(false)
    for (const toolCallingMode of ['xml', 'json']) expect(usesOnDemandToolLoading('halo', { ...onList, toolCallingMode })).toBe(false)
    for (const engineId of ['anthropic', 'codex', 'dsh', undefined]) expect(usesOnDemandToolLoading(engineId, onList)).toBe(false)
  })

  it('reads the captured credential model, not the engine-facing or display id', () => {
    const decoratedOnly: Record<string, any> = { model: 'claude-sonnet-4-6[1m]', displayModel: 'Claude Sonnet 4.6' }
    const captured: Record<string, any> = { model: 'glm-5.3-flash', apiCredentials: { model: 'deepseek-v4.1-flash' } }
    expect(usesOnDemandToolLoading('halo', decoratedOnly)).toBe(false)
    expect(usesOnDemandToolLoading('halo', captured)).toBe(true)
  })

  it('changes the session fingerprint when a model crosses the list, and ignores preferences off the list', () => {
    const servers = (loading: 'eager' | 'deferred') => ({ customer: markInstalledMcpContext({}, app({ mcpContext: { loading } })) })
    const on = (loading: 'eager' | 'deferred') => toolDiscoveryFingerprint({ engineId: 'halo', ...onList, mcpServers: servers(loading) })
    const off = (loading: 'eager' | 'deferred') => toolDiscoveryFingerprint({ engineId: 'halo', apiCredentials: { model: 'glm-5.3-flash' }, mcpServers: servers(loading) })
    expect(on('deferred')).not.toBe(off('deferred'))
    expect(on('deferred')).not.toBe(on('eager'))
    expect(off('deferred')).toBe(off('eager'))
    expect(off('deferred')).toBe('')
    expect(toolDiscoveryFingerprint({ engineId: 'halo', ...onList })).not.toBe('')
  })
})
