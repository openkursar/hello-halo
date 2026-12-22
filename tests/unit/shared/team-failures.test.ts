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

  it('keeps a separate missing exchange visible after a later handoff and execution recover', () => {
    const first = { ...lost, correlationId: 'first' }
    const second = { ...lost, id: 'second', correlationId: 'second', createdAt: 11 }
    const receipt = { ...second, id: 'receipt', createdAt: 12, status: 'ok' as const }
    const timeout = { ...second, id: 'timeout', createdAt: 13, status: 'timeout' as const }
    const success = { ...receipt, id: 'finished', createdAt: 14, body: 'finished' }
    for (const rows of [[first, second, receipt], [success, timeout, receipt, second, first]]) {
      expect(openMemberFailures(rows, new Set()).get('tester')?.activityId).toBe('lost')
    }
  })

  it('only masks a failure while busy and requires a successful turn, not a delivery receipt', () => {
    const failed = { ...lost, status: 'timeout' as const }
    const receipt = { ...failed, id: 'receipt', status: 'ok' as const, createdAt: 20 }
    const rows = [failed, receipt, act('back', { actorAppId: 'tester', createdAt: 21 })]
    expect(openMemberFailures(rows, new Set(['tester'])).size).toBe(0)
    expect(openMemberFailures(rows, new Set()).size).toBe(1)
    expect(openMemberFailures([...rows, { ...receipt, body: 'report' }], new Set()).size).toBe(0)
  })

  it('does not let a faster sender or an earlier remote closing hide the next failure', () => {
    const current = { ...lost, id: 'current', status: 'error' as const, createdAt: 100 }
    const fast = { ...current, id: 'fast', targetAppId: 'lead', createdAt: 3600000 }
    const closing = { ...fast, id: 'closing', status: 'ok' as const, body: 'Earlier report' }
    const older = { ...fast, id: 'older', createdAt: 3599999 }
    for (const clocks of ['joined' as const, new Set(['tester']), new Set(['lead', 'design'])]) {
      const failures = openMemberFailures([older, fast, closing, current], new Set(), new Set(['fast']), clocks)
      expect(failures.get('tester')?.activityId).toBe('current')
    }
  })

  it('reads a failed turn as its engine error, newest failure first', () => {
    const turn = act('turn', { kind: 'reply', actorAppId: 'writer', status: 'error', subject: 'The member’s turn failed: 429 rate limit', createdAt: 30 })
    const failures = [...openMemberFailures([lost, turn], new Set()).values()]
    expect(failures.map(failure => failure.appId)).toEqual(['writer', 'tester'])
    expect(failures[0]).toEqual({ appId: 'writer', activityId: 'turn', reason: '429 rate limit' })
  })
})
