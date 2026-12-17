import { describe, it, expect, vi, beforeEach } from 'vitest'

const env = vi.hoisted(() => ({
  teamGetDetail: vi.fn(),
  teamListEpochs: vi.fn(),
  teamListConversations: vi.fn(),
}))

vi.mock('../../../src/renderer/api', () => ({
  api: new Proxy(
    { teamGetDetail: env.teamGetDetail, teamListEpochs: env.teamListEpochs, teamListConversations: env.teamListConversations },
    { get: (target, key: string) => (key in target ? (target as Record<string, unknown>)[key] : vi.fn()) }
  ),
}))
vi.mock('../../../src/renderer/i18n', () => ({ default: { t: (s: string) => s } }))

const { useTeamStore, memberById } = await import('../../../src/renderer/stores/team.store')

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}

function detail(boardEpochId: string | null, extra: Record<string, unknown> = {}) {
  return {
    team: { id: 't', name: 'Team' },
    members: [],
    edges: [],
    roster: [],
    tasks: [],
    findings: [],
    activities: [],
    boardEpochId,
    ...extra,
  }
}

function activity(id: string, epochId: string) {
  return { id, teamId: 't', epochId, kind: 'message', actorAppId: 'a', targetAppId: null, subject: id, body: null, refId: null, correlationId: null, status: null, createdAt: 1 }
}

describe('team board reloads', () => {
  beforeEach(() => {
    env.teamGetDetail.mockReset().mockResolvedValue({ success: true, data: detail('e1') })
    env.teamListEpochs.mockReset().mockResolvedValue({ success: true, data: [] })
    env.teamListConversations.mockReset().mockResolvedValue({ success: true, data: [] })
    useTeamStore.setState({ currentTeamId: 't', detail: detail('e1') as never })
  })

  it('a burst of team:updated events costs one fetch per surface plus one trailing rerun', async () => {
    const gate = deferred<unknown>()
    env.teamGetDetail.mockReturnValueOnce(gate.promise)
    for (let i = 0; i < 50; i++) useTeamStore.getState().applyTeamUpdated({ teamId: 't' })
    expect(env.teamGetDetail).toHaveBeenCalledTimes(1)
    gate.resolve({ success: true, data: detail('e1') })
    await useTeamStore.getState().loadDetail('t')
    expect(env.teamGetDetail).toHaveBeenCalledTimes(2)
    expect(env.teamListEpochs.mock.calls.length).toBeLessThanOrEqual(2)
    expect(env.teamListConversations.mock.calls.length).toBeLessThanOrEqual(2)
  })

  it('a caller awaiting a reload that joined an in-flight request sees a fetch started after its call', async () => {
    const first = deferred<unknown>()
    env.teamGetDetail
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce({ success: true, data: detail('e1', { tasks: [{ id: 'after' }] }) })
    void useTeamStore.getState().loadDetail('t')
    const awaited = useTeamStore.getState().loadDetail('t')
    first.resolve({ success: true, data: detail('e1') })
    await awaited
    expect(useTeamStore.getState().detail?.tasks.map((task) => task.id)).toEqual(['after'])
  })

  it('merges a board row of the shown epoch without any fetch', () => {
    useTeamStore.getState().applyTeamBlackboard({ teamId: 't', epochId: 'e1', kind: 'activity', activity: activity('a1', 'e1') as never })
    expect(useTeamStore.getState().detail?.activities?.map((a) => a.id)).toEqual(['a1'])
    expect(env.teamGetDetail).not.toHaveBeenCalled()
    expect(env.teamListConversations).not.toHaveBeenCalled()
  })

  it('merges a row of another epoch live, so that epoch’s task room updates without a fetch', () => {
    useTeamStore.getState().applyTeamBlackboard({ teamId: 't', epochId: 'e2', kind: 'activity', activity: activity('a2', 'e2') as never })
    expect(useTeamStore.getState().detail?.activities?.map((a) => a.id)).toEqual(['a2'])
    expect(env.teamGetDetail).not.toHaveBeenCalled()
  })

  it('merges into a canvas team view too, for any epoch', () => {
    useTeamStore.setState({ currentTeamId: null, detail: null, views: { t: { detail: detail('e1'), epochs: [], conversations: [], conversationsError: null, isLoadingDetail: false, isLoadingConversations: false, selectedConversationId: null, error: null } as never } })
    useTeamStore.getState().applyTeamBlackboard({ teamId: 't', epochId: 'e3', kind: 'activity', activity: activity('a3', 'e3') as never })
    expect(useTeamStore.getState().views.t.detail?.activities?.map((a) => a.id)).toEqual(['a3'])
    expect(env.teamGetDetail).not.toHaveBeenCalled()
    useTeamStore.setState({ views: {} })
  })

  it('a board that shows no epoch yet merges the row and asks which epoch to show', () => {
    useTeamStore.setState({ detail: detail(null) as never })
    useTeamStore.getState().applyTeamBlackboard({ teamId: 't', epochId: 'e2', kind: 'activity', activity: activity('a2', 'e2') as never })
    expect(useTeamStore.getState().detail?.activities?.map((a) => a.id)).toEqual(['a2'])
    expect(env.teamGetDetail).toHaveBeenCalledTimes(1)
  })

  it('reads the task again once for a burst of its task rows, and the whole list for a task it has not seen', async () => {
    useTeamStore.setState({ conversations: [{ epochId: 'e1' }] as never })
    for (let i = 0; i < 10; i++) {
      useTeamStore.getState().applyTeamBlackboard({
        teamId: 't', epochId: 'e1', kind: 'task',
        task: { id: `k${i}`, teamId: 't', epochId: 'e1', title: 'x', assigneeAppId: null, status: 'pending', resultRef: null, note: null, parentId: null, createdByAppId: 'a', createdAt: 0, updatedAt: 0 } as never,
      })
    }
    expect(useTeamStore.getState().detail?.tasks).toHaveLength(10)
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(env.teamListConversations).toHaveBeenCalledTimes(1)
    expect(env.teamListConversations).toHaveBeenCalledWith('t', { epochIds: ['e1'] })
    useTeamStore.getState().applyTeamBlackboard({ teamId: 't', epochId: 'new', kind: 'finding', finding: { id: 'f', teamId: 't', epochId: 'new', authorAppId: 'a', content: 'c', ref: null, createdAt: 0 } as never })
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(env.teamListConversations).toHaveBeenLastCalledWith('t')
  })

  it('reloads only what a team:updated says changed', async () => {
    useTeamStore.getState().applyTeamUpdated({ teamId: 't', changed: ['members'] })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(env.teamGetDetail).toHaveBeenCalledTimes(1)
    expect(env.teamListEpochs).not.toHaveBeenCalled()
    expect(env.teamListConversations).not.toHaveBeenCalled()

    useTeamStore.getState().applyTeamUpdated({ teamId: 't', changed: ['conversations'] })
    expect(env.teamListConversations).toHaveBeenCalledTimes(1)
    expect(env.teamListEpochs).not.toHaveBeenCalled()
    expect(env.teamGetDetail).toHaveBeenCalledTimes(1)

    useTeamStore.getState().applyTeamUpdated({ teamId: 't', changed: ['status'] })
    expect(env.teamGetDetail).toHaveBeenCalledTimes(1)
    expect(env.teamListEpochs).not.toHaveBeenCalled()

    // Who is working moved: the task rows take the active list in place, and only the two
    // tasks that started or stopped are read again. With no team page mounted, the team's
    // detail is not read, even though the Teams selection still names this team.
    await new Promise((resolve) => setTimeout(resolve, 0))
    useTeamStore.setState({ conversations: [{ epochId: 'e1', active: false }, { epochId: 'e2', active: true }, { epochId: 'e3', active: false }] as never })
    env.teamListConversations.mockClear()
    env.teamListConversations.mockResolvedValueOnce({ success: true, data: [{ epochId: 'e1', active: true, label: 'fresh' }, { epochId: 'e2', active: false, completed: true }] })
    useTeamStore.getState().applyTeamUpdated({ teamId: 't', changed: ['status', 'work'], activeEpochIds: ['e1'] })
    expect(useTeamStore.getState().conversations.map(item => [item.epochId, item.active])).toEqual([['e1', true], ['e2', false], ['e3', false]])
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(env.teamListConversations).toHaveBeenCalledTimes(1)
    expect(env.teamListConversations).toHaveBeenCalledWith('t', { epochIds: ['e1', 'e2'] })
    expect(useTeamStore.getState().conversations).toMatchObject([{ epochId: 'e1', label: 'fresh' }, { epochId: 'e2', completed: true }, { epochId: 'e3' }])
    expect(env.teamGetDetail).toHaveBeenCalledTimes(1)
    expect(env.teamListEpochs).not.toHaveBeenCalled()

    // A mounted team page lists every member's work, so a pulse reads its roster.
    const page = useTeamStore.getState().holdTeamRoster('t')
    useTeamStore.getState().applyTeamUpdated({ teamId: 't', changed: ['status', 'work'], activeEpochIds: ['e1'] })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(env.teamGetDetail).toHaveBeenCalledTimes(2)
    page()
    env.teamListConversations.mockClear()

    // A pulse without the list (a joined node) reads the roster and the tasks again.
    useTeamStore.getState().applyTeamUpdated({ teamId: 't', changed: ['status', 'work'] })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(env.teamGetDetail).toHaveBeenCalledTimes(3)
    expect(env.teamListConversations).toHaveBeenCalledTimes(1)
  })

  it('reads again just the task a failure, or the next act after it, is recorded in', async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
    useTeamStore.setState({ conversations: [{ epochId: 'e1' }, { epochId: 'e2', failure: { appId: 'a', activityId: 'x' } }] as never })
    env.teamListConversations.mockClear()
    const act = (epochId: string, status: string) => ({ teamId: 't', epochId, kind: 'activity' as const, activity: { id: `${epochId}-${status}`, teamId: 't', epochId, kind: 'message', actorAppId: 'a', targetAppId: 'b', subject: 's', body: null, refId: null, correlationId: null, status, createdAt: 1 } as never })
    useTeamStore.getState().applyTeamBlackboard(act('e1', 'sent'))
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(env.teamListConversations).not.toHaveBeenCalled()
    useTeamStore.getState().applyTeamBlackboard(act('e1', 'error'))
    useTeamStore.getState().applyTeamBlackboard(act('e2', 'sent'))
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(env.teamListConversations).toHaveBeenCalledTimes(1)
    expect(env.teamListConversations).toHaveBeenCalledWith('t', { epochIds: ['e1', 'e2'] })
  })

  it('takes a work pulse in place on a surface that shows one task, reading only the task that moved', async () => {
    useTeamStore.setState({ currentTeamId: null })
    const release = useTeamStore.getState().retainTeamView('t')
    await new Promise((resolve) => setTimeout(resolve, 0))
    useTeamStore.setState(s => ({ views: { ...s.views, t: { ...s.views.t, conversations: [{ epochId: 'e1', active: false }] as never } } }))
    env.teamGetDetail.mockClear(); env.teamListConversations.mockClear(); env.teamListEpochs.mockClear()
    useTeamStore.getState().applyTeamUpdated({ teamId: 't', changed: ['status', 'work'], activeEpochIds: ['e1'] })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(useTeamStore.getState().views.t.conversations[0].active).toBe(true)
    expect(env.teamGetDetail).not.toHaveBeenCalled()
    expect(env.teamListEpochs).not.toHaveBeenCalled()
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(env.teamListConversations).toHaveBeenCalledWith('t', { epochIds: ['e1'] })
    release()
  })

  it('indexes members once per detail', () => {
    const members = [{ appId: 'a', memberName: 'A' }, { appId: 'b', memberName: 'B' }]
    const d = detail('e1', { members }) as never
    expect(memberById(d, 'b')?.memberName).toBe('B')
    expect(memberById(d, 'z')).toBeUndefined()
    expect(memberById(null, 'a')).toBeUndefined()
  })
})
