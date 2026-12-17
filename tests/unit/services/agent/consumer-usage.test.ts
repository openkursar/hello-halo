import { afterEach, describe, expect, it, vi } from 'vitest'
import { startConsumer, type ConsumerHandle } from '../../../../src/main/services/agent/session-consumer'
import { attachSdkUsage, prepareSdkObservation, setSdkFrameObserver } from '../../../../src/main/services/agent/sdk-frame-observer'
import { createUsageCollector } from '../../../../src/main/services/usage/collector'
import type { UsageFact } from '../../../../src/main/services/usage/facts'

vi.mock('../../../../src/main/services/agent/events', () => ({ emitAgentEvent: vi.fn() }))
const { track } = vi.hoisted(() => ({ track: vi.fn().mockResolvedValue(undefined) }))
vi.mock('../../../../src/main/services/analytics/analytics.service', () => ({ analytics: { track } }))
vi.mock('../../../../src/main/services/agent/mcp-manager', () => ({ broadcastMcpStatus: vi.fn() }))
vi.mock('../../../../src/main/services/agent/mcp-probe', () => ({ probeUnhealthyServers: vi.fn() }))
vi.mock('../../../../src/main/services/agent/session-manager', () => ({
  createSessionState: (spaceId: string, conversationId: string, abortController: AbortController) => ({ spaceId, conversationId, abortController, thoughts: [] }),
  markTurnInitReceived: vi.fn(), consumePendingRebuild: () => true, failPendingSessionTurns: () => false, noteSessionMcpStatus: vi.fn(),
}))
vi.mock('../../../../src/main/foundation/logging', () => ({ isDeveloperMode: () => false }))

afterEach(() => setSdkFrameObserver())

describe('owned chat execution → usage', () => {
  it('keeps model, tool and skill receipts out of chat and does not re-count their display frames', async () => {
    const facts: UsageFact[] = []
    setSdkFrameObserver(createUsageCollector(fact => facts.push(fact)).observer)
    const { observation } = prepareSdkObservation({}, 'halo', 'session')
    const conversationId = 'app-chat:app-1:wecom-bot:group:chat-9'
    const frames = async function* () {
      yield { type: 'system', subtype: 'init', session_id: 'engine', tools: ['Skill'], mcp_servers: [] }
      yield { type: 'assistant', message: { id: 'first', content: [{ type: 'tool_use', name: 'Skill', id: 'skill-1', input: { skill: 'review' } }] } }
      yield { type: 'system', subtype: 'request_attempt', v: 1, request_id: 'request-1', attempt: 1,
        model: 'model', outcome: 'succeeded', usage_raw: { input: 31, output: 5 } }
      yield { type: 'system', subtype: 'skill_load', v: 1, tool_use_id: 'skill-1', entry_mode: 'agent_tool', name: 'review', outcome: 'loaded' }
      yield { type: 'system', subtype: 'tool_outcome', v: 1, tool_use_id: 'skill-1', tool_name: 'Skill', outcome: 'succeeded' }
      yield { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'skill-1', content: 'loaded' }] } }
      yield { type: 'assistant', message: { id: 'second', content: [{ type: 'text', text: 'done' }], usage: { input_tokens: 42, output_tokens: 1 } } }
      yield { type: 'system', subtype: 'request_attempt', v: 1, request_id: 'request-2', attempt: 1,
        model: 'model', outcome: 'succeeded', usage_raw: { input: 42, output: 12 } }
      yield { type: 'result', subtype: 'success', is_error: false, result: 'done', session_id: 'engine' }
    }
    const session = { usageKey: observation!.key, send: vi.fn(), close: vi.fn(), stream: () => observation!.stream(frames()) }
    attachSdkUsage(session, { context: { workKind: 'human_chat', trigger: 'im_message', initiator: 'owner',
      channel: 'im', conversationId, app: { key: 'app-1' } } })
    const onRawMessage = vi.fn()
    const onTurnComplete = vi.fn()
    const consumer = startConsumer(session, { engineId: 'halo', conversationId, displayModel: 'model', spaceId: 'space', sink: { onRawMessage, onTurnComplete } })
    try {
      await vi.waitFor(() => expect(consumer.isRunning).toBe(false))
      expect(onTurnComplete).toHaveBeenCalledOnce()
      expect(onRawMessage.mock.calls.map(([frame]) => frame.type)).toEqual(['system', 'assistant', 'user', 'assistant', 'result'])
      expect(facts.filter(f => f.kind === 'model_attempt')).toMatchObject([
        { requestId: 'request-1', payload: { engine: 'halo', usage: { input: { value: 31 }, output: { value: 5 } } } },
        { requestId: 'request-2', payload: { engine: 'halo', usage: { input: { value: 42 }, output: { value: 12 } } } },
      ])
      expect(facts.filter(f => f.kind === 'tool_call')).toMatchObject([{
        toolCallId: 'skill-1', context: { app: { key: 'app-1' }, channel: 'im' }, payload: { outcome: 'succeeded', excludedFromTotal: true },
      }])
      expect(facts.filter(f => f.kind === 'skill_load')).toMatchObject([{
        toolCallId: 'skill-1', payload: { skill: { name: 'review' }, outcome: 'loaded' },
      }])
      expect(JSON.stringify(facts)).not.toContain('chat-9')
      expect(track).not.toHaveBeenCalled()
    } finally { consumer.stop(); observation!.end('closed') }
  })

  it.each([
    ['user', 'Operation was aborted', true, 'cancelled', 'user_stop', undefined],
    ['internal', 'Operation was aborted', true, 'succeeded', 'internal_stop', undefined],
    ['controller', 'Operation was aborted', true, 'cancelled', 'controller_stop', undefined],
    ['user', 'API Error: quota exceeded', true, 'failed', 'error', undefined],
    [undefined, '', false, 'unknown', 'internal_stop', undefined],
    ['internal', 'API Error: stopped after asking', true, 'succeeded', 'internal_stop', 'question_delivered'],
    ['controller', 'Operation was aborted', true, 'failed', 'timeout', 'deadline'],
  ] as const)('records stop=%s, receipt=%s from the actual consumer', async (reason, message, isError, outcome, endedBy, termination) => {
    const facts: UsageFact[] = []
    const { observer } = createUsageCollector(fact => facts.push(fact))
    setSdkFrameObserver(observer)
    const { observation } = prepareSdkObservation({ usageContext: { context: { workKind: 'space_chat', trigger: 'user_message', initiator: 'owner',
      channel: 'desktop', conversationId: 'chat', workspace: { key: 'space' } } } }, 'halo', 'session')
    let consumer: ConsumerHandle
    const frames = async function* () {
      yield { type: 'system', subtype: 'init', session_id: 'engine', tools: [], mcp_servers: [] }
      if (reason) consumer.getActiveSessionState()!.abortController.abort(reason)
      yield { type: 'result', subtype: 'error_during_execution', is_error: isError, result: message, errors: message ? [message] : [],
        session_id: 'engine', usage: { input_tokens: 17, output_tokens: 3 } }
    }
    const session = { usageKey: observation!.key, send: vi.fn(), close: vi.fn(), stream: () => observation!.stream(frames()) }
    const onTurnComplete = vi.fn()
    consumer = startConsumer(session, { engineId: 'halo', conversationId: 'chat', displayModel: 'model', spaceId: 'space', sink: { onTurnComplete, turnTermination: () => termination } })
    try {
      await vi.waitFor(() => expect(consumer.isRunning).toBe(false))
      expect(onTurnComplete).toHaveBeenCalledOnce()
      expect(facts.filter(f => f.kind === 'activity_ended')).toMatchObject([{ payload: { endedBy, outcome } }])
      expect(facts.filter(f => f.kind === 'segment_ended')).toMatchObject([{ payload: { endedBy } }])
      expect(facts.filter(f => f.kind === 'usage_observation')).toMatchObject([{ payload: { cumulative: { input: { value: 17 }, output: { value: 3 } } } }])
    } finally { consumer.stop(); observation!.end('closed') }
  })
})
