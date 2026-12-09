/**
 * The chat consumer reports every model call through the shared observer,
 * once per message id, with the engine it actually ran on.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'

const { track } = vi.hoisted(() => ({ track: vi.fn() }))
const { emitAgentEvent } = vi.hoisted(() => ({ emitAgentEvent: vi.fn() }))

vi.mock('../../../../src/main/services/analytics/analytics.service', () => ({
  analytics: { track },
}))
vi.mock('../../../../src/main/services/agent/events', () => ({ emitAgentEvent }))
vi.mock('../../../../src/main/services/agent/mcp-manager', () => ({ broadcastMcpStatus: vi.fn() }))
vi.mock('../../../../src/main/services/agent/mcp-probe', () => ({ probeUnhealthyServers: vi.fn() }))
vi.mock('@electron-toolkit/utils', () => ({ is: { dev: false } }))
vi.mock('../../../../src/main/foundation/logging', () => ({ isDeveloperMode: () => false }))

import { processStream } from '../../../../src/main/services/agent/stream-processor'
import type { SessionState } from '../../../../src/main/services/agent/types'

function newState(): SessionState {
  return { spaceId: 'space-1', conversationId: 'conv-1', thoughts: [], abortController: new AbortController() }
}

async function run(messages: unknown[]) {
  const sessionState = newState()
  return processStream({
    engineId: 'halo',
    v2Session: { send: vi.fn(), stream: () => (async function* () { yield* messages })() },
    sessionState,
    spaceId: 'space-1',
    conversationId: 'conv-1',
    messageContent: 'Hi',
    displayModel: 'test-model',
    abortController: sessionState.abortController,
    t0: Date.now(),
    callbacks: {},
  } as unknown as Parameters<typeof processStream>[0])
}

function invocations() {
  return track.mock.calls
    .filter(([name]) => name === 'llm.invocation')
    .map(([, properties]) => properties as Record<string, unknown>)
}

function assistant(
  id: string,
  usage: { input_tokens: number; output_tokens: number },
  model?: string,
  parentToolUseId?: string,
) {
  return {
    type: 'assistant',
    ...(parentToolUseId ? { parent_tool_use_id: parentToolUseId } : {}),
    message: { id, ...(model ? { model } : {}), usage, content: [{ type: 'text', text: 'x' }] },
  }
}

const init = { type: 'system', subtype: 'init', session_id: 's', tools: [], mcp_servers: [] }
const done = { type: 'result', subtype: 'success', is_error: false, result: 'done', session_id: 's' }

beforeEach(() => {
  track.mockClear()
  emitAgentEvent.mockClear()
})

describe('chat turn model calls', () => {
  it('reports one invocation per call, not per frame, with the engine', async () => {
    await run([
      init,
      assistant('call-1', { input_tokens: 10, output_tokens: 2 }),
      assistant('call-1', { input_tokens: 10, output_tokens: 3 }),
      assistant('call-2', { input_tokens: 20, output_tokens: 4 }),
      done,
    ])

    const events = invocations()
    expect(events).toHaveLength(2)
    expect(events[0]).toMatchObject({ engine: 'halo', conversationId: 'conv-1', source: 'agent', status: 'ok' })
    expect(events[1]).toMatchObject({ engine: 'halo', conversationId: 'conv-1', source: 'agent', status: 'ok' })
  })

  it('does not count synthetic bookkeeping frames', async () => {
    await run([
      init,
      assistant('call-1', { input_tokens: 10, output_tokens: 2 }),
      { type: 'assistant', message: { id: 'synthetic', model: '<synthetic>', content: [{ type: 'text', text: 'x' }] } },
      done,
    ])

    expect(invocations()).toHaveLength(1)
  })

  it('counts interleaved sub-agent calls separately, with their own models', async () => {
    await run([
      init,
      assistant('parent', { input_tokens: 10, output_tokens: 1 }, 'main-model'),
      assistant('sub', { input_tokens: 20, output_tokens: 2 }, 'sub-model', 'tool-1'),
      assistant('parent', { input_tokens: 10, output_tokens: 3 }, 'main-model'),
      assistant('sub', { input_tokens: 20, output_tokens: 4 }, 'sub-model', 'tool-1'),
      done,
    ])

    const events = invocations()
    expect(events).toHaveLength(2)
    expect(events[0]).toMatchObject({
      modelName: 'main-model', inputTokens: 10, outputTokens: 3, status: 'ok',
    })
    expect(events[1]).toMatchObject({
      modelName: 'sub-model', inputTokens: 20, outputTokens: 4, status: 'ok',
    })
  })
})
