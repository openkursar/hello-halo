import { describe, expect, it, vi } from 'vitest'
import { teamTaskStatus } from '../../../src/renderer/stores/team-chat-seen.store'
import { taskState } from '../../../src/renderer/components/team/detail/status'
import { teamTaskHoverCard } from '../../../src/renderer/components/chat/conversation-row-format'
import type { TeamDetail } from '../../../src/shared/apps/team-types'

const task = (patch: object = {}): any => ({ epochId: 'e', teamId: 't', spaceId: 's', teamName: 'Crew', kind: 'native', label: 'Plan', readonly: false, startedAt: 1, lastActivityAt: 100, ...patch })
const failure = { appId: 'a', activityId: 'x' }
const t = (key: string, opts?: Record<string, unknown>) => (opts && 'count' in opts ? `${key}:${opts.count}` : key)

describe('a team task\'s state in the list', () => {
  it('leaves recovered work stopped, not failed or silently completed', () => {
    const recovered = { recoveredFailureIds: ['old'] }
    expect(teamTaskStatus(task(recovered), 150, 0)).toBe('stalled')
    expect(teamTaskHoverCard(task(recovered), t).status).toBe('stalled')
    expect(teamTaskHoverCard(task(recovered), t).outcome).toBeUndefined()
    expect(teamTaskStatus(task({ ...recovered, failure }), 150, 0)).toBe('error')
    expect(teamTaskStatus(task({ ...recovered, waitingForMe: true }), 150, 0)).toBe('waiting')
  })
  it('asks first, then shows work under way', () => {
    expect(teamTaskStatus(task({ waitingForMe: true, active: true }), undefined, 0)).toBe('waiting')
    expect(teamTaskStatus(task({ active: true, failure }), undefined, 0)).toBe('generating')
  })
  it('keeps a failure, stopped work and a wait on a teammate lit until they settle, seen or not', () => {
    expect(teamTaskStatus(task({ failure }), 150, 0)).toBe('error')
    expect(teamTaskStatus(task({ active: true, stuckMemberAppId: 'a' }), 150, 0)).toBe('error')
    expect(teamTaskStatus(task({ subtasks: { done: 1, open: 2 } }), 150, 0)).toBe('stalled')
    expect(teamTaskStatus(task({ waitingMemberAppIds: ['a'] }), 150, 0)).toBe('waiting-others')
  })
  it('keeps the first unread finish across restart and does not resurrect older reads', async () => {
    const storage = new Map<string, string>()
    vi.stubGlobal('localStorage', { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) })
    vi.useFakeTimers()
    try {
      vi.resetModules()
      const first = await import('../../../src/renderer/stores/team-chat-seen.store')
      first.rememberTeamBaseline()
      const finishedAt = Date.now() + 1000
      vi.setSystemTime(finishedAt + 1000)
      vi.resetModules()
      const { useTeamChatSeenStore } = await import('../../../src/renderer/stores/team-chat-seen.store')
      const { since, markSeen } = useTeamChatSeenStore.getState()
      expect(teamTaskStatus(task({ finishedAt }), undefined, since)).toBe('completed-unseen')
      markSeen('old')
      markSeen('new', finishedAt + 90 * 86400000)
      expect(teamTaskStatus(task({ finishedAt }), useTeamChatSeenStore.getState().seen.old, since)).toBe('idle')
    } finally {
      vi.useRealTimers()
      vi.unstubAllGlobals()
      vi.resetModules()
    }
  })
  it('preserves reads in another tab before storage notification and never rolls a read back', async () => {
    const storage = new Map<string, string>()
    const setItem = vi.fn((key: string, value: string) => storage.set(key, value))
    vi.stubGlobal('localStorage', { getItem: (key: string) => storage.get(key) ?? null, setItem })
    const key = 'halo-team-chat-seen'
    storage.set(key, JSON.stringify({ state: { since: 1, seen: {} }, version: 0 }))
    try {
      vi.resetModules()
      const a = await import('../../../src/renderer/stores/team-chat-seen.store')
      vi.resetModules()
      const b = await import('../../../src/renderer/stores/team-chat-seen.store')
      a.useTeamChatSeenStore.getState().markSeen('one', 300)
      b.useTeamChatSeenStore.getState().markSeen('two', 200)
      b.useTeamChatSeenStore.getState().markSeen('one', 150)
      setItem.mockClear()
      a.syncTeamReads({ key, newValue: storage.get(key) } as StorageEvent)
      expect(a.useTeamChatSeenStore.getState().seen).toEqual({ one: 300, two: 200 })
      expect(setItem).not.toHaveBeenCalled()
      vi.resetModules()
      const reopened = await import('../../../src/renderer/stores/team-chat-seen.store')
      expect(reopened.useTeamChatSeenStore.getState().seen).toEqual({ one: 300, two: 200 })
    } finally { vi.unstubAllGlobals(); vi.resetModules() }
  })
  it('tells finished work until the person looks at it', () => {
    expect(teamTaskStatus(task(), 50, 0)).toBe('completed-unseen')
    expect(teamTaskStatus(task({ finishedAt: 200, lastActivityAt: 40 }), 50, 0)).toBe('completed-unseen')
  })
  it('stays quiet once looked at, for work that ended before it first ran, and for what the person ended', () => {
    expect(teamTaskStatus(task(), 150, 0)).toBe('idle')
    expect(teamTaskStatus(task(), undefined, 150)).toBe('idle')
    expect(teamTaskStatus(task({ endedByMe: true, endedManually: true, finishedAt: 120 }), 50, 0)).toBe('idle')
    expect(teamTaskStatus(task({ lastActivityAt: 1 }), undefined, 0)).toBe('idle')
  })
})

describe('the homepage and the team task list file a task alike', () => {
  const detail = { team: { id: 't', name: 'Crew' }, roster: [], activities: [] } as unknown as TeamDetail
  const DOT: Record<string, string> = { error: 'error', waiting_user: 'waiting', stalled: 'stalled', waiting_member: 'waiting-others', running: 'generating' }
  const cases: Record<string, object> = {
    asking: { waitingForMe: true },
    running: { active: true },
    'member failed while on it': { active: true, stuckMemberAppId: 'a' },
    'waiting on a teammate': { waitingMemberAppIds: ['a'] },
    'lead answered': {},
    'board all done': { subtasks: { done: 3, open: 0 } },
    'stopped partway': { subtasks: { done: 1, open: 2 } },
    'failed, already seen': { failure },
    'ended by me': { completed: true, finishedAt: 120, endedManually: true, endedByMe: true },
    'nothing yet': { lastActivityAt: 1 },
  }
  for (const [name, patch] of Object.entries(cases)) {
    it(name, () => {
      const key = taskState(detail, task(patch)).key
      // Seen long after: only finished work goes quiet on the homepage.
      const seen = teamTaskStatus(task(patch), 1_000, 0)
      const unseen = teamTaskStatus(task(patch), undefined, 0)
      if (key === 'done') {
        expect(seen).toBe('idle')
        expect(unseen).toBe((patch as { endedByMe?: boolean }).endedByMe ? 'idle' : 'completed-unseen')
      } else {
        expect(seen).toBe(DOT[key] ?? 'idle')
        expect(unseen).toBe(DOT[key] ?? 'idle')
      }
    })
  }
})

describe('a team task\'s hover card', () => {
  it('says finished work is done after its dot has gone out', () => {
    expect(teamTaskHoverCard(task(), t, 'idle')).toMatchObject({ outcome: { ended: false, label: 'Completed' }, status: undefined })
    expect(teamTaskHoverCard(task({ completed: true, finishedAt: 120, endedManually: true, endedByMe: true }), t, 'idle').outcome).toEqual({ ended: true, label: 'Ended by me' })
  })
  it('keeps stalled, waiting and failed tasks distinct', () => {
    const stalled = teamTaskHoverCard(task({ subtasks: { done: 1, open: 3 } }), t, 'stalled')
    expect(stalled.status).toBe('stalled')
    expect(teamTaskHoverCard(task({ waitingMemberAppIds: ['a'] }), t).status).toBe('waiting-others')
    expect(teamTaskHoverCard(task({ failure }), t).status).toBe('error')
  })
})
