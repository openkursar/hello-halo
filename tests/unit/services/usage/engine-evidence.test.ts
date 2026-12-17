import { describe, expect, it } from 'vitest'
import { claudeFileUsage } from '../../../../src/main/services/agent/cc/usage-hooks'
import { codexToolUsage, countPatchLines } from '../../../../src/main/services/agent/codex/usage'
import { dshToolUsage } from '../../../../src/main/services/agent/dsh/usage'
import { createUsageCollector } from '../../../../src/main/services/usage/collector'
import type { UsageFact, UsageContext } from '../../../../src/main/services/usage/facts'
import type { UsageDispatchFact } from '../../../../src/main/openai-compat-router'

const context: UsageContext = { workKind: 'space_chat', channel: 'desktop', trigger: 'user_message', initiator: 'owner', conversationId: 'example' }

function harness(engine: 'halo' | 'anthropic' | 'codex', routed: boolean) {
  const facts: UsageFact[] = []
  let at = 100
  const collector = createUsageCollector(fact => facts.push(fact), () => at)
  const { observer } = collector
  observer.opened({ key: 'engine', engine, routed, kind: 'session' })
  const send = () => observer.attached?.('engine', { context })
  const frame = (message: unknown) => observer.frame('engine', message)
  const init = () => frame({ type: 'system', subtype: 'init' })
  const stop = () => frame({ type: 'result', usage: { input_tokens: 1000, output_tokens: 1000 } })
  return { collector, facts, frame, init, send, stop, clock: (time: number) => { at = time } }
}

describe('engine observations', () => {
  it.each([true, false])('uses one authority for Claude Code calls (routed: %s)', routed => {
    const h = harness('anthropic', routed)
    h.send(); h.init()
    h.frame({ type: 'stream_event', event: { type: 'message_start', message: { id: 'provider-id', model: 'model', usage: { input_tokens: 10, output_tokens: 0 } } } })
    h.clock(110)
    h.frame({ type: 'stream_event', event: { type: 'message_delta', usage: { output_tokens: 9 } } })
    h.frame({ type: 'stream_event', event: { type: 'message_stop' } })
    h.stop()
    const attempts = h.facts.filter(f => f.kind === 'model_attempt')
    expect(attempts).toHaveLength(routed ? 0 : 1)
    if (!routed) expect(attempts[0].payload).toMatchObject({ authority: 'engine_stream', startedAt: null, outcome: 'succeeded',
      usage: { input: { value: 10 }, output: { value: 9 }, cacheRead: { value: null } } })
    expect(h.facts.filter(f => f.kind === 'usage_observation')).toHaveLength(1)
  })

  it('binds an early router completion and a late earlier-turn completion without creating turns', () => {
    const h = harness('codex', true)
    const routed = (requestId: string, startedAt: number, endedAt: number) => ({ requestId, startedAt, endedAt,
      sessionKey: 'engine', requestIdSource: 'router_minted', attempt: 1, dispatch: 1, dispatchReason: 'initial',
      outcome: 'succeeded', usageWire: 'anthropic', usageRaw: { input_tokens: 100 }, usageZeroFilled: {}, usageEstimateValues: {},
      requestedModel: 'model' }) as UsageDispatchFact
    h.send(); h.clock(120)
    h.collector.dispatch(routed('early', 110, 119))
    expect(h.facts).toHaveLength(0)
    h.init(); h.clock(150); h.stop()
    h.clock(160); h.send(); h.init()
    h.collector.dispatch(routed('late', 140, 165))
    const entries = h.facts.filter(f => f.kind === 'model_dispatch')
    expect(entries).toHaveLength(2)
    expect(entries[0].segmentId).toBe(entries[1].segmentId)
    expect(h.facts.filter(f => f.kind === 'segment_started')).toHaveLength(2)
  })

  it('does not recover late dispatches from before clear or from the rest of the cleared turn', () => {
    const h = harness('halo', true)
    const dispatch = (startedAt: number) => h.collector.dispatch({ startedAt, endedAt: 240,
      sessionKey: 'engine', requestIdSource: 'sdk_header', requestId: `r${startedAt}`, attempt: 1, dispatch: 1,
      dispatchReason: 'initial', outcome: 'succeeded', usageWire: 'anthropic', usageRaw: { input_tokens: 120 },
      usageZeroFilled: {}, requestedModel: 'model' } as UsageDispatchFact)
    h.send(); h.init(); h.clock(150); h.collector.reset(); h.facts.length = 0
    h.clock(180); dispatch(125); dispatch(165); h.stop()
    h.clock(200); h.send(); h.init(); h.clock(245); dispatch(125); dispatch(170); dispatch(220)
    expect(h.facts.filter(f => f.kind === 'model_dispatch')).toMatchObject([{ requestId: 'r220' }])
    expect(h.facts.filter(f => f.kind === 'activity_started')).toHaveLength(1)
  })

  it('attributes an out-of-turn Bash terminal receipt only to its launch in either arrival order', () => {
    for (const terminalFirst of [true, false]) {
      const h = harness('halo', false)
      h.send(); h.init()
      const terminal = { type: 'system', subtype: 'background_task', v: 1, background_task_id: 'task', ended_at: 110, outcome: 'failed', exit_code: 9 }
      if (terminalFirst) h.frame(terminal)
      h.frame({ type: 'system', subtype: 'tool_outcome', v: 1, tool_use_id: 'launcher', tool_name: 'Bash', outcome: 'succeeded', background_task_id: 'task' })
      h.stop(); h.clock(120); h.send(); h.init()
      if (!terminalFirst) h.frame(terminal)
      const tool = h.facts.find(f => f.kind === 'tool_call')
      expect(h.facts.find(f => f.kind === 'background_task')).toMatchObject({ segmentId: tool?.segmentId, toolCallId: 'launcher', payload: { outcome: 'failed', exitCode: 9 } })
    }
  })

  it('associates a persisted partial reply once, before the terminal frame', () => {
    const h = harness('halo', false)
    const { observer } = h.collector
    h.send(); h.init()
    const partial = observer.captureReply!('engine')!
    partial.linkReply('partial')
    h.stop()
    partial.linkReply('unrelated')
    h.clock(140); h.send(); h.init()
    const complete = observer.captureReply!('engine')!
    h.stop(); h.clock(170); h.send(); h.init()
    complete.linkReply('complete')
    const cleared = observer.captureReply!('engine')!
    h.collector.reset()
    cleared.linkReply('cleared')
    const starts = h.facts.filter(fact => fact.kind === 'segment_started')
    expect(h.facts.filter(fact => fact.kind === 'activity_linked')).toEqual([
      expect.objectContaining({ segmentId: starts[0].segmentId, payload: { conversationId: 'example', messageId: 'partial' } }),
      expect.objectContaining({ segmentId: starts[1].segmentId, payload: { conversationId: 'example', messageId: 'complete' } }),
    ])
  })

  it('attributes a post-result IM delivery to its captured team turn, never its successor', () => {
    const h = harness('halo', false)
    const team = { ...context, workKind: 'team', channel: 'im', team: { key: 'office' }, epochId: 'epoch', teamTaskId: 'task' } as const
    h.collector.observer.attached?.('engine', { context: team })
    h.init()
    const start = h.facts.find(f => f.kind === 'segment_started')!
    const reply = h.collector.observer.captureReply!('engine')!
    h.stop()
    h.send(); h.init()
    const send = h.collector.delivery(context, 'im', reply.deliveryKey)!
    send('accepted')
    const unclaimed = h.collector.delivery(context, 'im', null)!
    unclaimed('failed')
    h.collector.reset()
    expect(h.collector.delivery(context, 'im', reply.deliveryKey)).toBeUndefined()
    const records = h.facts.filter(f => f.kind === 'delivery')
    expect(records.map(f => f.payload.state)).toEqual(['requested', 'accepted', 'requested', 'failed'])
    for (const f of records.slice(0, 2)) expect(f).toMatchObject({ activityId: start.activityId, segmentId: start.segmentId, context: team })
    for (const f of records.slice(2)) {
      expect(f.activityId).toBeUndefined()
      expect(f.segmentId).toBeUndefined()
    }
  })

  it('keeps a delayed delivery on its originating turn and fences completions across clear', () => {
    const h = harness('halo', false)
    h.send(); h.init()
    const first = h.collector.delivery(context, 'conversation')!
    first('accepted')
    h.stop(); h.clock(140); h.send(); h.init()
    first('delivered')
    first('failed')
    const second = h.collector.delivery(context, 'conversation')!
    h.collector.reset()
    second('failed')
    const records = h.facts.filter((fact): fact is UsageFact<'delivery'> => fact.kind === 'delivery')
    expect(records.map(fact => fact.payload.state)).toEqual(['requested', 'accepted', 'delivered', 'requested'])
    expect(records[0].segmentId).toBe(records[2].segmentId)
    expect(records[0].payload.deliveryId).toBe(records[2].payload.deliveryId)
    expect(records[3].segmentId).not.toBe(records[0].segmentId)
  })

  it('uses applied patch and tool results, not file inventories', () => {
    const patch = '@@ -1,2 +1,2 @@\n unchanged\n-before\n+after\n'
    expect(countPatchLines(patch)).toEqual({ added: 1, removed: 1 })
    expect(countPatchLines('@@ -1 +1 @@\n+truncated')).toBeUndefined()
    expect(codexToolUsage({ type: 'fileChange', status: 'completed', changes: [{ path: 'x', diff: patch }] }, 'c', 'Edit', 30, 90))
      .toEqual(expect.arrayContaining([expect.objectContaining({ subtype: 'file_change', added: 1, removed: 1 })]))
    const added = { path: 'added', kind: { type: 'add' as const }, diff: '+literal\nsecond\n' }
    const removed = { path: 'removed', kind: { type: 'delete' as const }, diff: 'last line has no newline' }
    const moved = { path: 'moved', kind: { type: 'update' as const, move_path: 'new' }, diff: `${patch}\n\nMoved to: new` }
    const changes = codexToolUsage({ type: 'fileChange', status: 'completed', changes: [added, removed, moved] }, 'c', 'Edit', 30, 90)
    expect(changes.slice(1)).toEqual([
      expect.objectContaining({ subtype: 'file_change', path: 'added', added: 2, removed: 0 }),
      expect.objectContaining({ subtype: 'file_change', path: 'removed', added: 0, removed: 1 }),
      expect.objectContaining({ subtype: 'file_change', path: 'moved', added: 1, removed: 1 }),
    ])
    expect(codexToolUsage({ type: 'fileChange', status: 'failed', changes: [added] }, 'c', 'Edit', 30, 90)).toHaveLength(1)
    expect(claudeFileUsage('Write', { tool_response: { type: 'create', filePath: 'x', content: 'one\ntwo\n' } }))
      .toEqual({ path: 'x', method: 'write', added: 2, removed: 0 })
    const result = dshToolUsage({ name: 'edit' }, 'd', 'Edit', { meta: { diffs: [{ path: 'x', oldText: 'a\n', newText: 'b\n' }] } }, 90, false)
    expect(result.at(-1)).toMatchObject({ subtype: 'file_change', added: 1, removed: 1, path: 'x' })
    expect(result.at(-1)).not.toHaveProperty('oldText')
    expect(dshToolUsage({ name: 'edit' }, 'd', 'Edit', { meta: {} }, 90, false).at(-1)).toMatchObject({ subtype: 'usage_gap' })
  })
})
