/**
 * Wiring test — pins the observability tap inside processStream: the frames a
 * turn consumes reach the observer and produce exactly one exported trace with
 * the turn's content. Removing the onFrame/onTurnEnd hook calls in
 * stream-processor.ts fails this suite.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'

const exporterExport = vi.hoisted(() => vi.fn().mockResolvedValue(undefined))
const getExporterMock = vi.hoisted(() => vi.fn(() => ({
  kind: 'ingestion',
  export: exporterExport,
  dispose: vi.fn().mockResolvedValue(undefined),
})))
const resolveMock = vi.hoisted(() => vi.fn((): import('../../../../../src/main/services/agent/observability/observability-settings').ResolvedObservability => ({
  enabled: true,
  config: { baseUrl: 'http://lf', publicKey: 'pk', secretKey: 'sk' },
  format: 'ingestion',
})))
const availabilityMock = vi.hoisted(() => vi.fn().mockResolvedValue([
  { engineId: 'halo', available: true, version: '3.2.0', fingerprint: '' },
]))

const { emitAgentEvent } = vi.hoisted(() => ({ emitAgentEvent: vi.fn() }))

vi.mock('../../../../../src/main/services/agent/observability/exporter', () => ({ getExporter: getExporterMock }))
vi.mock('../../../../../src/main/services/agent/observability/observability-settings', () => ({
  resolveObservability: resolveMock,
  redactedPublicKey: vi.fn(() => '(pk…)'),
}))
vi.mock('../../../../../src/main/services/agent/engine-availability', () => ({ getEngineAvailability: availabilityMock }))
vi.mock('../../../../../src/main/services/agent/events', () => ({ emitAgentEvent }))
vi.mock('../../../../../src/main/services/analytics/analytics.service', () => ({
  analytics: { track: vi.fn().mockResolvedValue(undefined) },
}))
vi.mock('../../../../../src/main/services/agent/mcp-manager', () => ({ broadcastMcpStatus: vi.fn() }))
vi.mock('../../../../../src/main/services/agent/mcp-probe', () => ({ probeUnhealthyServers: vi.fn() }))
vi.mock('@electron-toolkit/utils', () => ({ is: { dev: false } }))
vi.mock('../../../../../src/main/foundation/logging', () => ({ isDeveloperMode: () => false }))

import { processStream } from '../../../../../src/main/services/agent/stream-processor'
import type { SessionState } from '../../../../../src/main/services/agent/types'
import type { NormalizedTrace } from '../../../../../src/main/services/agent/observability/model'

function newState(): SessionState {
  return { spaceId: 'space-1', conversationId: 'conv-1', thoughts: [], abortController: new AbortController() }
}

async function run(sessionState: SessionState, messages: unknown[]) {
  return processStream({
    v2Session: {
      send: vi.fn(),
      stream: () => (async function* () {
        for (const message of messages) yield message
      })(),
    },
    sessionState,
    spaceId: 'space-1',
    conversationId: 'conv-1',
    messageContent: 'What is 2+2?',
    displayModel: 'test-model',
    engineId: 'halo',
    abortController: sessionState.abortController,
    t0: Date.now(),
    callbacks: {},
  } as unknown as Parameters<typeof processStream>[0])
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('processStream observability tap', () => {
  it('exports exactly one trace per turn with the turn content', async () => {
    const state = newState()
    await run(state, [
      { type: 'system', subtype: 'init', session_id: 'sess-1', model: 'test-model' },
      { type: 'stream_event', event: { type: 'message_start', message: { id: 'm1', model: 'test-model' } } },
      { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
      { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '2+2 equals 4.' } } },
      { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
      { type: 'stream_event', event: { type: 'message_delta', usage: { input_tokens: 8, output_tokens: 4 } } },
      { type: 'stream_event', event: { type: 'message_stop' } },
      { type: 'assistant', message: { id: 'm1', model: 'test-model', content: [{ type: 'text', text: '2+2 equals 4.' }], usage: { input_tokens: 8, output_tokens: 4 } } },
      { type: 'result', subtype: 'success', session_id: 'sess-1' },
    ])
    await new Promise(r => setTimeout(r, 0))

    expect(exporterExport).toHaveBeenCalledTimes(1)
    const trace = exporterExport.mock.calls[0][0] as NormalizedTrace
    expect(trace.input).toBe('What is 2+2?')
    expect(trace.output).toBe('2+2 equals 4.')
    expect(trace.sessionId).toBe('sess-1')
    expect(trace.metadata.engine).toBe('halo')
    expect(trace.metadata.engineVersion).toBe('3.2.0')
    expect(trace.metadata.status).toBe('ok')
    expect(trace.generations).toHaveLength(1)
    expect(trace.generations[0].usage).toEqual({ input: 8, output: 4, total: 12 })
  })

  it('exports an interrupted trace when the stream throws', async () => {
    const state = newState()
    const throwing = processStream({
      v2Session: {
        send: vi.fn(),
        stream: () => (async function* () {
          yield { type: 'system', subtype: 'init', session_id: 'sess-9', model: 'test-model' }
          yield { type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'partial answer' }] } }
          throw new Error('engine exploded')
        })(),
      },
      sessionState: state,
      spaceId: 'space-1',
      conversationId: 'conv-1',
      messageContent: 'hello',
      displayModel: 'test-model',
      engineId: 'halo',
      abortController: state.abortController,
      t0: Date.now(),
      callbacks: {},
    } as unknown as Parameters<typeof processStream>[0])

    await expect(throwing).rejects.toThrow('engine exploded')
    await new Promise(r => setTimeout(r, 0))

    expect(exporterExport).toHaveBeenCalledTimes(1)
    const trace = exporterExport.mock.calls[0][0] as NormalizedTrace
    expect(trace.metadata.status).toBe('interrupted')
    expect(trace.sessionId).toBe('sess-9')
  })

  it('exports nothing when observability is disabled', async () => {
    resolveMock.mockReturnValueOnce({ enabled: false, config: null, format: 'ingestion' })
    const state = newState()
    await run(state, [
      { type: 'system', subtype: 'init', session_id: 's' },
      { type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'hi' }] } },
      { type: 'result', subtype: 'success' },
    ])
    await new Promise(r => setTimeout(r, 0))
    expect(exporterExport).not.toHaveBeenCalled()
  })
})
