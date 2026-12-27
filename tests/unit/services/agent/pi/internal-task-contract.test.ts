/**
 * Internal `query()` tasks with Pi selected as the default engine.
 *
 * Team member suggestions (tool-free `allowedTools: []`) and memory
 * consolidation (`mcpServers` + MCP tool allowlist) require capabilities Pi
 * declares false. `resolved-sdk.query` must decline before module launch and
 * never substitute Halo, while unrestricted interactive queries still run.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  piQuery: vi.fn(),
  piCreateSession: vi.fn(),
  haloQuery: vi.fn(),
  configuredEngine: 'pi',
}))

vi.mock('electron', () => ({ app: { getAppPath: () => '/nonexistent-app' } }))

vi.mock('../../../../../src/main/foundation/config.service', async importOriginal => ({
  ...await importOriginal<Record<string, unknown>>(),
  getConfig: () => ({ agent: { sdkEngine: mocks.configuredEngine } }),
}))

vi.mock('../../../../../src/main/services/agent/engine-availability', () => ({
  getEngineAvailability: async (ids?: readonly string[]) => {
    const all = [
      { engineId: 'pi', available: true, version: '1.12.0', fingerprint: '' },
      { engineId: 'halo', available: true, version: '3.2.0', fingerprint: 'abc' },
    ]
    return ids ? all.filter(item => ids.includes(item.engineId)) : all
  },
}))

vi.mock('../../../../../src/main/services/agent/pi', async () => {
  const { PI_CAPABILITIES } = await import('../../../../../src/main/services/agent/pi/capabilities')
  return {
    createPiSdkModule: () => ({
      capabilities: PI_CAPABILITIES,
      tool: () => ({}),
      createSdkMcpServer: () => ({}),
      createSession: mocks.piCreateSession,
      query: mocks.piQuery,
    }),
  }
})

vi.mock('../../../../../src/main/services/agent/halo', async () => {
  const { HALO_CAPABILITIES } = await import('../../../../../src/main/services/agent/capabilities')
  return {
    createHaloSdkModule: () => ({
      capabilities: HALO_CAPABILITIES,
      tool: () => ({}),
      createSdkMcpServer: () => ({}),
      query: mocks.haloQuery,
    }),
  }
})

import { PI_CAPABILITIES } from '../../../../../src/main/services/agent/pi/capabilities'

async function runQuery(params: any) {
  const sdk = await import('../../../../../src/main/services/agent/resolved-sdk')
  for await (const _msg of sdk.query(params)) { /* drain */ }
}

describe('query() task capability contract with Pi as default', () => {
  beforeEach(async () => {
    vi.resetModules()
    mocks.piQuery.mockReset().mockImplementation(async function* () { yield { type: 'result', result: 'ok' } })
    mocks.piCreateSession.mockReset()
    mocks.haloQuery.mockReset().mockImplementation(async function* () { yield { type: 'result', result: 'halo' } })
    mocks.configuredEngine = 'pi'
    const sdk = await import('../../../../../src/main/services/agent/resolved-sdk')
    await sdk.initSdk()
  })

  afterEach(() => {
    vi.resetModules()
  })

  it('declines team suggestions (allowedTools: []) before dispatch without switching to Halo', async () => {
    await expect(runQuery({
      prompt: 'propose a team',
      options: { mcpServers: {}, allowedTools: [], maxTurns: 1 },
    })).rejects.toThrow(/cannot run this task/)

    expect(mocks.piQuery).not.toHaveBeenCalled()
    expect(mocks.piCreateSession).not.toHaveBeenCalled()
    expect(mocks.haloQuery).not.toHaveBeenCalled()
  })

  it('declines memory consolidation (MCP move server) before dispatch without switching to Halo', async () => {
    await expect(runQuery({
      prompt: 'consolidate memory',
      options: {
        mcpServers: { memory: { type: 'sdk', name: 'memory' } },
        allowedTools: ['Read', 'mcp__memory__memory_move'],
        maxTurns: 8,
      },
    })).rejects.toThrow(/cannot run this task/)

    expect(mocks.piQuery).not.toHaveBeenCalled()
    expect(mocks.piCreateSession).not.toHaveBeenCalled()
    expect(mocks.haloQuery).not.toHaveBeenCalled()
  })

  it('still runs unrestricted interactive queries on Pi', async () => {
    const sdk = await import('../../../../../src/main/services/agent/resolved-sdk')
    const frames: any[] = []
    for await (const frame of sdk.query({ prompt: 'hello', options: { allowedTools: ['Read'] } })) frames.push(frame)
    expect(frames).toEqual([{ type: 'result', result: 'ok' }])
    expect(mocks.piQuery).toHaveBeenCalledTimes(1)
    expect(mocks.haloQuery).not.toHaveBeenCalled()
  })

  it('keeps Pi capabilities descriptor flags used by the contract', () => {
    expect(PI_CAPABILITIES.features.mcp).toBe(false)
    expect(PI_CAPABILITIES.features.permissionRules).toBe(false)
  })
})
