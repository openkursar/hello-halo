import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TeamUpdatedEvent } from '../../../src/shared/apps/team-types'

const env = vi.hoisted(() => ({ runner: null as any, api: {} as Record<string, any>, states: {} as Record<string, import('../../../src/shared/types/conversation-categories').ConversationCategories['states']>, listeners: new Set<(event: TeamUpdatedEvent) => void>(), boardListeners: new Set<(event: unknown) => void>() }))
vi.mock('react', () => ({
  useState: (initial: any) => env.runner.state(initial),
  useRef: (initial: any) => env.runner.ref(initial),
  useMemo: (compute: any, deps: any[]) => env.runner.memo(compute, deps),
  useEffect: (effect: any, deps: any[]) => env.runner.effect(effect, deps),
}))
vi.mock('../../../src/renderer/api', () => ({ api: env.api }))
const forgetCategoryTeam = vi.hoisted(() => vi.fn())
vi.mock('../../../src/renderer/stores/conversation-categories.store', () => ({
  forgetCategoryTeam, useCategories: (space: string) => ({ states: env.states[space] }),
}))
import { buildTeamRows, teamMarkSpec, teamGroupAttention, teamsWaitingOnMe, useTeamConversationRows, type NativeTeamTask } from '../../../src/renderer/hooks/useTeamConversationRows'

class HookRunner<T> {
  slots: any[] = []; index = 0; dirty = true; effects: (() => void)[] = []; result!: T
  constructor(private hook: () => T) {}
  state(initial: any) { const index = this.index++; this.slots[index] ??= { value: typeof initial === 'function' ? initial() : initial }; return [this.slots[index].value, (update: any) => { const value = typeof update === 'function' ? update(this.slots[index].value) : update; if (!Object.is(value, this.slots[index].value)) { this.slots[index].value = value; this.dirty = true } }] }
  ref(initial: any) { const index = this.index++; return this.slots[index] ??= { current: initial } }
  changed(index: number, deps: any[]) { return !this.slots[index] || deps.some((item, i) => !Object.is(item, this.slots[index].deps[i])) }
  memo(compute: any, deps: any[]) { const index = this.index++; if (this.changed(index, deps)) this.slots[index] = { deps, value: compute() }; return this.slots[index].value }
  effect(effect: any, deps: any[]) { const index = this.index++; if (this.changed(index, deps)) { const previous = this.slots[index]; this.slots[index] = { deps }; this.effects.push(() => { previous?.cleanup?.(); this.slots[index].cleanup = effect() }) } }
  render() { let count = 0; do { if (++count > 30) throw new Error('Render loop'); this.dirty = false; this.index = 0; env.runner = this; this.result = this.hook(); this.effects.splice(0).forEach(effect => effect()) } while (this.dirty); return this.result }
  async settle() { for (let i = 0; i < 12; i++) { await Promise.resolve(); if (this.dirty) this.render() } return this.result }
  close() { this.slots.forEach(slot => slot?.cleanup?.()) }
}
const runners: HookRunner<any>[] = []
function mount<T>(hook: () => T) { const runner = new HookRunner(hook); runners.push(runner); runner.render(); return runner }
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done }); return { promise, resolve } }
function task(epochId: string, teamId = 't', spaceId = 's'): NativeTeamTask {
  return { epochId, teamId, spaceId, teamName: `Team ${teamId}`, kind: 'native', label: epochId, readonly: false, startedAt: 1, lastActivityAt: 1 }
}
const page = (items: NativeTeamTask[], nextCursor: string | null = null) => ({ success: true, data: { items, nextCursor } })
function organized(pins: string[], hidden: string[] = []) {
  return Object.fromEntries([...pins, ...hidden].map(epochId => [
    `team:t:${epochId}`, { ref: { kind: 'team' as const, teamId: 't', epochId }, pinned: pins.includes(epochId), hidden: hidden.includes(epochId) },
  ]))
}
const emit = () => env.listeners.forEach(listener => listener({ teamId: 't', changed: ['epochs'] }))

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  forgetCategoryTeam.mockClear()
  env.states = {}
  env.api.teamList = vi.fn().mockResolvedValue({ success: true, data: [] })
  env.api.teamListNativeTasks = vi.fn().mockResolvedValue(page([]))
  env.api.onTeamUpdated = vi.fn((listener: (event: TeamUpdatedEvent) => void) => { env.listeners.add(listener); return () => env.listeners.delete(listener) })
  env.boardListeners.clear()
  env.api.onTeamBlackboard = vi.fn((listener: (event: unknown) => void) => { env.boardListeners.add(listener); return () => env.boardListeners.delete(listener) })
  for (const name of ['teamChatMessages', 'teamListConversations', 'teamListEpochs', 'teamGetDetail']) env.api[name] = vi.fn()
})
afterEach(() => {
  runners.splice(0).forEach(runner => runner.close())
  env.listeners.clear()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('team conversation metadata', () => {
  it('scopes large read histories to local and joined teams across initial load, expansion and refresh', async () => {
    const directory = deferred<any>()
    env.api.teamList.mockReturnValueOnce(directory.promise)
    const seen = Object.fromEntries(Array.from({ length: 3000 }, (_, i) => [`team:elsewhere:${i}`, 10]))
    const sidebar = { pages: new Map<string, number>(), categories: {}, since: 1,
      seen: { ...seen, 'team:t:local': 2, 'team:joined:remote': 3 } }
    env.states.s = organized(['pin'], ['hidden'])
    const summary = { teamId: 'joined', source: 'im', count: 1, state: 'idle', lastActivityAt: 4 }
    env.api.teamListNativeTasks.mockImplementation(async ({ source, epochIds }: import('../../../src/shared/apps/team-types').TeamListNativeTasksInput) => {
      if (epochIds) return page([])
      if (source) return page([{ ...task('remote', 'joined'), kind: 'im' }])
      return { success: true, data: { ...page([task('ordinary')], 'next').data, sources: [summary] } }
    })
    const runner = mount(() => useTeamConversationRows('s', true, [], sidebar))
    await runner.settle()
    expect(env.api.teamListNativeTasks).not.toHaveBeenCalled()
    directory.resolve({ success: true, data: [{ id: 't' }, { id: 'joined', owningSpaceId: 'other', hostNodeId: 'host' }] })
    await runner.settle()
    const expected = { sidebarSeen: { local: 2, remote: 3 }, sidebarExclude: ['pin', 'hidden'] }
    expect(env.api.teamListNativeTasks.mock.calls[0][0].sidebarSeen).toEqual(expected.sidebarSeen)
    expect(env.api.teamListNativeTasks.mock.calls[0][0].sidebarExclude).toEqual(expected.sidebarExclude)
    sidebar.pages = new Map([['im:team:joined', 10]])
    runner.render(); await runner.settle()
    expect(env.api.teamListNativeTasks.mock.calls.at(-1)[0]).toMatchObject({ sidebarSeen: { remote: 3 }, sidebarExclude: [] })
    env.api.teamListNativeTasks.mockClear()
    runner.result.refresh(); await vi.advanceTimersByTimeAsync(250); await runner.settle()
    expect(env.api.teamListNativeTasks.mock.calls[0][0].sidebarSeen).toEqual(expected.sidebarSeen)
    expect(env.api.teamListNativeTasks.mock.calls[0][0].sidebarExclude).toEqual(expected.sidebarExclude)
    expect(env.api.teamList).toHaveBeenCalledTimes(1)
    expect(runner.result.cursor).toBe('next')
    expect(runner.result.tasks.map(item => item.epochId)).toEqual(['ordinary', 'remote'])
  })

  it('keeps folded sources off the ordinary page and ignores a late response after collapse', async () => {
    const pending = deferred<ReturnType<typeof page>>()
    const sidebar = { pages: new Map<string, number>(), categories: {}, since: 100, seen: { 'team:t:old': 101 } }
    const summary = { source: 'im', teamId: 't', count: 15, state: 'waiting', lastActivityAt: 120 }
    env.api.teamListNativeTasks.mockResolvedValueOnce({ success: true, data: { ...page([task('ordinary')], 'next').data, sources: [summary] } })
      .mockReturnValueOnce(pending.promise).mockResolvedValueOnce(page([{ ...task('inbox'), kind: 'im', readonly: true }]))
    const runner = mount(() => useTeamConversationRows('s', true, [], sidebar))
    await runner.settle()
    expect(runner.result.byTeam.get('t')).toEqual([summary])
    expect(env.api.teamListNativeTasks).toHaveBeenCalledTimes(1)
    sidebar.pages = new Map([['im:team:t', 10]])
    runner.render()
    expect(env.api.teamListNativeTasks).toHaveBeenLastCalledWith(expect.objectContaining({ source: { teamId: 't', source: 'im' }, limit: 10, scope: 'mine', sidebarSeen: { old: 101 } }))
    sidebar.pages = new Map()
    runner.render()
    pending.resolve(page([{ ...task('late'), kind: 'im', readonly: true }]))
    await runner.settle()
    expect(runner.result.tasks.map(item => item.epochId)).toEqual(['ordinary'])
    sidebar.pages = new Map([['im:team:t', 10]])
    runner.render()
    await runner.settle()
    expect(runner.result.pageKeys.has('team:t:inbox')).toBe(true)
    expect(runner.result.cursor).toBe('next')
  })
  it('keeps unrelated source pages and in-flight reads through work, filing and same-count renames', async () => {
    const pending = deferred<ReturnType<typeof page>>()
    const stale = deferred<ReturnType<typeof page>>()
    const sidebar = { pages: new Map([['im:team:t', 10], ['im:team:b', 10]]), categories: {}, since: 1, seen: { 'team:b:b1': 2 } as Record<string, number> }
    const headings = ['t', 'b'].map(teamId => ({ source: 'im', teamId, count: 1, state: 'idle', lastActivityAt: 10 }))
    const inbox = (teamId: string, label: string) => ({ ...task(`${teamId}1`, teamId), kind: 'im' as const, readonly: true, label })
    let title = 'Before'
    env.api.teamListNativeTasks.mockImplementation(async ({ source, sidebarTeamIds, sidebarSourcesOnly, epochIds }: import('../../../src/shared/apps/team-types').TeamListNativeTasksInput) => {
      if (epochIds) return page([task('pin')])
      if (source?.teamId === 'b') return pending.promise
      if (source) return title === 'Pending' ? stale.promise : page([inbox('t', title)])
      const sources = headings.filter(item => !sidebarTeamIds || sidebarTeamIds.includes(item.teamId)).map(item => ({ ...item }))
      return { success: true, data: { ...page(sidebarSourcesOnly ? [] : [task('ordinary')], sidebarSourcesOnly ? null : 'next').data, sources } }
    })
    const runner = mount(() => useTeamConversationRows('s', true, [], sidebar))
    await runner.settle()
    env.api.teamListNativeTasks.mockClear()
    const tick = async () => { await vi.advanceTimersByTimeAsync(250); await runner.settle() }
    title = 'Pending'
    env.listeners.forEach(listener => listener({ teamId: 't', changed: ['work'], activeEpochIds: ['t1'] }))
    await tick()
    expect(env.api.teamListNativeTasks.mock.calls[0][0]).toMatchObject({ sidebarTeamIds: ['t'], sidebarSourcesOnly: true, sidebarSeen: {} })
    expect(runner.result.cursor).toBe('next')
    title = 'Renamed'
    emit(); await tick()
    pending.resolve(page([inbox('b', 'Other')]))
    stale.resolve(page([inbox('t', 'Old')]))
    await runner.settle()
    expect(runner.result.tasks.map(item => item.label).sort()).toEqual(['Other', 'Renamed', 'ordinary'])
    sidebar.seen = { ...sidebar.seen, 'team:t:t1': 5 }
    runner.render(); await tick()
    env.states.s = organized(['pin'])
    runner.render(); await tick()
    const queries: import('../../../src/shared/apps/team-types').TeamListNativeTasksInput[] = env.api.teamListNativeTasks.mock.calls.map(([query]: any) => query)
    expect(queries.filter(query => !query.epochIds && !query.source).map(query => query.sidebarTeamIds)).toEqual([['t'], ['t'], ['t'], ['t']])
    expect(queries.flatMap(query => query.source ? [query.source.teamId] : [])).toEqual(['t', 't', 't', 't'])
    expect(queries.at(-1)).toMatchObject({ sidebarExclude: ['pin'], sidebarSeen: { t1: 5 } })
  })

  it('preserves avatar members on status updates and refreshes them once for a membership burst', async () => {
    const members = [{ appId: 'lead', memberName: 'Lead', isLead: true }]
    env.api.teamList.mockResolvedValue({ success: true, data: [{ id: 't', name: 'Crew', roster: members }] })
    const runner = mount(() => useTeamConversationRows('s')); await runner.settle()
    env.listeners.forEach(listener => listener({ teamId: 't', team: { id: 't', name: 'Renamed', owningSpaceId: 's' } as any, changed: ['status'] }))
    await runner.settle()
    expect(runner.result.teams[0].roster).toEqual(members)
    const updated = [...members, { appId: 'writer', memberName: 'Writer', isLead: false }]
    env.api.teamList.mockResolvedValue({ success: true, data: [{ id: 't', name: 'Renamed', roster: updated }] })
    for (let i = 0; i < 10; i++) env.listeners.forEach(listener => listener({ teamId: 't', changed: ['members'] }))
    await vi.advanceTimersByTimeAsync(250); await runner.settle()
    expect(env.api.teamList).toHaveBeenCalledTimes(2)
    expect(runner.result.teams[0].roster).toEqual(updated)
    expect(env.api.teamGetDetail).not.toHaveBeenCalled()
  })
  it('keeps a team in its place when a pulse carries it, so groups never trade places under the pointer', async () => {
    env.api.teamList.mockResolvedValue({ success: true, data: [{ id: 'a', name: 'Alpha' }, { id: 'b', name: 'Beta' }, { id: 'c', name: 'Gamma' }] })
    const runner = mount(() => useTeamConversationRows('s')); await runner.settle()
    for (const id of ['a', 'b', 'a']) env.listeners.forEach(listener => listener({ teamId: id, team: { id, name: id === 'a' ? 'Alpha 2' : 'Beta', owningSpaceId: 's' } as any, changed: ['status', 'work'], activeEpochIds: [] }))
    await runner.settle()
    expect(runner.result.teams.map(team => [team.id, team.name])).toEqual([['a', 'Alpha 2'], ['b', 'Beta'], ['c', 'Gamma']])
    env.listeners.forEach(listener => listener({ teamId: 'new', team: { id: 'new', name: 'New', owningSpaceId: 's' } as any }))
    await runner.settle()
    expect(runner.result.teams.map(team => team.id)).toEqual(['a', 'b', 'c', 'new'])
  })
  it('reads the summaries again for a joined team it does not list yet, without adding it on its own', async () => {
    const runner = mount(() => useTeamConversationRows('s')); await runner.settle()
    env.api.teamList.mockResolvedValue({ success: true, data: [{ id: 'joined', name: 'Joined' }] })
    env.listeners.forEach(listener => listener({ teamId: 'joined', team: { id: 'joined', name: 'Joined', owningSpaceId: 'office', hostNodeId: 'host' } as any }))
    await runner.settle()
    expect(runner.result.teams).toEqual([])
    await vi.advanceTimersByTimeAsync(250); await runner.settle()
    expect(runner.result.teams.map(team => team.id)).toEqual(['joined'])
    // Another space's own team is still none of this list's business.
    env.api.teamList.mockClear()
    env.listeners.forEach(listener => listener({ teamId: 'elsewhere', team: { id: 'elsewhere', name: 'Elsewhere', owningSpaceId: 'other' } as any }))
    await vi.advanceTimersByTimeAsync(250); await runner.settle()
    expect(env.api.teamList).not.toHaveBeenCalled()
  })
  it('resolves persisted pins beyond the first page in batches of 100 and keeps them on refresh', async () => {
    const pins = Array.from({ length: 205 }, (_, i) => task(`old-${i}`))
    env.states.s = organized(pins.map(item => item.epochId))
    let recent = task('newest')
    env.api.teamListNativeTasks.mockImplementation(async (options: { epochIds?: string[] }) => options.epochIds
      ? page(pins.filter(item => options.epochIds!.includes(item.epochId)))
      : page([recent], 'older'))
    const runner = mount(() => useTeamConversationRows('s')); await runner.settle()
    expect(env.api.teamListNativeTasks.mock.calls.map(([options]: any) => options.limit)).toEqual([50, 100, 100, 100])
    expect(env.api.teamListNativeTasks.mock.calls.slice(1).map(([options]: any) => options.epochIds.length)).toEqual([100, 100, 5])
    expect(env.api.teamListNativeTasks.mock.calls.slice(1).flatMap(([options]: any) => options.epochIds)).toEqual(pins.map(item => item.epochId))
    expect(runner.result.tasks).toHaveLength(206)
    recent = task('newer')
    runner.result.refresh(); await vi.advanceTimersByTimeAsync(250); await runner.settle()
    expect(runner.result.tasks.map(item => item.epochId)).toEqual([...pins.map(item => item.epochId), 'newer'])
    const grouped = buildTeamRows(runner.result.tasks, [], runner.result.pins, () => true)
    expect(grouped.pinned).toHaveLength(205)
    expect(grouped.rows.filter(row => row.type === 'team-item').map(row => row.key)).toEqual(['team:t:newer'])
    expect(env.api.teamListNativeTasks).toHaveBeenCalledTimes(8)
  })

  it('retains newest tasks when loading more than 500 records and merges overlapping pages by identity', async () => {
    env.api.teamListNativeTasks.mockImplementation(async ({ cursor, limit }: { cursor?: string; limit: number }) => {
      const start = Number(cursor ?? 0)
      return page(Array.from({ length: limit }, (_, i) => task(`e-${start + i}`)), start < 539 ? String(start + 49) : null)
    })
    const runner = mount(() => useTeamConversationRows('s')); await runner.settle()
    for (let i = 0; i < 11; i++) { runner.result.loadMore(); await runner.settle() }
    expect(runner.result.tasks.map(item => item.epochId)).toEqual(Array.from({ length: 589 }, (_, i) => `e-${i}`))
    expect(runner.result.cursor).toBeNull()
    expect(env.api.teamListNativeTasks.mock.calls.map(([options]: any) => options)).toEqual(Array.from({ length: 12 }, (_, i) => ({ spaceId: 's', limit: 50, scope: 'mine', ...(i ? { cursor: String(i * 49) } : {}) })))
    runner.result.loadMore()
    expect(env.api.teamListNativeTasks).toHaveBeenCalledTimes(12)
  })

  it('re-reads as far as the person has scrolled on a refresh instead of shrinking back to the first page', async () => {
    env.api.teamListNativeTasks.mockImplementation(async ({ cursor, limit }: { cursor?: string; limit: number }) => {
      const start = Number(cursor ?? 0)
      return page(Array.from({ length: limit }, (_, i) => task(`e-${start + i}`)), String(start + limit))
    })
    const runner = mount(() => useTeamConversationRows('s')); await runner.settle()
    for (let i = 0; i < 2; i++) { runner.result.loadMore(); await runner.settle() }
    expect(runner.result.tasks).toHaveLength(150)
    env.api.teamListNativeTasks.mockClear()
    emit(); await vi.advanceTimersByTimeAsync(250); await runner.settle()
    expect(runner.result.tasks).toHaveLength(150)
    expect(runner.result.cursor).toBe('150')
    expect(env.api.teamListNativeTasks.mock.calls.map(([options]: any) => options.cursor)).toEqual([undefined, '50', '100'])
    env.api.teamListNativeTasks.mockClear()
    env.listeners.forEach(listener => listener({ teamId: 't', changed: ['work'] }))
    await vi.advanceTimersByTimeAsync(250); await runner.settle()
    expect(runner.result.tasks).toHaveLength(150)
    expect(runner.result.cursor).toBe('150')
    expect(env.api.teamListNativeTasks).toHaveBeenCalledTimes(1)
  })

  it('marks rows from a work pulse in place and reads again only the tasks that started or stopped', async () => {
    env.api.teamListNativeTasks.mockResolvedValue(page([task('a'), task('b')]))
    const runner = mount(() => useTeamConversationRows('s')); await runner.settle()
    env.api.teamListNativeTasks.mockClear()
    env.api.teamListNativeTasks.mockResolvedValue(page([{ ...task('b'), active: true, label: 'fresh b' }]))
    const pulse = (activeEpochIds: string[]) => env.listeners.forEach(listener => listener({ teamId: 't', changed: ['status', 'work'], activeEpochIds }))
    pulse(['b']); await runner.settle()
    expect(runner.result.tasks.map(item => [item.epochId, !!item.active])).toEqual([['a', false], ['b', true]])
    await vi.advanceTimersByTimeAsync(250); await runner.settle()
    expect(env.api.teamListNativeTasks.mock.calls.map(([options]: any) => options)).toEqual([{ spaceId: 's', sidebar: true, epochIds: ['b'], limit: 100 }])
    expect(runner.result.tasks.find(item => item.epochId === 'b')?.label).toBe('fresh b')
    const before = runner.result.tasks
    pulse(['b']); await runner.settle()
    await vi.advanceTimersByTimeAsync(250)
    expect(runner.result.tasks).toBe(before)
    expect(env.api.teamListNativeTasks).toHaveBeenCalledTimes(1)
    env.api.teamListNativeTasks.mockClear()
    env.listeners.forEach(listener => listener({ teamId: 't', changed: ['status', 'work'] }))
    await vi.advanceTimersByTimeAsync(250); await runner.settle()
    expect(env.api.teamListNativeTasks.mock.calls[0][0]).toMatchObject({ scope: 'mine' })
  })

  it('reads a task again when a failure is recorded in it or its failed member acts again', async () => {
    env.api.teamListNativeTasks.mockResolvedValue(page([task('a'), { ...task('b'), failure: { appId: 'm', activityId: 'x' } }]))
    const runner = mount(() => useTeamConversationRows('s')); await runner.settle()
    env.api.teamListNativeTasks.mockClear()
    const board = (epochId: string, status: string) => env.boardListeners.forEach(listener => listener({ teamId: 't', epochId, kind: 'activity', activity: { epochId, status } }))
    board('a', 'sent')
    await vi.advanceTimersByTimeAsync(250)
    expect(env.api.teamListNativeTasks).not.toHaveBeenCalled()
    board('a', 'error'); board('b', 'sent'); board('zzz', 'error')
    await vi.advanceTimersByTimeAsync(250); await runner.settle()
    expect(env.api.teamListNativeTasks.mock.calls.map(([options]: any) => options)).toEqual([{ spaceId: 's', sidebar: true, epochIds: ['a', 'b'], limit: 100 }])
  })

  it('leaves the list alone when a pulse carries a team that changed nothing it shows', async () => {
    env.api.teamList.mockResolvedValue({ success: true, data: [{ id: 't', name: 'Crew', owningSpaceId: 's' }] })
    const runner = mount(() => useTeamConversationRows('s')); await runner.settle()
    const teams = runner.result.teams
    env.listeners.forEach(listener => listener({ teamId: 't', team: { id: 't', name: 'Crew', owningSpaceId: 's' } as any, changed: ['status', 'work'], activeEpochIds: [] }))
    await runner.settle()
    expect(runner.result.teams).toBe(teams)
  })

  it('coalesces event bursts at 250ms and performs only one trailing refresh during an in-flight page', async () => {
    const pending = deferred<ReturnType<typeof page>>()
    env.api.teamListNativeTasks.mockReturnValueOnce(pending.promise)
    const runner = mount(() => useTeamConversationRows('s'))
    for (let i = 0; i < 20; i++) emit()
    await vi.advanceTimersByTimeAsync(249)
    expect(env.api.teamListNativeTasks).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(env.api.teamListNativeTasks).toHaveBeenCalledTimes(1)
    pending.resolve(page([task('initial')])); await runner.settle()
    await vi.advanceTimersByTimeAsync(249)
    expect(env.api.teamListNativeTasks).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1); await runner.settle()
    expect(env.api.teamListNativeTasks).toHaveBeenCalledTimes(2)
    for (let i = 0; i < 20; i++) emit()
    await vi.advanceTimersByTimeAsync(249)
    expect(env.api.teamListNativeTasks).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1); await runner.settle()
    expect(env.api.teamListNativeTasks).toHaveBeenCalledTimes(3)
    expect(env.api.teamList).toHaveBeenCalledTimes(1)
    for (const name of ['teamChatMessages', 'teamListConversations', 'teamListEpochs', 'teamGetDetail']) expect(env.api[name]).not.toHaveBeenCalled()
  })

  it.each(['page', 'pins'])('ignores late %s and summary responses after switching spaces', async stage => {
    const stale = deferred<ReturnType<typeof page>>()
    const summary = deferred<any>()
    env.states.a = organized(['old'])
    env.api.teamList.mockImplementation((space: string) => space === 'a' ? summary.promise : Promise.resolve({ success: true, data: [{ id: 'b-team', name: 'B' }] }))
    env.api.teamListNativeTasks.mockImplementation((options: { spaceId: string; epochIds?: string[] }) => {
      if (options.spaceId === 'b') return Promise.resolve(page([task('b-task', 'b-team', 'b')]))
      return stage === 'page' || options.epochIds ? stale.promise : Promise.resolve(page([task('a-task', 't', 'a')]))
    })
    let space = 'a'
    const runner = mount(() => useTeamConversationRows(space)); await runner.settle()
    emit()
    space = 'b'; runner.render(); await runner.settle()
    expect(env.listeners.size).toBe(1)
    stale.resolve(page([task('old', 't', 'a')], 'stale-cursor'))
    summary.resolve({ success: true, data: [{ id: 'a-team', name: 'A' }] })
    await runner.settle(); await vi.advanceTimersByTimeAsync(1000); await runner.settle()
    expect(runner.result.tasks.map(item => item.epochId)).toEqual(['b-task'])
    expect(runner.result.teams.map(team => team.id)).toEqual(['b-team'])
    expect(runner.result).toMatchObject({ cursor: null, error: false, loading: false, pins: [] })
    expect(env.api.teamListNativeTasks.mock.calls.filter(([options]: any) => options.spaceId === 'b')).toHaveLength(1)
    expect(env.api.teamListNativeTasks.mock.calls.filter(([options]: any) => options.spaceId === 'a')).toHaveLength(stage === 'page' ? 1 : 2)
  })

  it('keeps a summary failure after task success and reloads summaries on retry', async () => {
    const pending = deferred<ReturnType<typeof page>>()
    env.api.teamList.mockResolvedValueOnce({ success: false, error: 'Unavailable' }).mockResolvedValueOnce({ success: true, data: [{ id: 't', name: 'Recovered' }] })
    env.api.teamListNativeTasks.mockReturnValueOnce(pending.promise)
    const runner = mount(() => useTeamConversationRows('s')); await runner.settle()
    expect(runner.result.error).toBe(true)
    pending.resolve(page([task('ready')])); await runner.settle()
    expect(runner.result.tasks).toHaveLength(1)
    expect(runner.result.error).toBe(true)
    runner.result.refresh(); await runner.settle()
    expect(env.api.teamList).toHaveBeenCalledTimes(2)
    expect(runner.result.teams[0].name).toBe('Recovered')
    await vi.advanceTimersByTimeAsync(250); await runner.settle()
    expect(env.api.teamListNativeTasks).toHaveBeenCalledTimes(2)
    expect(runner.result.error).toBe(false)
  })

  it('does not let a successful summary hide a task failure', async () => {
    const summary = deferred<any>()
    env.api.teamList.mockReturnValueOnce(summary.promise)
    env.api.teamListNativeTasks.mockResolvedValueOnce({ success: false, error: 'Task failure' })
    const runner = mount(() => useTeamConversationRows('s')); await runner.settle()
    expect(runner.result.error).toBe(true)
    summary.resolve({ success: true, data: [] }); await runner.settle()
    expect(runner.result.error).toBe(true)
    runner.result.refresh(); await vi.advanceTimersByTimeAsync(250); await runner.settle()
    expect(runner.result.error).toBe(false)
    expect(env.api.teamList).toHaveBeenCalledTimes(1)
  })

  it('deduplicates a pin returned by both exact lookup and the visible page', async () => {
    env.states.s = organized(['e'])
    env.api.teamListNativeTasks.mockImplementation(async ({ epochIds }: { epochIds?: string[] }) => page([{ ...task('e'), label: epochIds ? 'Older snapshot' : 'Newest snapshot' }]))
    const runner = mount(() => useTeamConversationRows('s')); await runner.settle()
    expect(runner.result.tasks).toHaveLength(1)
    expect(runner.result.tasks[0].label).toBe('Newest snapshot')
    const grouped = buildTeamRows(runner.result.tasks, [], runner.result.pins, () => true)
    expect(grouped.pinned.map(row => row.key)).toEqual(['team:t:e'])
    expect(grouped.rows.map(row => row.key)).toEqual(['team:t'])
  })

  it('clears visible state and pending event refreshes when disabled, then reloads on re-enable', async () => {
    env.api.teamListNativeTasks.mockResolvedValue(page([task('e')], 'next'))
    let enabled = true
    const runner = mount(() => useTeamConversationRows('s', enabled)); await runner.settle()
    emit(); enabled = false; runner.render()
    expect(runner.result).toMatchObject({ tasks: [], teams: [], loading: false, error: false, cursor: null })
    expect(env.listeners.size).toBe(0)
    runner.result.refresh(); runner.result.loadMore()
    await vi.advanceTimersByTimeAsync(1000)
    expect(env.api.teamListNativeTasks).toHaveBeenCalledTimes(1)
    enabled = true; runner.render(); await runner.settle()
    expect(runner.result.tasks).toHaveLength(1)
    expect(env.api.teamListNativeTasks).toHaveBeenCalledTimes(2)
    expect(env.listeners.size).toBe(1)
  })
})

describe('team conversation references', () => {
  it('resolves missing references once, without treating an exact result as a mine page', async () => {
    const recent = Array.from({ length: 50 }, (_, i) => task(String(i)))
    let requested = [...recent, task('50'), task('outside'), task('wrong'), task('unavailable')]
    env.states.s = organized(['0', '50', 'pin'], ['hidden'])
    env.api.teamListNativeTasks.mockImplementation(async ({ epochIds, cursor }: { epochIds?: string[]; cursor?: string }) => {
      if (epochIds) return page([task('50'), task('outside'), task('wrong', 'another'), task('unavailable', 't', 'other'), task('unsolicited'), task('pin'), task('hidden')])
      return cursor ? page([{ ...task('50'), label: 'Updated' }]) : page(recent, 'next')
    })
    const runner = mount(() => useTeamConversationRows('s', true, requested)); await runner.settle()
    expect(env.api.teamListNativeTasks.mock.calls.map(([options]: any) => options)).toEqual([
      { spaceId: 's', scope: 'mine', limit: 50 },
      { spaceId: 's', sidebar: true, epochIds: ['50', 'outside', 'wrong', 'unavailable', 'pin', 'hidden'], limit: 100 },
    ])
    expect(runner.result.pageKeys).toEqual(new Set(recent.map(item => `team:t:${item.epochId}`)))
    expect(runner.result.tasks).toHaveLength(54)
    expect(runner.result.cursor).toBe('next')
    requested = requested.toReversed().map(item => ({ ...item }))
    runner.render(); await runner.settle()
    expect(env.api.teamListNativeTasks).toHaveBeenCalledTimes(2)
    runner.result.loadMore(); await runner.settle()
    expect(runner.result.tasks).toHaveLength(54)
    expect(runner.result.pageKeys.size).toBe(51)
    expect(runner.result.tasks.find(item => item.epochId === '50')?.label).toBe('Updated')
    expect(runner.result.pageKeys.has('team:t:outside')).toBe(false)
    requested = []; env.states.s = {}
    runner.render(); await runner.settle()
    expect(runner.result.tasks.map(item => item.epochId)).toEqual([...recent.map(item => item.epochId), '50'])
    expect(env.api.teamListNativeTasks).toHaveBeenCalledTimes(3)
  })

  it('keeps the page and successful batches if the middle batch fails; retries only failed references', async () => {
    const requested = Array.from({ length: 201 }, (_, i) => task(`old-${i}`))
    let fail = true
    env.api.teamListNativeTasks.mockImplementation(async ({ epochIds }: { epochIds?: string[] }) => {
      if (!epochIds) return page([task('mine')], 'next')
      if (fail && epochIds.includes('old-100')) throw new Error('Offline')
      return page(epochIds.map(id => task(id)))
    })
    const runner = mount(() => useTeamConversationRows('s', true, requested)); await runner.settle()
    expect(runner.result).toMatchObject({ error: true, loading: false, cursor: 'next' })
    expect(runner.result.tasks).toHaveLength(102)
    expect(runner.result.tasks.map(row => row.epochId)).toContain('old-200')
    expect(runner.result.pageKeys).toEqual(new Set(['team:t:mine']))
    fail = false
    env.api.teamListNativeTasks.mockClear()
    runner.result.refresh(); await vi.advanceTimersByTimeAsync(250); await runner.settle()
    expect(env.api.teamListNativeTasks.mock.calls.map(([options]: any) => options)).toEqual([
      { spaceId: 's', limit: 50, scope: 'mine' },
      { spaceId: 's', limit: 100, sidebar: true, epochIds: requested.slice(100, 200).map(row => row.epochId) },
    ])
    expect(runner.result.tasks).toHaveLength(202)
    expect(runner.result.error).toBe(false)
  })

  it('does not lose loaded rows, exact results or the cursor on an append failure', async () => {
    env.api.teamListNativeTasks.mockResolvedValueOnce(page([task('new')], 'older'))
      .mockResolvedValueOnce(page([task('old')]))
      .mockRejectedValueOnce(new Error('Disconnected'))
      .mockResolvedValueOnce(page([task('next')]))
    const runner = mount(() => useTeamConversationRows('s', true, [task('old')])); await runner.settle()
    runner.result.loadMore(); await runner.settle()
    expect(runner.result).toMatchObject({ error: true, cursor: 'older', loading: false })
    expect(runner.result.tasks.map(row => row.epochId)).toEqual(['old', 'new'])
    expect(runner.result.pageKeys).toEqual(new Set(['team:t:new']))
    runner.result.loadMore(); await runner.settle()
    expect(runner.result.error).toBe(false)
    expect(runner.result.pageKeys).toEqual(new Set(['team:t:new', 'team:t:next']))
  })

  it('rejects a late exact response after removing and re-adding the same key', async () => {
    const pending = deferred<ReturnType<typeof page>>()
    let requested = [task('old')]
    env.api.teamListNativeTasks.mockResolvedValueOnce(page([])).mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(page([{ ...task('old'), label: 'new label' }]))
    const runner = mount(() => useTeamConversationRows('s', true, requested)); await runner.settle()
    requested = []; runner.render()
    expect(runner.result.loading).toBe(false)
    requested = [task('old')]; runner.render(); await runner.settle()
    pending.resolve(page([task('old')]))
    await runner.settle()
    expect(runner.result.tasks.map(row => row.label)).toEqual(['new label'])
    expect(runner.result.pageKeys.size).toBe(0)
    expect(env.listeners.size).toBe(1)
  })

  it('rechecks hidden questions and refreshes only the affected team, including work and board changes', async () => {
    env.states.s = organized([], ['hidden'])
    let hidden = task('hidden')
    env.api.teamListNativeTasks.mockImplementation(async ({ epochIds }: { epochIds?: string[] }) =>
      epochIds ? page([hidden, task('away', 'other')]) : page([task('mine')]))
    const runner = mount(() => useTeamConversationRows('s', true, [task('away', 'other')])); await runner.settle()
    env.api.teamListNativeTasks.mockClear()
    hidden = { ...hidden, waitingForMe: true }
    emit(); await vi.advanceTimersByTimeAsync(250); await runner.settle()
    expect(runner.result.tasks.find(item => item.epochId === 'hidden')?.waitingForMe).toBe(true)
    const pulse = () => env.listeners.forEach(listener => listener({ teamId: 't', changed: ['work'], activeEpochIds: ['hidden'] }))
    hidden = { ...hidden, active: true }
    pulse(); await runner.settle()
    expect(runner.result.tasks.find(item => item.epochId === 'hidden')?.active).toBe(true)
    await vi.advanceTimersByTimeAsync(250); await runner.settle()
    pulse(); await vi.advanceTimersByTimeAsync(250); await runner.settle()
    hidden = { ...hidden, failure: { appId: 'm', activityId: 'x' } }
    env.boardListeners.forEach(listener => listener({ teamId: 't', epochId: 'hidden', activity: { status: 'error' } }))
    await vi.advanceTimersByTimeAsync(250); await runner.settle()
    expect(runner.result.tasks.find(item => item.epochId === 'hidden')?.failure).toEqual(hidden.failure)
    expect(env.api.teamListNativeTasks.mock.calls.map(([options]: any) => options.epochIds)).toEqual([undefined, ['hidden'], ['hidden'], ['hidden']])
  })

  it('keeps a task that leaves the source page only while referenced and ignores quiet work pulses', async () => {
    const prior = task('old')
    let requested = [prior]
    env.api.teamListNativeTasks.mockResolvedValueOnce(page([prior]))
      .mockResolvedValueOnce(page([task('new')])).mockResolvedValueOnce(page([prior]))
      .mockResolvedValueOnce(page([task('new')]))
    const runner = mount(() => useTeamConversationRows('s', true, requested)); await runner.settle()
    expect(env.api.teamListNativeTasks).toHaveBeenCalledTimes(1)
    emit(); await vi.advanceTimersByTimeAsync(250); await runner.settle()
    expect(runner.result.tasks.map(row => row.epochId)).toEqual(['old', 'new'])
    expect(runner.result.pageKeys).toEqual(new Set(['team:t:new']))
    env.listeners.forEach(listener => listener({ teamId: 't', changed: ['status', 'work'] }))
    await vi.advanceTimersByTimeAsync(250); await runner.settle()
    expect(env.api.teamListNativeTasks.mock.calls.map(([options]: any) => options.epochIds)).toEqual([undefined, undefined, ['old'], undefined])
    requested = []; runner.render(); await runner.settle()
    expect(runner.result.tasks).toEqual([task('new')])
  })

  it('keeps the newer mine page when an older exact lookup finishes late', async () => {
    const stale = deferred<ReturnType<typeof page>>()
    env.api.teamListNativeTasks.mockResolvedValueOnce(page([], 'next')).mockReturnValueOnce(stale.promise)
      .mockResolvedValueOnce(page([{ ...task('old'), label: 'fresher' }]))
    const runner = mount(() => useTeamConversationRows('s', true, [task('old')])); await runner.settle()
    runner.result.loadMore(); await runner.settle()
    stale.resolve(page([task('old')]))
    await runner.settle()
    expect(runner.result.pageKeys).toEqual(new Set(['team:t:old']))
    expect(runner.result.tasks.map(row => row.label)).toEqual(['fresher'])
    expect(runner.result.loading).toBe(false)
  })

  it.each([['work'], ['work', 'conversations']] as const)('keeps rows visible until a remote refresh resolves (%s, %s)', async (...changed) => {
    const pending = deferred<ReturnType<typeof page>>()
    const current = [{ ...task('mine'), active: true }, task('other', 'b')]
    env.api.teamListNativeTasks.mockResolvedValueOnce(page(current)).mockReturnValueOnce(pending.promise)
    const runner = mount(() => useTeamConversationRows('s')); await runner.settle()
    env.listeners.forEach(listener => listener({ teamId: 't', changed: [...changed] }))
    expect((await runner.settle()).tasks).toEqual(current)
    await vi.advanceTimersByTimeAsync(250)
    expect((await runner.settle()).tasks).toEqual(current)
    pending.resolve(page([task('mine'), task('other', 'b')]))
    expect((await runner.settle()).tasks).toEqual([task('mine'), task('other', 'b')])
    expect(env.api.teamList).toHaveBeenCalledTimes(1)
  })

  it('revokes rows on membership changes and does not forget the category without a removal', async () => {
    const stale = deferred<ReturnType<typeof page>>()
    env.api.teamListNativeTasks.mockResolvedValueOnce(page([task('mine')]))
      .mockResolvedValueOnce(page([task('old')])).mockReturnValueOnce(stale.promise)
    const runner = mount(() => useTeamConversationRows('s', true, [task('old')])); await runner.settle()
    runner.result.refresh(); await vi.advanceTimersByTimeAsync(250); await runner.settle()
    env.listeners.forEach(listener => listener({ teamId: 't', changed: ['members'] }))
    await runner.settle()
    expect(runner.result.tasks).toEqual([])
    stale.resolve(page([task('mine')]))
    await runner.settle(); await vi.advanceTimersByTimeAsync(250); await runner.settle()
    expect(runner.result.tasks).toEqual([])
    expect(runner.result.pageKeys.size).toBe(0)
    expect(forgetCategoryTeam).not.toHaveBeenCalled()
  })

  it('rejects an old lookup if a joined team loses access before it has any rows', async () => {
    const pending = deferred<ReturnType<typeof page>>()
    env.api.teamListNativeTasks.mockResolvedValueOnce(page([])).mockReturnValueOnce(pending.promise)
    const runner = mount(() => useTeamConversationRows('s', true, [task('old')])); await runner.settle()
    env.listeners.forEach(listener => listener({ teamId: 't', changed: ['members'], team: { id: 't', hostNodeId: 'host', owningSpaceId: 'remote' } as any }))
    pending.resolve(page([task('old')]))
    await runner.settle()
    expect(runner.result.tasks).toEqual([])
    await vi.advanceTimersByTimeAsync(250); await runner.settle()
    expect(runner.result.tasks).toEqual([])
    expect(runner.result.loading).toBe(false)
    expect(forgetCategoryTeam).not.toHaveBeenCalled()
  })

  it('forgets a removed team and discards both pending lookups and delayed summaries', async () => {
    const stale = deferred<ReturnType<typeof page>>()
    const summary = deferred<any>()
    env.api.teamList.mockReturnValueOnce(summary.promise)
    env.api.teamListNativeTasks.mockResolvedValueOnce(page([task('mine'), task('stay', 'other')])).mockReturnValueOnce(stale.promise)
    const runner = mount(() => useTeamConversationRows('s', true, [task('old')])); await runner.settle()
    env.listeners.forEach(listener => listener({ teamId: 't', removed: true }))
    await runner.settle()
    stale.resolve(page([task('old')]))
    summary.resolve({ success: true, data: [{ id: 't', name: 'Deleted' }] })
    await runner.settle()
    expect(forgetCategoryTeam).toHaveBeenCalledWith('s', 't')
    expect(runner.result.teams).toEqual([])
    expect(runner.result.pageKeys).toEqual(new Set(['team:other:stay']))
    expect(runner.result.tasks).toEqual([task('stay', 'other')])
    expect(runner.result.loading).toBe(false)
  })
})

describe('buildTeamRows', () => {
  it('marks a team by its id and member count, shared across grouped and pinned rows', () => {
    const roster = Array.from({ length: 5 }, (_, index) => ({ appId: `m${index}`, memberName: `M${index}`, isLead: index === 0 }))
    const result = buildTeamRows([task('pin'), task('chat')], [{ id: 't', name: 'Crew', roster }], ['team:t:pin'], () => true)
    const items = [...result.rows, ...result.pinned].filter(row => row.type === 'team-item')
    expect(items).toHaveLength(2)
    for (const row of items) if (row.type === 'team-item') expect(row.avatar).toEqual({ teamId: 't', members: 5 })
  })
  it('counts members from the summary, then the roster, else none', () => {
    expect(teamMarkSpec({ id: 't', memberCount: 7, roster: [] })).toEqual({ teamId: 't', members: 7 })
    expect(teamMarkSpec({ id: 't', roster: [{ appId: 'a', memberName: 'A', isLead: true }] })).toEqual({ teamId: 't', members: 1 })
    expect(teamMarkSpec({ id: 't' })).toEqual({ teamId: 't', members: 0 })
  })
  it('keeps stable group and task keys, empty teams, and pinned tasks outside collapsed groups', () => {
    const tasks = [task('b1', 'b'), task('a1', 'a'), task('a2', 'a'), task('orphan', 'c')]
    const teams = [{ id: 'a', name: 'Alpha' }, { id: 'b', name: 'Beta' }, { id: 'empty', name: 'Empty' }]
    const pins = ['team:a:a1', 'team:b:b1', 'team:a:a1']
    const grouped = buildTeamRows(tasks, teams, pins, id => id !== 'b')
    expect(grouped.rows.map(row => row.key)).toEqual(['team:a', 'team:a:a2', 'team:b', 'team:empty', 'team:c', 'team:c:orphan'])
    expect(grouped.pinned.map(row => row.key)).toEqual(['team:a:a1', 'team:b:b1'])
    expect(grouped.pinned.every(row => row.type === 'team-item' && row.starred && row.standalone)).toBe(true)
    expect(grouped.rows.filter(row => row.type === 'team-header').map(({ avatar, ...row }) => { expect(avatar).toEqual({ teamId: row.teamId, members: 0 }); return row })).toEqual([
      { type: 'team-header', key: 'team:a', teamId: 'a', name: 'Alpha', collapsed: false },
      { type: 'team-header', key: 'team:b', teamId: 'b', name: 'Beta', collapsed: true },
      { type: 'team-header', key: 'team:empty', teamId: 'empty', name: 'Empty', collapsed: false },
      { type: 'team-header', key: 'team:c', teamId: 'c', name: 'Team c', collapsed: false },
    ])
    expect(buildTeamRows(tasks.map(item => ({ ...item })), teams, pins, id => id !== 'b')).toEqual(grouped)
    const keys = [...grouped.rows, ...grouped.pinned].map(row => row.key)
    expect(new Set(keys).size).toBe(keys.length)
    expect(buildTeamRows(tasks, teams, pins, () => false).rows.every(row => row.type === 'team-header')).toBe(true)
  })
  it('skips removed tasks, keeps the empty group header and offers them back under an open group', () => {
    const result = buildTeamRows([task('a'), task('b')], [{ id: 't', name: 'Crew' }], [], () => true, { 'team:t:a': { kind: 'team', teamId: 't', epochId: 'a' } })
    expect(result.rows.map(row => row.key)).toEqual(['team:t', 'team:t:b', 'team-hidden:t'])
    expect(result.rows.at(-1)).toMatchObject({ type: 'team-hidden', teamId: 't', count: 1 })
    expect(buildTeamRows([task('a')], [{ id: 't', name: 'Crew' }], [], () => true, { 'team:t:a': { kind: 'team', teamId: 't', epochId: 'a' } }).rows.map(row => row.key)).toEqual(['team:t', 'team-hidden:t'])
    expect(buildTeamRows([task('a')], [{ id: 't', name: 'Crew' }], [], () => false, { 'team:t:a': { kind: 'team', teamId: 't', epochId: 'a' } }).rows.map(row => row.key)).toEqual(['team:t'])
  })
  it('marks a group header with its most urgent listed task, leaving out pinned and removed ones', () => {
    const teams = [{ id: 't', name: 'Crew' }]
    const header = (tasks: NativeTeamTask[], pins: string[] = [], hidden = {}) => buildTeamRows(tasks, teams, pins, () => false, hidden).rows[0]
    expect(header([task('a'), task('b')])).not.toHaveProperty('attention')
    expect(header([{ ...task('a'), active: true }, task('b')])).toMatchObject({ attention: 'generating' })
    expect(header([{ ...task('a'), active: true }, { ...task('b'), waitingForMe: true }])).toMatchObject({ attention: 'waiting' })
    expect(header([{ ...task('a'), waitingForMe: true }], ['team:t:a'])).not.toHaveProperty('attention')
    expect(header([{ ...task('a'), waitingForMe: true }], [], { 'team:t:a': { kind: 'team', teamId: 't', epochId: 'a' } })).not.toHaveProperty('attention')
    expect(teamGroupAttention([])).toBeUndefined()
  })
  it('names the teams to open because a listed task waits on the person', () => {
    const tasks = [{ ...task('a', 'x'), waitingForMe: true }, { ...task('b', 'x'), waitingForMe: true }, { ...task('c', 'y'), waitingForMe: true }, { ...task('d', 'z'), waitingForMe: true }, task('e', 'w')]
    expect(teamsWaitingOnMe(tasks, ['team:y:c'], { 'team:z:d': { kind: 'team', teamId: 'z', epochId: 'd' } })).toEqual(['x'])
  })
  it('moves a pinned row into hidden and restores it from another client without reloading its page', async () => {
    env.states.s = organized(['a'])
    env.api.teamListNativeTasks.mockResolvedValue(page([task('a'), task('b')]))
    const runner = mount(() => useTeamConversationRows('s')); await runner.settle()
    expect(runner.result.pins).toEqual(['team:t:a'])
    env.states.s = organized([], ['a'])
    expect(runner.render().pins).toEqual([])
    expect(runner.result.hidden['team:t:a']).toBeDefined()
    env.states.s = {}
    expect(runner.render().hidden).toEqual({})
    expect(runner.result.tasks).toHaveLength(2)
    expect(env.api.teamListNativeTasks).toHaveBeenCalledOnce()
  })
})
