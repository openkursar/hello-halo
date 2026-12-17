import { describe, expect, it } from 'vitest'
import { createUsageCollector } from '../../../../src/main/services/usage/collector'
import type { UsageContext, UsageFact } from '../../../../src/main/services/usage/facts'

function harness() {
  let at = 100
  const facts: UsageFact[] = []
  const collector = createUsageCollector(fact => facts.push(fact), () => at, undefined, undefined, '1.2.3')
  const { observer } = collector
  const context: UsageContext = { workKind: 'automation', runId: 'one', trigger: 'schedule', initiator: 'system', channel: 'internal' }
  const admit = (executionId: string, resumed = false) => collector.observeRun({ kind: 'execution_admitted',
    appId: 'app', runId: 'one', trigger: resumed ? 'continue_followup' : 'schedule', executionId, resumed, at })!
  const attach = (executionId: string, runStopReason?: () => 'user_stop' | 'internal_stop' | undefined) => {
    observer.opened({ key: executionId, engine: 'halo', kind: 'session', routed: false })
    observer.attached!(executionId, { executionId, context, queuedAt: at, preparingAt: at + 5, runStopReason })
    at += 10
  }
  const open = (...args: Parameters<typeof attach>) => {
    attach(...args)
    observer.frame(args[0], { type: 'system', subtype: 'init' })
  }
  return { facts, admit, attach, open, observer, collector, clock: (time: number) => { at = time } }
}

describe('automation execution and engine segment lifetimes', () => {
  it('admits before the engine, uses its reserved first segment, and never repeats preparation on auto-continue', () => {
    const { admit, observer, open, facts, clock } = harness()
    const settle = admit('first')
    expect(facts).toMatchObject([{ eventId: 'as:run:one', occurredAt: 100, payload: { appVersion: '1.2.3', acceptedAt: 100, executionId: 'first' } }])
    open('first')
    observer.frame('first', { type: 'result' })
    clock(500)
    observer.frame('first', { type: 'system', subtype: 'init' })
    observer.frame('first', { type: 'result' })
    observer.ended('first', 'closed')
    expect(facts.filter(f => f.kind === 'activity_ended')).toEqual([])
    settle({ at: 510, outcome: 'succeeded', endedBy: 'completed' })
    settle({ at: 520, outcome: 'failed', endedBy: 'error' })
    const segments = facts.filter(f => f.kind === 'segment_started')
    expect(segments).toMatchObject([{ segmentId: 'first', payload: { executionId: 'first' } }, { payload: { executionId: 'first' } }])
    expect(segments[0].segmentId).not.toBe(segments[1].segmentId)
    expect(facts.filter(f => f.kind === 'interval')).toMatchObject([{ segmentId: 'first', payload: { intervalKind: 'queue' } },
      { segmentId: 'first', payload: { intervalKind: 'session_setup' } }])
    expect(facts.filter(f => f.kind === 'activity_ended')).toMatchObject([{ eventId: 'ae:run:one:first', payload: { outcome: 'succeeded' } }])
    expect(facts.every(f => f.activityId === 'run:one')).toBe(true)
  })

  it('admits a failed setup, waits for a decision after resume, and cancels a later execution even if the engine closed first', () => {
    const { admit, observer, open, facts, clock } = harness()
    admit('setup')({ at: 110, outcome: 'never_ran', endedBy: 'error', reasonCode: 'missing_connections' })
    expect(facts.map(f => f.kind)).toEqual(['activity_started', 'activity_ended'])
    clock(200)
    const waiting = admit('retry', true)
    open('retry')
    const asked = { at: 220, outcome: 'awaiting', endedBy: 'internal_stop' } as const
    observer.finished!('retry', asked); waiting(asked); observer.ended('retry', 'closed')
    clock(300)
    const answer = admit('answer', true)
    open('answer', () => 'user_stop'); observer.ended('answer', 'closed')
    answer({ at: 320, outcome: 'cancelled', endedBy: 'user_stop' })
    expect(facts.filter(f => f.kind === 'activity_started')).toHaveLength(1)
    expect(facts.filter(f => f.kind === 'activity_resumed').map(f => f.payload.executionId)).toEqual(['retry', 'answer'])
    expect(facts.filter(f => f.kind === 'activity_ended').map(f => [f.payload.executionId, f.payload.outcome])).toEqual([
      ['setup', 'never_ran'], ['answer', 'cancelled']])
    expect(facts.filter(f => f.kind === 'segment_ended').map(f => [f.segmentId, f.payload.endedBy])).toEqual([
      ['retry', 'internal_stop'], ['answer', 'user_stop']])
  })

  it('retains provider failure over a racing stop, but not the engine acknowledgement or an unexplained interruption', () => {
    const { admit, observer, open, facts } = harness()
    for (const [id, stopped, frame] of [
      ['error', true, { subtype: 'error_during_execution', is_error: true, result: 'provider refused', errors: ['provider refused'] }],
      ['stop', true, { subtype: 'error_during_execution', is_error: true, result: 'Operation was aborted', errors: ['Operation was aborted'] }],
      ['cc-stop', true, { subtype: 'error_during_execution', is_error: true, terminal_reason: 'aborted_tools' }],
      ['unexplained', false, { subtype: 'error_during_execution', is_error: false }],
    ] as const) {
      admit(id, id !== 'error'); open(id, () => stopped ? 'user_stop' : undefined)
      observer.frame(id, { type: 'result', ...frame }); observer.ended(id, 'closed')
    }
    expect(facts.filter(f => f.kind === 'segment_ended').map(f => f.payload.endedBy)).toEqual(['error', 'user_stop', 'user_stop', 'internal_stop'])
  })

  it('settles a confirmed escalation cut without turning the final engine error into a failed segment', () => {
    const { admit, observer, open, facts } = harness()
    const settle = admit('asked')
    open('asked', () => 'internal_stop')
    observer.frame('asked', { type: 'result', subtype: 'error_during_execution', is_error: true, result: 'error during shutdown' })
    settle({ at: 120, outcome: 'awaiting', endedBy: 'internal_stop' })
    observer.ended('asked', 'closed')
    expect(facts.filter(f => f.kind === 'segment_ended')).toMatchObject([{ payload: { endedBy: 'internal_stop' } }])
    expect(facts.filter(f => f.kind === 'activity_ended')).toEqual([])
  })

  it('keeps slash command receipts distinct across successive follow-ups to the same run', () => {
    const { admit, attach, observer, facts } = harness()
    for (const id of ['first', 'second']) {
      const finish = admit(id, true)
      attach(id)
      observer.frame(id, { type: 'system', subtype: 'skill_load', v: 1, name: 'review', entry_mode: 'user_command', outcome: 'loaded' })
      observer.frame(id, { type: 'system', subtype: 'init' })
      observer.frame(id, { type: 'result' }); observer.ended(id, 'closed')
      finish({ at: 200, outcome: 'succeeded', endedBy: 'completed' })
    }
    const loads = facts.filter(f => f.kind === 'skill_load')
    expect(new Set(loads.map(f => f.activityId)).size).toBe(1)
    expect(new Set(loads.map(f => f.eventId)).size).toBe(2)
  })

  it('ignores automatic continuation of a cleared execution but not an explicit resume', () => {
    const { admit, open, observer, facts, collector, clock } = harness()
    const finish = admit('old'); open('old'); collector.reset(); facts.length = 0
    observer.frame('old', { type: 'result' })
    observer.frame('old', { type: 'system', subtype: 'init' })
    observer.frame('old', { type: 'result' })
    const result = { at: 200, outcome: 'succeeded', endedBy: 'completed' } as const
    observer.finished!('old', result); finish(result)
    observer.frame('old', { type: 'system', subtype: 'tool_outcome', v: 1, tool_name: 'Read', tool_use_id: 'late' })
    observer.ended('old', 'closed')
    expect(facts).toEqual([])
    clock(220); admit('new', true); open('new')
    expect(facts.filter(f => f.kind === 'segment_started')).toMatchObject([{ segmentId: 'new', activityId: 'run:one' }])
  })

  it('does not publish old host settlements after clearing the ledger', () => {
    const { admit, facts, collector } = harness()
    const finish = admit('old')
    collector.reset(); facts.length = 0
    finish({ at: 200, outcome: 'failed', endedBy: 'error' })
    expect(facts).toEqual([])
  })
})
