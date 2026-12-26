import { describe, expect, it, vi } from 'vitest'

const hooks = vi.hoisted(() => ({ cleanup: undefined as (() => void) | undefined }))
vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useEffect: (effect: () => () => void) => { hooks.cleanup = effect() },
  useMemo: (compute: () => unknown) => compute(),
  useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot(),
}))
vi.mock('../../../src/renderer/stores/team-chat-seen.store', async original => ({
  ...await original<typeof import('../../../src/renderer/stores/team-chat-seen.store')>(),
  useTeamChatSeenStore: (select: (state: object) => unknown) => select({ since: 1, seen: {} }),
}))
vi.mock('../../../src/renderer/api', () => ({ api: {} }))
vi.mock('../../../src/renderer/i18n', () => ({ default: { t: (text: string, values?: { name: string }) => values ? text.replace('{{name}}', values.name) : text }, getCurrentLanguage: () => 'en' }))
vi.mock('../../../src/renderer/stores/chat.store', () => ({ usePulseItems: () => [] }))
vi.mock('../../../src/renderer/stores/apps.store', () => ({ useAppsStore: () => [], useAutomationTaskItems: () => [] }))
vi.mock('../../../src/renderer/stores/space.store', () => ({ useSpaceNameResolver: () => () => '', useSpaceStore: { getState: () => ({ spaces: [] }), subscribe: () => () => {} } }))

import { api } from '../../../src/renderer/api'
import { mergeSpaceTasks, teamEventMatters, teamTaskNeeds, useTeamTaskNeeds } from '../../../src/renderer/stores/team-task-items.store'
import { teamTaskToTaskItem } from '../../../src/renderer/stores/task.store'
import { reconcileTeamTasks } from '../../../src/renderer/stores/team-task-reconciliation'
import type { TeamListItem, TeamListNativeTasksInput } from '../../../src/shared/apps/team-types'

const task = (epochId: string, patch: object = {}): any => ({ epochId, teamId: 'crew', spaceId: 's1', teamName: 'Crew', kind: 'native', label: `Task ${epochId}`, readonly: false, startedAt: 1, lastActivityAt: 100, ...patch })

describe('team tasks in the task panel', () => {
  it('lists each task once across spaces, from the first space that lists it', () => {
    const merged = mergeSpaceTasks([[task('a'), task('b')], [task('b', { spaceId: 's2' }), task('c', { spaceId: 's2' })]])
    expect(merged.map(item => [item.epochId, item.spaceId])).toEqual([['a', 's1'], ['b', 's1'], ['c', 's2']])
  })

  it('opens a task from the space that handles it, not one listing it through digital humans kept elsewhere', () => {
    const away = { elsewhere: [{ appId: 'avatar', appName: 'Avatar', spaceId: 's2' }] }
    const merged = mergeSpaceTasks([[task('a', away), task('b', away)], [task('a', { spaceId: 's2' })]])
    expect(merged.map(item => [item.epochId, item.spaceId, !!item.elsewhere])).toEqual([['a', 's2', false], ['b', 's1', true]])
  })

  it('keeps only what needs the person: a question, a failure or a finish not yet opened', () => {
    const tasks = [task('ask', { waitingForMe: true }), task('busy', { active: true }), task('broke', { failure: { appId: 'm', activityId: 'x', reason: 'Model quota exceeded\nretry later' } }), task('done', { completed: true }), task('old', { completed: true, lastActivityAt: 10 }), task('quiet')]
    const needs = teamTaskNeeds(tasks, { 'team:crew:done': 50 }, 20)
    expect(needs.map(need => [need.task.epochId, need.status])).toEqual([['ask', 'waiting'], ['broke', 'error'], ['done', 'completed-unseen']])
  })

  it('reports an unseen manual end separately from a completion until read', () => {
    const ended = { completed: true, finishedAt: 120, endedManually: true }
    const tasks = [task('other', { ...ended, endedBy: 'Taylor' }), task('unknown', ended),
      task('mine', { ...ended, endedByMe: true }), task('done', { completed: true })]
    const items = teamTaskNeeds(tasks, {}, 20).map(teamTaskToTaskItem)
    expect(items.map(item => item.detail)).toEqual(['Crew · Ended by Taylor', 'Crew · Ended manually', 'Crew · Completed'])
    expect(teamTaskNeeds(tasks, { 'team:crew:other': 120 }, 20).map(item => item.task.epochId)).toEqual(['unknown', 'done'])
  })

  it('names the entry by its task, says which team and why, and opens that task', () => {
    const [ask, broke] = teamTaskNeeds([task('ask', { waitingForMe: true }), task('broke', { failure: { appId: 'm', activityId: 'x', reason: 'Model quota exceeded\nretry later' } })], {}, 0)
    expect(teamTaskToTaskItem(ask)).toMatchObject({ key: 'team:crew:ask', source: 'team', status: 'waiting', title: 'Task ask', detail: 'Crew · Needs your reply', spaceId: 's1', teamId: 'crew', epochId: 'ask' })
    expect(teamTaskToTaskItem(broke).detail).toBe('Crew · Model quota exceeded')
  })

  it('commits only whole traversals and reconciles old unseen work independently of new questions and team membership', async () => {
    const storage = new Map<string, string>()
    vi.stubGlobal('localStorage', { getItem: (key: string) => storage.get(key), setItem: (key: string, value: string) => storage.set(key, value) })
    const teams = [{ id: 'crew', memberCount: 1, localMembers: [{ appId: 'm' }] }] as TeamListItem[]
    const seen: Record<string, number> = { 'team:crew:read': 200 }
    const read = vi.fn(async ({ cursor, attentionSince, attentionTeamId, epochIds }: TeamListNativeTasksInput) => {
      if (epochIds) return { items: epochIds.map(id => task(id, { completed: true })), nextCursor: null }
      if (attentionTeamId) return { items: [task('joined', { teamId: attentionTeamId, completed: true })], nextCursor: null }
      if (attentionSince === 1 && !cursor) return { items: [task('read', { completed: true })], nextCursor: 'tail', attentionThrough: 300 }
      if (cursor) return { items: [task('old', { completed: true })], nextCursor: null }
      return { items: [task('ask', { waitingForMe: true })], nextCursor: null, attentionThrough: 400 }
    })
    const run = () => reconcileTeamTasks('s1', teams, 1, seen, read)
    try {
      read.mockImplementationOnce(async () => ({ items: [task('read', { completed: true })], nextCursor: 'tail', attentionThrough: 200 }))
      read.mockRejectedValueOnce(new Error('interrupted'))
      await expect(run()).rejects.toThrow('interrupted')
      expect(storage.size).toBe(0)
      expect((await run()).map(row => row.epochId)).toEqual(['old'])
      read.mockClear()
      expect((await run()).map(row => row.epochId)).toEqual(['ask', 'old'])
      expect(read.mock.calls.map(([input]) => input)).toMatchObject([{ attentionSince: 300 }, { epochIds: ['old'] }])
      seen['team:crew:old'] = 200
      read.mockClear()
      teams[0] = { ...teams[0], memberCount: 2, localMembers: [...teams[0].localMembers, { appId: 'added', memberName: 'Added', isLead: false }] }
      expect((await run()).map(row => row.epochId)).toEqual(['ask'])
      expect(read.mock.calls.map(([input]) => input)).toMatchObject([{ attentionSince: 400 }])
      teams.push({ ...teams[0], id: 'new' })
      read.mockClear()
      expect((await run()).map(row => row.epochId)).toEqual(['ask', 'joined'])
      expect(read.mock.calls.map(([input]) => input)).toMatchObject([{ attentionSince: 400 }, { attentionSince: 1, attentionTeamId: 'new' }])
    } finally { vi.unstubAllGlobals() }
  })

  it('keeps another tab’s newer checkpoint and adds pulse-only work through a stale partial refresh', async () => {
    const storage = new Map<string, string>()
    const getItem = vi.fn((key: string) => storage.get(key) ?? null)
    const setItem = vi.fn((key: string, value: string) => storage.set(key, value))
    vi.stubGlobal('localStorage', { getItem, setItem })
    const teams = [{ id: 'crew', memberCount: 1, localMembers: [] as TeamListItem['localMembers'] }] as TeamListItem[]
    const run = (through: number, items: any[]) => reconcileTeamTasks('s1', teams, 1, {}, async ({ epochIds }) =>
      ({ items: epochIds ? epochIds.map(id => task(id, { completed: true })) : items, nextCursor: null, attentionThrough: through }))
    const targeted = (previous: any[]) => reconcileTeamTasks('s1', teams, 1, {}, async () =>
      ({ items: [task('b', { active: true })], nextCursor: null }), { previous, ids: new Set(['b']) })
    try {
      const stale = await run(100, [])
      let finish!: () => void
      const delayed = reconcileTeamTasks('s1', teams, 1, {}, () => new Promise(resolve => {
        finish = () => resolve({ items: [], attentionThrough: 200, nextCursor: null })
      }))
      await run(300, [task('a', { completed: true })])
      const refreshed = await targeted(stale)
      finish()
      await delayed
      const current = JSON.parse(storage.get('halo-team-attention:s1')!)
      expect(current.through).toBe(300)
      expect(current.pending).toEqual([['crew', 'a', 100], ['crew', 'b', 0]])
      setItem.mockClear()
      getItem.mockClear()
      await targeted(refreshed)
      expect(setItem).not.toHaveBeenCalled()
      expect(getItem).not.toHaveBeenCalled()
      expect((await run(400, [])).map(item => item.epochId)).toEqual(['a', 'b'])
    } finally { vi.unstubAllGlobals() }
  })

  it('recovers missed events on reconnect only while the panel has consumers', async () => {
    const off = vi.fn()
    const teamList = vi.fn(async () => ({ success: true, data: [] }))
    let connection!: (state: string) => void
    Object.assign(api, { teamList, onWsStateChange: (callback: typeof connection) => { connection = callback; return off },
      onTeamUpdated: () => off, onTeamBlackboard: () => off, onAppEscalation: () => off, onAppEscalationResolved: () => off })
    const window = new EventTarget()
    const remove = vi.spyOn(window, 'removeEventListener')
    vi.stubGlobal('window', window)
    vi.useFakeTimers()
    try {
      useTeamTaskNeeds()
      await vi.advanceTimersByTimeAsync(3000)
      expect(teamList).toHaveBeenCalledTimes(1)
      connection('disconnected')
      connection('connected')
      await vi.advanceTimersByTimeAsync(3000)
      expect(teamList).toHaveBeenCalledTimes(2)
      connection('connected')
      hooks.cleanup?.()
      expect(remove).toHaveBeenCalledWith('storage', expect.any(Function))
      expect(off).toHaveBeenCalledTimes(5)
      await vi.advanceTimersByTimeAsync(3000)
      expect(teamList).toHaveBeenCalledTimes(2)
    } finally { vi.useRealTimers(); vi.unstubAllGlobals() }
  })

  it('reads a team event only when it can change what the panel shows', () => {
    const known = [task('a', { active: true }), task('b')]
    const pulse = (activeEpochIds?: string[]) => ({ teamId: 'crew', changed: ['status', 'work'] as const, ...(activeEpochIds ? { activeEpochIds } : {}) }) as never
    expect(teamEventMatters(pulse(['a']), known)).toBe(false)
    expect(teamEventMatters(pulse([]), known)).toBe(true)
    expect(teamEventMatters(pulse(['a', 'c']), known)).toBe(true)
    expect(teamEventMatters(pulse(), known)).toBe(true)
    expect(teamEventMatters({ teamId: 'crew', changed: ['status'] } as never, known)).toBe(false)
    expect(teamEventMatters({ teamId: 'crew', changed: ['conversations'] } as never, known)).toBe(true)
    expect(teamEventMatters({ teamId: 'crew' } as never, known)).toBe(true)
  })
})
