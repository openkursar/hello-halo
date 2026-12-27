/**
 * Turn observer tests — the engine-agnostic mapping from normalized CC
 * frames to the normalized trace model.
 *
 * The exporter and settings modules are mocked: these tests pin the frame
 * mapping, the missing-information contract, id uniqueness/embedding, and the
 * digital-human scope plumbing — not the wire protocols.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'

const exporterExport = vi.hoisted(() => vi.fn().mockResolvedValue(undefined))
const getExporterMock = vi.hoisted(() => vi.fn(() => ({
  kind: 'langfuse',
  export: exporterExport,
  dispose: vi.fn().mockResolvedValue(undefined),
})))
const resolveMock = vi.hoisted(() => vi.fn((): import('../../../../../src/main/services/agent/observability/observability-settings').ResolvedObservability => ({
  enabled: true,
  config: { baseUrl: 'http://lf', publicKey: 'pk', secretKey: 'sk' },
  format: 'langfuse',
})))
const availabilityMock = vi.hoisted(() => vi.fn().mockResolvedValue([
  { engineId: 'halo', available: true, version: '9.9.9', fingerprint: '' },
]))

vi.mock('../../../../../src/main/services/agent/observability/exporter', () => ({ getExporter: getExporterMock, discardScopeQueue: vi.fn() }))
vi.mock('../../../../../src/main/services/agent/observability/observability-settings', () => ({
  resolveObservability: resolveMock,
  redactedPublicKey: vi.fn(() => '(pk…)'),
}))
vi.mock('../../../../../src/main/services/agent/engine-availability', () => ({ getEngineAvailability: availabilityMock }))

import { createTurnObserver, deriveAnalyticsSource, __resetEngineVersionMemoForTests } from '../../../../../src/main/services/agent/observability/observer'
import { buildImSessionKey, buildTeamSessionKey } from '../../../../../src/shared/apps/im-keys'
import type { NormalizedTrace } from '../../../../../src/main/services/agent/observability/model'

async function flushed(): Promise<void> {
  // onTurnEnd resolves engineVersion asynchronously before exporting.
  await new Promise(resolve => setTimeout(resolve, 0))
}

function lastTrace(): NormalizedTrace {
  expect(exporterExport).toHaveBeenCalled()
  return exporterExport.mock.calls.at(-1)![0] as NormalizedTrace
}

beforeEach(() => {
  vi.clearAllMocks()
  resolveMock.mockReturnValue({ enabled: true, config: { baseUrl: 'http://lf', publicKey: 'pk', secretKey: 'sk' }, format: 'langfuse' })
})

describe('createTurnObserver', () => {
  it('returns a no-op observer when observability is disabled', async () => {
    resolveMock.mockReturnValue({ enabled: false, config: null, format: 'langfuse' })
    const obs = createTurnObserver({ spaceId: 's', conversationId: 'c', displayModel: 'm' })
    obs.onFrame({ type: 'system', subtype: 'init', session_id: 'x' })
    obs.onTurnEnd({ finalContent: 'hi' })
    await flushed()
    expect(exporterExport).not.toHaveBeenCalled()
  })

  it('maps a full CC-shaped stream to one trace with generation and tool call', async () => {
    const obs = createTurnObserver({
      spaceId: 'space-1',
      conversationId: 'conv-1',
      engineId: 'halo',
      displayModel: 'claude-x',
      messageContent: 'What changed in the last commit?',
    })
    obs.onFrame({ type: 'system', subtype: 'init', session_id: 'sess-42', model: 'claude-x' })
    obs.onFrame({ type: 'user', message: { role: 'user', content: 'What changed in the last commit?' } })
    obs.onFrame({ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-1', model: 'claude-x' } } })
    obs.onFrame({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } })
    obs.onFrame({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Added ' } } })
    obs.onFrame({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'retry logic.' } } })
    obs.onFrame({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } })
    obs.onFrame({ type: 'stream_event', event: { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'tu-1', name: 'Bash' } } })
    obs.onFrame({ type: 'stream_event', event: { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"command":"git log"}' } } })
    obs.onFrame({ type: 'stream_event', event: { type: 'content_block_stop', index: 1 } })
    obs.onFrame({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: 'commit abc', is_error: false }] } })
    obs.onFrame({ type: 'stream_event', event: { type: 'message_delta', usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 3, cache_creation_input_tokens: 2 } } })
    obs.onFrame({ type: 'stream_event', event: { type: 'message_stop' } })
    obs.onFrame({ type: 'result', subtype: 'success', session_id: 'sess-42', usage: { input_tokens: 10, output_tokens: 5 } })
    obs.onTurnEnd({ finalContent: 'Added retry logic.' })
    await flushed()

    const trace = lastTrace()
    expect(trace.sessionId).toBe('sess-42')
    expect(trace.name).toBe('Added retry logic.') // answer's first line wins
    expect(trace.input).toBe('What changed in the last commit?')
    expect(trace.output).toBe('Added retry logic.')
    expect(trace.metadata.engine).toBe('halo')
    expect(trace.metadata.engineVersion).toBe('9.9.9')
    expect(trace.metadata.spaceId).toBe('space-1')
    expect(trace.generations).toHaveLength(1)
    const gen = trace.generations[0]
    expect(gen.model).toBe('claude-x')
    expect(gen.output).toBe('Added retry logic.')
    expect(gen.usage).toEqual({ input: 10, output: 5, total: 15, cacheRead: 3, cacheCreation: 2 })
    expect(trace.toolCalls).toHaveLength(1)
    const tool = trace.toolCalls[0]
    expect(tool.name).toBe('Bash')
    expect(tool.input).toEqual({ command: 'git log' })
    expect(tool.output).toBe('commit abc')
    expect(tool.isError).toBeUndefined()
    expect(tool.generationId).toBe(gen.id)
    // ids are globally unique and embed the trace id (retry-safety contract)
    expect(gen.id).toMatch(new RegExp(`^${trace.id}-gen-\\d+$`))
    expect(tool.id).toMatch(new RegExp(`^${trace.id}-tool-\\d+$`))
  })

  it('dedupes an assistant envelope against the stream_event-built generation', async () => {
    const obs = createTurnObserver({ spaceId: 's', conversationId: 'c', engineId: 'anthropic', displayModel: 'm' })
    obs.onFrame({ type: 'system', subtype: 'init', session_id: 's1' })
    obs.onFrame({ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-9', model: 'claude-x' } } })
    obs.onFrame({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } })
    obs.onFrame({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hello' } } })
    obs.onFrame({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } })
    obs.onFrame({ type: 'assistant', message: { id: 'msg-9', model: 'claude-x', content: [{ type: 'text', text: 'hello' }], usage: { input_tokens: 7, output_tokens: 1 } } })
    obs.onFrame({ type: 'result', subtype: 'success', usage: { input_tokens: 7, output_tokens: 1 } })
    obs.onTurnEnd({ finalContent: 'hello' })
    await flushed()

    const trace = lastTrace()
    expect(trace.generations).toHaveLength(1)
    expect(trace.generations[0].output).toBe('hello') // not doubled
    expect(trace.generations[0].usage).toEqual({ input: 7, output: 1, total: 8 })
  })

  it('maps assistant-envelope-only engines (aggregated, no stream events)', async () => {
    const obs = createTurnObserver({ spaceId: 's', conversationId: 'c', engineId: 'codex', displayModel: 'gpt-x' })
    obs.onFrame({ type: 'system', subtype: 'init', session_id: 's1', model: 'gpt-x' })
    obs.onFrame({ type: 'assistant', message: { id: 'm1', model: 'gpt-x', content: [{ type: 'thinking', thinking: 'plan it' }, { type: 'text', text: 'first' }], usage: { input_tokens: 4, output_tokens: 2 } } })
    obs.onFrame({ type: 'assistant', message: { id: 'm2', model: 'gpt-x', content: [{ type: 'tool_use', id: 'tu-9', name: 'Read', input: { path: 'a.ts' } }, { type: 'text', text: 'second' }], usage: { input_tokens: 40, output_tokens: 20, cache_read_input_tokens: 12 } } })
    obs.onFrame({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-9', content: 'file text', is_error: true }] } })
    obs.onFrame({ type: 'result', subtype: 'success', usage: { input_tokens: 44, output_tokens: 22 } })
    obs.onTurnEnd({ finalContent: 'firstsecond' })
    await flushed()

    const trace = lastTrace()
    expect(trace.generations).toHaveLength(2)
    expect(trace.generations[0].thinking).toBe('plan it')
    expect(trace.generations[1].usage).toEqual({ input: 40, output: 20, total: 60, cacheRead: 12 })
    expect(trace.toolCalls).toHaveLength(1)
    expect(trace.toolCalls[0].input).toEqual({ path: 'a.ts' })
    expect(trace.toolCalls[0].output).toBe('file text')
    expect(trace.toolCalls[0].isError).toBe(true)
    expect(trace.name).toBe('firstsecond')
  })

  it('synthesizes ONE whole-turn generation when only the result carries usage', async () => {
    const obs = createTurnObserver({ spaceId: 's', conversationId: 'c', engineId: 'dsh', displayModel: 'dsh-model' })
    obs.onFrame({ type: 'system', subtype: 'init', session_id: 's1' })
    obs.onFrame({ type: 'user', message: { role: 'user', content: 'hi' } })
    obs.onFrame({ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'whole answer' }] } })
    obs.onFrame({ type: 'result', subtype: 'success', usage: { input_tokens: 11, output_tokens: 3, cache_read_input_tokens: 1, cache_creation_input_tokens: 2 } })
    obs.onTurnEnd({ finalContent: 'whole answer' })
    await flushed()

    const trace = lastTrace()
    expect(trace.generations).toHaveLength(1)
    expect(trace.generations[0].startedAt).toBe(trace.startedAt) // spans the turn
    expect(trace.generations[0].usage).toEqual({ input: 11, output: 3, total: 14, cacheRead: 1, cacheCreation: 2 })
  })

  it('omits usage entirely when the engine reports none — never zeros', async () => {
    const obs = createTurnObserver({ spaceId: 's', conversationId: 'c', engineId: 'halo', displayModel: 'm' })
    obs.onFrame({ type: 'system', subtype: 'init', session_id: 's1' })
    obs.onFrame({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm1' } } })
    obs.onFrame({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } })
    obs.onFrame({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'answer' } } })
    obs.onFrame({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } })
    obs.onFrame({ type: 'stream_event', event: { type: 'message_stop' } })
    obs.onFrame({ type: 'result', subtype: 'success' })
    obs.onTurnEnd({ finalContent: 'answer' })
    await flushed()

    const trace = lastTrace()
    expect(trace.generations[0].usage).toBeUndefined()
    expect('usage' in trace.generations[0]).toBe(false)
  })

  it('reports a tool call without input as name+status only', async () => {
    const obs = createTurnObserver({ spaceId: 's', conversationId: 'c', engineId: 'halo', displayModel: 'm' })
    obs.onFrame({ type: 'system', subtype: 'init', session_id: 's1' })
    obs.onFrame({ type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 'tu-1', name: 'Skill' }] } })
    obs.onFrame({ type: 'result', subtype: 'success' })
    obs.onTurnEnd({ finalContent: '' })
    await flushed()

    const trace = lastTrace()
    expect(trace.toolCalls).toHaveLength(1)
    expect(trace.toolCalls[0].name).toBe('Skill')
    expect('input' in trace.toolCalls[0]).toBe(false)
  })

  it('ignores tool_results inside parent_tool_use_id (Task subagent) frames', async () => {
    const obs = createTurnObserver({ spaceId: 's', conversationId: 'c', engineId: 'anthropic', displayModel: 'm' })
    obs.onFrame({ type: 'system', subtype: 'init', session_id: 's1' })
    obs.onFrame({ type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 'tu-1', name: 'Bash', input: { command: 'ls' } }] } })
    obs.onFrame({ type: 'user', parent_tool_use_id: 'tu-1', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: 'subagent output' }] } })
    obs.onFrame({ type: 'result', subtype: 'success' })
    obs.onTurnEnd({ finalContent: 'done' })
    await flushed()

    const trace = lastTrace()
    expect(trace.toolCalls).toHaveLength(1)
    expect(trace.toolCalls[0].output).toBeUndefined() // subagent frame must not attach
  })

  it('skips export for a quiet empty turn', async () => {
    const obs = createTurnObserver({ spaceId: 's', conversationId: 'c', engineId: 'halo', displayModel: 'm' })
    obs.onFrame({ type: 'system', subtype: 'init', session_id: 's1' })
    obs.onFrame({ type: 'result', subtype: 'success' })
    obs.onTurnEnd({ finalContent: '', endedQuietly: true })
    await flushed()
    expect(exporterExport).not.toHaveBeenCalled()
  })

  it('derives appId/channel for digital-human conversations', async () => {
    const obs = createTurnObserver({
      spaceId: 'space-1',
      conversationId: 'app-chat:dh-1:wecom:direct:room-2',
      engineId: 'halo',
      displayModel: 'm',
    })
    obs.onFrame({ type: 'system', subtype: 'init', session_id: 's1' })
    obs.onFrame({ type: 'user', message: { role: 'user', content: 'hello there' } })
    obs.onFrame({ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'hi!' }] } })
    obs.onFrame({ type: 'result', subtype: 'success' })
    obs.onTurnEnd({ finalContent: 'hi!' })
    await flushed()

    const trace = lastTrace()
    expect(trace.metadata.appId).toBe('dh-1')
    expect(trace.metadata.channel).toBe('wecom')
    expect(trace.name).toBe('hi!') // output first line beats the question
  })

  it('falls back to the question for the trace name when there is no answer', async () => {
    const obs = createTurnObserver({ spaceId: 's', conversationId: 'c', engineId: 'halo', displayModel: 'm' })
    obs.onFrame({ type: 'system', subtype: 'init', session_id: 's1' })
    obs.onFrame({ type: 'user', message: { role: 'user', content: 'Summarize this document for me please' } })
    obs.onFrame({ type: 'result', subtype: 'error_during_execution' })
    obs.onTurnEnd({ finalContent: '', isInterrupted: true })
    await flushed()

    const trace = lastTrace()
    expect(trace.name).toBe('Summarize this document for me please')
  })

  it('produces globally unique ids across observers', async () => {
    const ids = new Set<string>()
    for (let i = 0; i < 200; i++) {
      const obs = createTurnObserver({ spaceId: 's', conversationId: 'c', engineId: 'halo', displayModel: 'm' })
      obs.onFrame({ type: 'assistant', message: { id: `m${i}`, content: [{ type: 'text', text: `t${i}` }] } })
      obs.onFrame({ type: 'result', subtype: 'success' })
      let captured: unknown
      exporterExport.mockImplementationOnce((trace: unknown) => { captured = trace; return Promise.resolve() })
      obs.onTurnEnd({ finalContent: `t${i}` })
      await flushed()
      const trace = captured as NormalizedTrace
      expect(ids.has(trace.id)).toBe(false)
      ids.add(trace.id)
    }
  })
})

describe('engine envelope shapes (regression locks)', () => {
  it('codex: per-block envelopes sharing one message id stay in one open call', async () => {
    // Real codex order: init → message_start → stream events → one aggregate
    // envelope per completed block, ALL with the same message id → tool_result.
    const obs = createTurnObserver({ spaceId: 's', conversationId: 'c', engineId: 'codex', displayModel: 'gpt-x' })
    obs.onFrame({ type: 'system', subtype: 'init', session_id: 's1', model: 'gpt-x' })
    obs.onFrame({ type: 'stream_event', event: { type: 'message_start', message: { id: 'M', model: 'gpt-x' } } })
    obs.onFrame({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } })
    obs.onFrame({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Let me look. ' } } })
    obs.onFrame({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } })
    obs.onFrame({ type: 'assistant', message: { id: 'M', model: 'gpt-x', content: [{ type: 'text', text: 'Let me look. ' }] } }) // suppressed-live duplicate
    obs.onFrame({ type: 'assistant', message: { id: 'M', content: [{ type: 'tool_use', id: 'tu-1', name: 'shell', input: { command: 'ls' } }] } })
    obs.onFrame({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: 'a.ts', is_error: false }] } })
    obs.onFrame({ type: 'assistant', message: { id: 'M', content: [{ type: 'text', text: 'Found it.' }] } })
    obs.onFrame({ type: 'stream_event', event: { type: 'message_delta', usage: { input_tokens: 30, output_tokens: 12 } } })
    obs.onFrame({ type: 'stream_event', event: { type: 'message_stop' } })
    obs.onFrame({ type: 'result', subtype: 'success' })
    obs.onTurnEnd({ finalContent: 'Let me look. Found it.' })
    await flushed()

    const trace = lastTrace()
    expect(trace.generations).toHaveLength(1) // no phantom per-block generations
    expect(trace.generations[0].output).toBe('Let me look. Found it.') // per-block envelopes append into the call
    expect(trace.generations[0].usage).toEqual({ input: 30, output: 12, total: 42 }) // message_delta kept
    expect(trace.toolCalls).toHaveLength(1)
    expect(trace.toolCalls[0].name).toBe('shell')
    expect(trace.toolCalls[0].input).toEqual({ command: 'ls' })
    expect(trace.toolCalls[0].output).toBe('a.ts')
  })

  it('dsh: per-block envelopes with fresh ids continue the open step', async () => {
    // Real dsh order: message_start per step → aggregate envelope per block,
    // each with a NEW id, tool_use included → usage chunk → next step.
    const obs = createTurnObserver({ spaceId: 's', conversationId: 'c', engineId: 'dsh', displayModel: 'dsh-model' })
    obs.onFrame({ type: 'system', subtype: 'init', session_id: 's1', model: 'dsh-model' })
    obs.onFrame({ type: 'stream_event', event: { type: 'message_start', message: { id: 'step-1', model: 'dsh-model' } } })
    obs.onFrame({ type: 'assistant', message: { id: 'dsh-msg-1', content: [{ type: 'text', text: 'checking… ' }] } })
    obs.onFrame({ type: 'assistant', message: { id: 'dsh-msg-2', content: [{ type: 'tool_use', id: 'tu-9', name: 'Read', input: { path: 'a.ts' } }] } })
    obs.onFrame({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-9', content: 'file text', is_error: false }] } })
    obs.onFrame({ type: 'assistant', message: { id: 'dsh-msg-3', content: [{ type: 'text', text: 'done' }] } })
    obs.onFrame({ type: 'stream_event', event: { type: 'message_delta', usage: { input_tokens: 50, output_tokens: 7, cache_read_input_tokens: 4 } } })
    obs.onFrame({ type: 'stream_event', event: { type: 'message_stop' } })
    obs.onFrame({ type: 'result', subtype: 'success' })
    obs.onTurnEnd({ finalContent: 'checking… done' })
    await flushed()

    const trace = lastTrace()
    expect(trace.generations).toHaveLength(1) // the single step, no phantom generations
    expect(trace.generations[0].output).toBe('checking… done')
    expect(trace.generations[0].usage).toEqual({ input: 50, output: 7, total: 57, cacheRead: 4 })
    expect(trace.toolCalls).toHaveLength(1)
    expect(trace.toolCalls[0].generationId).toBe(trace.generations[0].id)
  })

  it('skips assistant and stream_event frames carrying parent_tool_use_id', async () => {
    const obs = createTurnObserver({ spaceId: 's', conversationId: 'c', engineId: 'anthropic', displayModel: 'm' })
    obs.onFrame({ type: 'system', subtype: 'init', session_id: 's1' })
    obs.onFrame({ type: 'assistant', parent_tool_use_id: 'tu-parent', message: { id: 'sub-1', content: [{ type: 'text', text: 'subagent work' }], usage: { input_tokens: 9, output_tokens: 2 } } })
    obs.onFrame({ type: 'stream_event', parent_tool_use_id: 'tu-parent', event: { type: 'message_start', message: { id: 'sub-2' } } })
    obs.onFrame({ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'top-level answer' }] } })
    obs.onFrame({ type: 'result', subtype: 'success' })
    obs.onTurnEnd({ finalContent: 'top-level answer' })
    await flushed()

    const trace = lastTrace()
    expect(trace.generations).toHaveLength(1)
    expect(trace.generations[0].model).not.toBe('sub-1')
    expect(trace.generations[0].output).toBe('top-level answer')
    expect(trace.generations[0].usage).toBeUndefined() // subagent usage never applied
  })

  it('does not double output when a full snapshot envelope follows multi-block stream events', async () => {
    // One call: text("First.") → tool_use → text("Second."). Stream events
    // concatenate blocks directly ("First.Second."); the aggregate envelope
    // joins them with '\n' ("First.\nSecond."). The snapshot must not append.
    const obs = createTurnObserver({ spaceId: 's', conversationId: 'c', engineId: 'halo', displayModel: 'm' })
    obs.onFrame({ type: 'system', subtype: 'init', session_id: 's1' })
    obs.onFrame({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm1', model: 'm' } } })
    obs.onFrame({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } })
    obs.onFrame({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'First.' } } })
    obs.onFrame({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } })
    obs.onFrame({ type: 'stream_event', event: { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'tu-1', name: 'Bash' } } })
    obs.onFrame({ type: 'stream_event', event: { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{}' } } })
    obs.onFrame({ type: 'stream_event', event: { type: 'content_block_stop', index: 1 } })
    obs.onFrame({ type: 'stream_event', event: { type: 'content_block_start', index: 2, content_block: { type: 'text', text: '' } } })
    obs.onFrame({ type: 'stream_event', event: { type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: 'Second.' } } })
    obs.onFrame({ type: 'stream_event', event: { type: 'content_block_stop', index: 2 } })
    obs.onFrame({ type: 'assistant', message: { id: 'm1', model: 'm', content: [{ type: 'text', text: 'First.' }, { type: 'tool_use', id: 'tu-1', name: 'Bash', input: {} }, { type: 'text', text: 'Second.' }], usage: { input_tokens: 3, output_tokens: 2 } } })
    obs.onFrame({ type: 'stream_event', event: { type: 'message_stop' } })
    obs.onFrame({ type: 'result', subtype: 'success' })
    obs.onTurnEnd({ finalContent: 'First.Second.' })
    await flushed()

    const trace = lastTrace()
    expect(trace.generations).toHaveLength(1)
    expect(trace.generations[0].output).toBe('First.Second.') // snapshot must not double
    expect(trace.toolCalls).toHaveLength(1) // tool_use deduped by id
  })

  it('records the turn outcome in metadata.status', async () => {
    const obs = createTurnObserver({ spaceId: 's', conversationId: 'c', engineId: 'halo', displayModel: 'm' })
    obs.onFrame({ type: 'system', subtype: 'init', session_id: 's1' })
    obs.onFrame({ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'partial' }] } })
    obs.onFrame({ type: 'result', subtype: 'error_during_execution' })
    obs.onTurnEnd({ finalContent: 'partial', isInterrupted: true })
    await flushed()
    expect(lastTrace().metadata.status).toBe('interrupted')
  })

  it('honours explicit appId and channel overrides (automation runs)', async () => {
    const obs = createTurnObserver({
      spaceId: 'space-9',
      conversationId: 'app-run:dh-7:run-1',
      engineId: 'halo',
      displayModel: 'unknown',
      messageContent: 'do the scheduled thing',
      appId: 'dh-7',
      channel: 'automation',
    })
    obs.onFrame({ type: 'system', subtype: 'init', session_id: 's1', model: 'halo-x' })
    obs.onFrame({ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'scheduled work done' }] } })
    obs.onFrame({ type: 'result', subtype: 'success' })
    obs.onTurnEnd({ finalContent: 'scheduled work done' })
    await flushed()

    const trace = lastTrace()
    expect(resolveMock).toHaveBeenCalledWith('dh-7') // scope override applied through the app id
    expect(trace.metadata.appId).toBe('dh-7')
    expect(trace.metadata.channel).toBe('automation')
    expect(trace.metadata.spaceId).toBe('space-9')
    expect(trace.metadata.status).toBe('ok')
  })
})

describe('deriveAnalyticsSource', () => {
  it('marks space conversations as agent traffic without appId', () => {
    expect(deriveAnalyticsSource('conv-abc')).toEqual({ source: 'agent' })
  })

  it('parses the two-segment native app-chat form', () => {
    expect(deriveAnalyticsSource('app-chat:dh-1')).toEqual({ source: 'app-chat', appId: 'dh-1', channel: 'native' })
  })

  it('parses the channel-qualified app-chat form', () => {
    expect(deriveAnalyticsSource('app-chat:dh-1:http:direct:chat-1')).toEqual({ source: 'app-chat', appId: 'dh-1', channel: 'http' })
  })
})

describe('usage accounting (shared parser semantics)', () => {
  it('treats all-zero usage frames as absent, never zeros', async () => {
    const obs = createTurnObserver({ spaceId: 's', conversationId: 'c', engineId: 'codex', displayModel: 'm' })
    obs.onFrame({ type: 'system', subtype: 'init', session_id: 's1' })
    obs.onFrame({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm1', model: 'm' } } })
    obs.onFrame({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'answer' } } })
    // codex/dsh emit emptyUsage() on message_delta/result — all-zero.
    obs.onFrame({ type: 'stream_event', event: { type: 'message_delta', usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } })
    obs.onFrame({ type: 'stream_event', event: { type: 'message_stop' } })
    obs.onFrame({ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'answer' }], usage: { input_tokens: 0, output_tokens: 0 } } })
    obs.onFrame({ type: 'result', subtype: 'success', usage: { input_tokens: 0, output_tokens: 0 } })
    obs.onTurnEnd({ finalContent: 'answer' })
    await flushed()
    const trace = lastTrace()
    expect('usage' in trace.generations[0]).toBe(false)
  })

  it('seeds prompt accounting from message_start and merges output-only deltas', async () => {
    const obs = createTurnObserver({ spaceId: 's', conversationId: 'c', engineId: 'anthropic', displayModel: 'm' })
    obs.onFrame({ type: 'system', subtype: 'init', session_id: 's1' })
    obs.onFrame({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm1', model: 'm', usage: { input_tokens: 100, output_tokens: 1, cache_read_input_tokens: 40 } } } })
    // Real Anthropic deltas carry output tokens only; the prompt side must survive.
    obs.onFrame({ type: 'stream_event', event: { type: 'message_delta', usage: { output_tokens: 25 } } })
    obs.onFrame({ type: 'stream_event', event: { type: 'message_stop' } })
    obs.onFrame({ type: 'result', subtype: 'success' })
    obs.onTurnEnd({ finalContent: 'x' })
    await flushed()
    expect(lastTrace().generations[0].usage).toEqual({ input: 100, output: 25, total: 125, cacheRead: 40 })
  })

  it('skips synthetic and error assistant envelopes', async () => {
    const obs = createTurnObserver({ spaceId: 's', conversationId: 'c', engineId: 'anthropic', displayModel: 'm' })
    obs.onFrame({ type: 'system', subtype: 'init', session_id: 's1' })
    obs.onFrame({ type: 'assistant', message: { model: '<synthetic>', content: [{ type: 'text', text: '[Request interrupted by user]' }] } })
    obs.onFrame({ type: 'assistant', error: new Error('rate limit'), message: { id: 'm-err', content: [{ type: 'text', text: 'overloaded' }] } })
    obs.onFrame({ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'real answer' }] } })
    obs.onFrame({ type: 'result', subtype: 'success' })
    obs.onTurnEnd({ finalContent: 'real answer' })
    await flushed()
    const trace = lastTrace()
    expect(trace.generations).toHaveLength(1)
    expect(trace.generations[0].output).toBe('real answer')
  })
})

describe('round-4 boundary behavior', () => {
  it('enriches a streamed tool that captured no input when the aggregate carries it (dsh fallback)', async () => {
    const obs = createTurnObserver({ spaceId: 's', conversationId: 'c', engineId: 'dsh', displayModel: 'm' })
    obs.onFrame({ type: 'system', subtype: 'init', session_id: 's1' })
    obs.onFrame({ type: 'stream_event', event: { type: 'message_start', message: { id: 'step-1', model: 'm' } } })
    obs.onFrame({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu-1', name: 'todo' } } })
    obs.onFrame({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } })
    // The aggregate envelope arrives with the full input the stream never delta'd.
    obs.onFrame({ type: 'assistant', message: { id: 'agg-1', content: [{ type: 'tool_use', id: 'tu-1', name: 'todo', input: { todos: [] } }] } })
    obs.onFrame({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: 'done', is_error: false }] } })
    obs.onFrame({ type: 'result', subtype: 'success' })
    obs.onTurnEnd({ finalContent: '' })
    await flushed()
    const trace = lastTrace()
    expect(trace.toolCalls).toHaveLength(1) // enriched, not duplicated
    expect(trace.toolCalls[0].input).toEqual({ todos: [] })
    expect(trace.toolCalls[0].output).toBe('done')
  })

  it('records an error thought after partial output as interrupted, not ok', async () => {
    const obs = createTurnObserver({ spaceId: 's', conversationId: 'c', engineId: 'halo', displayModel: 'm' })
    obs.onFrame({ type: 'system', subtype: 'init', session_id: 's1' })
    obs.onFrame({ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'partial work' }] } })
    obs.onFrame({ type: 'result', subtype: 'success' })
    obs.onTurnEnd({ finalContent: 'partial work', hasErrorThought: true })
    await flushed()
    expect(lastTrace().metadata.status).toBe('interrupted')
  })

  it('binds the turn start at the first frame, not construction (idle wait excluded)', async () => {
    const obs = createTurnObserver({ spaceId: 's', conversationId: 'c', engineId: 'halo', displayModel: 'm' })
    const before = Date.now()
    await new Promise(r => setTimeout(r, 60)) // idle wait between construction and turn
    const turnStart = Date.now()
    obs.onFrame({ type: 'system', subtype: 'init', session_id: 's1' })
    obs.onFrame({ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'hi' }] } })
    obs.onFrame({ type: 'result', subtype: 'success' })
    obs.onTurnEnd({ finalContent: 'hi' })
    await flushed()
    const trace = lastTrace()
    expect(before).toBeLessThanOrEqual(Date.parse(trace.startedAt))
    expect(Date.parse(trace.startedAt)).toBeGreaterThanOrEqual(turnStart - 5) // idle excluded
  })

  it('resolves the digital-human owner for every supported chat key shape', async () => {
    const cases: Array<[string, string, string | undefined]> = [
      ['app-chat:dh-9', 'dh-9', 'native'],                    // native default
      [buildImSessionKey('dh-9', 'wecom', 'direct', 'room-1'), 'dh-9', 'wecom'], // IM channel via the production helper
      [buildTeamSessionKey('dh-9', 'team-1', 'epoch-2'), 'dh-9', 'team'], // team channel via the production helper
    ]
    for (const [conversationId, appId, channel] of cases) {
      exporterExport.mockClear()
      const obs = createTurnObserver({ spaceId: 's', conversationId, engineId: 'halo', displayModel: 'm' })
      obs.onFrame({ type: 'system', subtype: 'init', session_id: 's1' })
      obs.onFrame({ type: 'assistant', message: { id: `m-${appId}`, content: [{ type: 'text', text: 'ok' }] } })
      obs.onFrame({ type: 'result', subtype: 'success' })
      obs.onTurnEnd({ finalContent: 'ok' })
      await flushed()
      expect(resolveMock).toHaveBeenCalledWith(appId)
      const trace = exporterExport.mock.calls.at(-1)![0] as NormalizedTrace
      expect(trace.metadata.appId).toBe(appId)
      expect(trace.metadata.channel).toBe(channel)
    }
  })
})

describe('engine version enrichment', () => {
  it('probes availability once per engine, not once per turn', async () => {
    availabilityMock.mockClear()
    __resetEngineVersionMemoForTests()
    for (let i = 0; i < 3; i++) {
      const obs = createTurnObserver({ spaceId: 's', conversationId: 'c', engineId: 'codex', displayModel: 'm' })
      obs.onFrame({ type: 'system', subtype: 'init', session_id: 's1' })
      obs.onFrame({ type: 'assistant', message: { id: `m${i}`, content: [{ type: 'text', text: `t${i}` }] } })
      obs.onFrame({ type: 'result', subtype: 'success' })
      obs.onTurnEnd({ finalContent: `t${i}` })
      await flushed()
    }
    expect(availabilityMock.mock.calls.length).toBe(1) // memoized across turns
    const traces = exporterExport.mock.calls.map(c => c[0] as NormalizedTrace)
    expect(traces.every(t => t.metadata.engineVersion === '9.9.9')).toBe(true)
  })
})
