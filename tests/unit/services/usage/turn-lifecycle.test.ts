import { afterEach, describe, expect, it } from 'vitest'
import { attachSdkUsage, claimSdkUsageTurn, setSdkFrameObserver } from '../../../../src/main/services/agent/sdk-frame-observer'
import { createUsageCollector } from '../../../../src/main/services/usage/collector'
import type { UsageContext, UsageFact } from '../../../../src/main/services/usage/facts'

const context: UsageContext = { workKind: 'team', app: { key: 'lead' }, workspace: { key: 'space' }, team: { key: 'team' },
  conversationId: 'conversation', epochId: 'epoch', teamTaskId: 'task', trigger: 'im_message', channel: 'im', initiator: 'guest' }
const success = { wasAborted: false, drainTimedOut: false, isInterrupted: false, reachedMaxTurns: false, hasErrorThought: false }
const abortReceipt = { type: 'result', subtype: 'error_during_execution', is_error: true,
  result: 'Operation was aborted', errors: ['Operation was aborted'], usage: { input_tokens: 6 } }

function harness() {
  let at = 100
  const facts: UsageFact[] = []
  const collector = createUsageCollector(fact => facts.push(fact), () => at)
  const session = { usageKey: 'session' }
  const { observer } = collector
  setSdkFrameObserver(observer)
  observer.opened({ key: session.usageKey, engine: 'halo', kind: 'session', routed: false })
  const attach = (input = context) => attachSdkUsage(session, { context: input, queuedAt: at - 10, preparingAt: at - 5 })
  const init = () => { observer.frame(session.usageKey, { type: 'system', subtype: 'init' }); return claimSdkUsageTurn(session)! }
  return { collector, facts, attach, init, frame: (message: unknown) => observer.frame(session.usageKey, message), clock: (time: number) => { at = time } }
}

afterEach(() => setSdkFrameObserver())

describe('persistent chat usage', () => {
  it.each([
    ['user stop', { ...success, wasAborted: true, stopReason: 'user' as const, isInterrupted: true }, 'cancelled', 'user_stop'],
    ['controller stop', { ...success, wasAborted: true, stopReason: 'controller' as const }, 'cancelled', 'controller_stop'],
    ['internal cut', { ...success, wasAborted: true, stopReason: 'internal' as const }, 'succeeded', 'internal_stop'],
    ['racing provider failure', { ...success, wasAborted: true, stopReason: 'user' as const, hasErrorThought: true }, 'failed', 'error'],
    ['unexpected interruption', { ...success, isInterrupted: true }, 'unknown', 'internal_stop'],
    ['drain timeout without a confirmed execution deadline', { ...success, wasAborted: true, drainTimedOut: true }, 'unknown', 'internal_stop'],
    ['user stop without a drain receipt', { ...success, wasAborted: true, stopReason: 'user' as const, drainTimedOut: true }, 'cancelled', 'user_stop'],
    ['step limit', { ...success, reachedMaxTurns: true }, 'succeeded', 'max_turns'],
    ['normal completion', success, 'succeeded', 'completed'],
  ] as const)('records %s once using the owning consumer', (_label, result, outcome, endedBy) => {
    const h = harness()
    h.attach(); const finish = h.init()
    h.frame(abortReceipt)
    expect(h.facts.filter(f => f.kind === 'usage_observation')).toHaveLength(1)
    expect(h.facts.filter(f => f.kind === 'activity_ended')).toHaveLength(0)
    finish(result); finish(success)
    expect(h.facts.filter(f => f.kind === 'activity_ended')).toMatchObject([{ payload: { outcome, endedBy } }])
    expect(h.facts.filter(f => f.kind === 'segment_ended')).toMatchObject([{ payload: { endedBy } }])
  })

  it('does not invent a user stop for a stream without a host stop receipt', () => {
    const h = harness()
    h.attach(); h.frame({ type: 'system', subtype: 'init' })
    h.frame({ type: 'result', subtype: 'error_during_execution', stop_reason: 'interrupted', is_error: false })
    expect(h.facts.filter(f => f.kind === 'activity_ended')).toMatchObject([{ payload: { outcome: 'unknown', endedBy: 'internal_stop' } }])
  })

  it('preserves the team and conversation for autonomous turns, not the last guest, task or waiting time', () => {
    const h = harness()
    h.attach(); const first = h.init(); first(success)
    h.clock(180_000)
    const autonomous = h.init(); first('error'); autonomous(success)
    const starts = h.facts.filter(f => f.kind === 'activity_started')
    expect(starts).toHaveLength(2)
    expect(starts[1].activityId).not.toBe(starts[0].activityId)
    expect(starts[1]).toMatchObject({ occurredAt: 180_000, payload: { acceptedAt: 180_000 },
      context: { workKind: 'team', team: context.team, app: context.app, workspace: context.workspace, epochId: 'epoch',
        conversationId: 'conversation', trigger: 'system', initiator: 'system', channel: 'internal' } })
    expect(starts[1].context?.teamTaskId).toBeUndefined()
    expect(h.facts.filter(f => f.activityId === starts[1].activityId && f.kind === 'interval')).toHaveLength(0)
    expect(h.facts.filter(f => f.kind === 'recording_gap')).toHaveLength(0)
  })

  it('never attributes an autonomous turn to an input which failed before init', () => {
    const h = harness()
    h.attach(); h.init()(success)
    const discard = h.attach({ ...context, trigger: 'reminder' })!
    discard(); h.clock(1200); h.init()(success)
    expect(h.facts.filter(f => f.kind === 'activity_started').at(-1)).toMatchObject({ context: { trigger: 'system' }, occurredAt: 1200 })
  })

  it('matches init to the same dispatch order as the owning session leases', () => {
    const h = harness()
    h.attach(); h.clock(200)
    const rejected = h.attach({ ...context, trigger: 'reminder' })!
    h.clock(300); h.attach({ ...context, trigger: 'conversation_send' }); rejected()
    h.clock(400); h.init()(success); h.clock(500); h.init()(success)
    expect(h.facts.filter(f => f.kind === 'activity_started')).toMatchObject([
      { context: { trigger: 'im_message' }, occurredAt: 90 },
      { context: { trigger: 'conversation_send' }, occurredAt: 290 },
    ])
  })

  it('records a gap for overflow without moving a newer input onto an earlier turn', () => {
    const h = harness()
    for (let i = 0; i < 32; i++) h.attach()
    const dropped = h.attach({ ...context, trigger: 'conversation_send' })!
    h.attach({ ...context, trigger: 'manual' }); dropped(); dropped()
    for (let i = 0; i < 32; i++) h.init()(success)
    h.attach({ ...context, trigger: 'reminder' }); h.init()(success); h.init()(success)
    h.attach({ ...context, trigger: 'periodic_check' }); h.init()(success)
    expect(h.facts.filter(f => f.kind === 'activity_started').slice(-3).map(f => f.context?.trigger)).toEqual(['system', 'system', 'periodic_check'])
    expect(h.facts.filter(f => f.kind === 'recording_gap')).toHaveLength(3)
  })

  it('keeps queued sends in order across clear without charging the old turn or its waiting time', () => {
    const h = harness()
    h.attach(); const finish = h.init()
    h.clock(120); h.attach({ ...context, trigger: 'reminder' })
    h.clock(130); h.attach({ ...context, trigger: 'manual' })
    h.clock(200); h.collector.reset(); h.facts.length = 0
    h.frame({ type: 'system', subtype: 'request_attempt', v: 1, request_id: 'old', attempt: 1, usage_raw: { input: 120 } })
    h.frame({ type: 'system', subtype: 'tool_outcome', v: 1, tool_name: 'Read', tool_use_id: 'old' })
    h.frame(abortReceipt); finish(success)
    expect(h.facts).toEqual([])
    h.clock(250); h.init()(success); h.clock(300); h.init()(success); h.clock(350); h.init()(success)
    expect(h.facts.filter(f => f.kind === 'activity_started')).toMatchObject([
      { occurredAt: 200, context: { trigger: 'reminder' } }, { occurredAt: 200, context: { trigger: 'manual' } },
      { occurredAt: 350, context: { trigger: 'system', team: context.team } },
    ])
    expect(h.facts.filter(f => f.kind === 'interval').every(f => f.payload.startedAt >= 200)).toBe(true)
  })

  it('fences a send still waiting for its first init, unless its lease is discarded', () => {
    for (const rejected of [true, false]) {
      const h = harness()
      const cancel = h.attach()!
      h.clock(110); h.collector.reset()
      h.clock(120); h.attach({ ...context, trigger: 'manual' })
      if (rejected) cancel()
      else {
        h.frame({ type: 'system', subtype: 'init' })
        h.frame(abortReceipt)
      }
      expect(h.facts).toEqual([])
      h.init()(success)
      expect(h.facts.filter(f => f.kind === 'activity_started')).toMatchObject([{ context: { trigger: 'manual' } }])
    }
  })

  it('fences old terminal callbacks across clear and replacement turns', () => {
    const h = harness()
    h.attach(); const previous = h.init(); h.collector.reset()
    h.attach(); const current = h.init(); previous('error'); current(success)
    expect(h.facts.filter(f => f.kind === 'activity_ended')).toMatchObject([{ payload: { outcome: 'succeeded' } }])
  })
})
