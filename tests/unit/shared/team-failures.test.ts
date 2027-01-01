import { describe, expect, it } from 'vitest'
import type { TeamActivity } from '../../../src/shared/apps/team-types'
import { openMemberFailures } from '../../../src/shared/apps/team-failures'

const act = (id: string, patch: Partial<TeamActivity>) => ({
  id, teamId: 't', epochId: 'e', kind: 'message', actorAppId: 'lead', targetAppId: null, subject: '', body: null, refId: null, correlationId: null, status: null, createdAt: 0, ...patch,
}) as unknown as TeamActivity

describe('openMemberFailures', () => {
  const lost = act('lost', { kind: 'reply', actorAppId: 'tester', targetAppId: 'design', status: 'undelivered', createdAt: 10 })

  it('files a message that never arrived under its recipient, even after the sender moved on', () => {
    const later = act('later', { actorAppId: 'design', targetAppId: 'lead', createdAt: 20 })
    expect([...openMemberFailures([lost, later], new Set()).values()]).toEqual([{ appId: 'tester', activityId: 'lost', senderAppId: 'design' }])
  })

  it('requires the right exchange, direction and a strictly later receipt', () => {
    const failed = { ...lost, correlationId: 'request' }
    const reply = { ...failed, id: 'reply', status: 'ok' as const, createdAt: 20 }
    const remains = (patch: Partial<TeamActivity>) => openMemberFailures([{ ...reply, ...patch }, failed], new Set()).has('tester')
    expect(remains({})).toBe(false)
    expect(remains({ correlationId: 'other' })).toBe(true)
    expect(remains({ targetAppId: 'other' })).toBe(true)
    expect(remains({ actorAppId: 'other' })).toBe(true)
    expect(remains({ createdAt: 10 })).toBe(true)
    expect(openMemberFailures([lost, reply], new Set()).size).toBe(1)
  })

  it('keeps a separate missing exchange visible after a later handoff is acknowledged', () => {
    const first = { ...lost, correlationId: 'first' }
    const second = { ...lost, id: 'second', correlationId: 'second', createdAt: 11 }
    const receipt = { ...second, id: 'receipt', createdAt: 12, status: 'ok' as const }
    expect(openMemberFailures([first, second, receipt], new Set()).get('tester')?.activityId).toBe('lost')
  })

  it('only masks a failure while busy and ignores delivery receipts and legacy closing text', () => {
    const failed = { ...lost, status: 'timeout' as const }
    const receipt = { ...failed, id: 'receipt', status: 'ok' as const, createdAt: 20 }
    const rows = [failed, receipt, act('back', { actorAppId: 'tester', createdAt: 21 })]
    expect(openMemberFailures(rows, new Set(['tester'])).size).toBe(0)
    expect(openMemberFailures(rows, new Set()).size).toBe(1)
    expect(openMemberFailures([...rows, { ...receipt, body: 'report' }], new Set()).size).toBe(1)
  })

  it('keeps a missing delivery visible when a newer execution recovered but only the live marker arrived', () => {
    const first = { ...lost, id: 'first', status: 'error' as const, createdAt: 15 }
    const retried = { ...first, id: 'retried', createdAt: 20, executionRecovered: true }
    const rows = [lost, first, retried]
    expect(openMemberFailures(rows, new Set()).get('tester')?.activityId).toBe('lost')
    expect(openMemberFailures([...rows, { ...first, id: 'later', createdAt: 21 }], new Set()).get('tester')?.activityId).toBe('later')
  })

  it('reads a failed turn as its engine error, newest failure first', () => {
    const turn = act('turn', { kind: 'reply', actorAppId: 'writer', status: 'error', subject: 'The member’s turn failed: 429 rate limit', createdAt: 30 })
    const failures = [...openMemberFailures([lost, turn], new Set()).values()]
    expect(failures.map(failure => failure.appId)).toEqual(['writer', 'tester'])
    expect(failures[0]).toEqual({ appId: 'writer', activityId: 'turn', reason: '429 rate limit' })
  })
})
