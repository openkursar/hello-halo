/**
 * Internal `query()` tasks with Pi selected as the default engine.
 *
 * Team member suggestions and memory consolidation require capabilities Pi
 * cannot honor. `resolved-sdk.query` must decline Pi tasks before module launch
 * and never substitute another engine, while non-Pi engines keep their existing
 * dispatch and unrestricted interactive Pi queries still run.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  piQuery: vi.fn(),
  piCreateSession: vi.fn(),
  haloQuery: vi.fn(),
  codexQuery: vi.fn(),
  dshQuery: vi.fn(),
  configuredEngine: 'pi',
}))

vi.mock('electron', () => ({ app: { getAppPath: () => '/nonexistent-app' } }))
vi.mock('../../../../../src/main/http/websocket', () => ({ broadcastToAll: vi.fn() }))
vi.mock('../../../../../src/main/foundation/window.service', () => ({ sendToRenderer: vi.fn() }))

vi.mock('../../../../../src/main/foundation/config.service', async importOriginal => ({
  ...await importOriginal<Record<string, unknown>>(),
  getConfig: () => ({ agent: { sdkEngine: mocks.configuredEngine } }),
}))

vi.mock('../../../../../src/main/services/agent/engine-availability', () => ({
  getEngineAvailability: async (ids?: readonly string[]) => {
    const all = ['pi', 'halo', 'codex', 'dsh'].map(engineId => ({ engineId, available: true, version: '1.0.0', fingerprint: '' }))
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

vi.mock('../../../../../src/main/services/agent/codex', async () => {
  const { CODEX_CAPABILITIES } = await import('../../../../../src/main/services/agent/codex/capabilities')
  return { createCodexSdkModule: () => ({ capabilities: CODEX_CAPABILITIES, query: mocks.codexQuery }) }
})
vi.mock('../../../../../src/main/services/agent/dsh', async () => {
  const { DSH_CAPABILITIES } = await import('../../../../../src/main/services/agent/dsh/capabilities')
  return { createDshSdkModule: () => ({ capabilities: DSH_CAPABILITIES, query: mocks.dshQuery }) }
})

// Delegate the caller's `services/agent` runtime functions to real resolved-sdk.
vi.mock('../../../../../src/main/services/agent', () => ({
  resolveDefaultEngine: async () => (await import('../../../../../src/main/services/agent/resolved-sdk')).resolveDefaultEngine(),
  query: (params: unknown) => ({
    async *[Symbol.asyncIterator]() {
      const sdk = await import('../../../../../src/main/services/agent/resolved-sdk')
      yield* sdk.query(params)
    },
  }),
  getApiCredentials: () => ({}),
  resolveCredentialsForSdk: async (creds: unknown, _effort: unknown, engineId: string) => ({ ...(creds as object), engineId }),
  getWorkingDir: () => '/tmp/team-proposal',
  getHeadlessElectronPath: () => '/electron',
  buildInternalTaskSdkOptions: async (params: { engineId: string }) => ({ engineId: params.engineId }),
}))

import { PI_CAPABILITIES } from '../../../../../src/main/services/agent/pi/capabilities'

const PROPOSAL_JSON = '[{"memberName":"Ada","role":"Writer","responsibility":"Write the proposal."}]'

async function runQuery(params: any) {
  const sdk = await import('../../../../../src/main/services/agent/resolved-sdk')
  for await (const _msg of sdk.query(params)) { /* drain */ }
}

describe('query() task capability contract', () => {
  beforeEach(async () => {
    vi.resetModules()
    mocks.piQuery.mockReset().mockImplementation(async function* () { yield { type: 'result', result: 'ok' } })
    mocks.piCreateSession.mockReset()
    mocks.haloQuery.mockReset().mockImplementation(async function* () { yield { type: 'result', result: 'halo' } })
    mocks.codexQuery.mockReset().mockImplementation(async function* () { yield { type: 'result', result: PROPOSAL_JSON } })
    mocks.dshQuery.mockReset().mockImplementation(async function* () { yield { type: 'result', result: PROPOSAL_JSON } })
    mocks.configuredEngine = 'pi'
    const sdk = await import('../../../../../src/main/services/agent/resolved-sdk')
    await sdk.initSdk()
  })

  afterEach(() => {
    vi.resetModules()
  })

  it('the real team-suggestion caller dispatches on Codex and dsh, but declines on Pi without fallback', async () => {
    const { proposeMembersViaSdk } = await import('../../../../../src/main/apps/team/service')

    for (const [engine, querySpy] of [['codex', mocks.codexQuery], ['dsh', mocks.dshQuery]] as const) {
      mocks.configuredEngine = engine
      querySpy.mockClear()
      mocks.piQuery.mockClear()
      const proposals = await proposeMembersViaSdk('Ship the release', 'space-a')
      expect(proposals).toHaveLength(1)
      expect(proposals[0]).toMatchObject({ memberName: 'Ada' })
      expect(querySpy).toHaveBeenCalledTimes(1)
      expect(mocks.piQuery).not.toHaveBeenCalled()
    }

    mocks.configuredEngine = 'pi'
    mocks.codexQuery.mockClear()
    mocks.dshQuery.mockClear()
    mocks.haloQuery.mockClear()
    const piProposals = await proposeMembersViaSdk('Ship the release', 'space-a')
    expect(piProposals).toEqual([])
    expect(mocks.piQuery).not.toHaveBeenCalled()
    expect(mocks.piCreateSession).not.toHaveBeenCalled()
    expect(mocks.codexQuery).not.toHaveBeenCalled()
    expect(mocks.dshQuery).not.toHaveBeenCalled()
    expect(mocks.haloQuery).not.toHaveBeenCalled()
  })

  it('declines memory consolidation on Pi (MCP move server) before dispatch without switching to Halo', async () => {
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
