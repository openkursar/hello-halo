import { describe, it, expect, vi, beforeEach } from 'vitest'

const env = vi.hoisted(() => ({
  teamGetDetail: vi.fn(),
  teamListEpochs: vi.fn(),
  teamListConversations: vi.fn(),
  teamOpenConversation: vi.fn(),
  teamArchiveConversation: vi.fn(),
  teamSaveCollab: vi.fn(),
  teamList: vi.fn(),
}))

vi.mock('../../../src/renderer/api', () => ({
  api: new Proxy(
    {
      teamGetDetail: env.teamGetDetail,
      teamListEpochs: env.teamListEpochs,
      teamListConversations: env.teamListConversations,
      teamOpenConversation: env.teamOpenConversation,
      teamArchiveConversation: env.teamArchiveConversation,
      teamSaveCollab: env.teamSaveCollab,
      teamList: env.teamList,
    },
    { get: (target, key: string) => (key in target ? (target as Record<string, unknown>)[key] : vi.fn()) }
  ),
}))
vi.mock('../../../src/renderer/i18n', () => ({ default: { t: (s: string) => s } }))

const { useTeamStore, teamViewOf, isRemoteMemberAppId } = await import('../../../src/renderer/stores/team.store')
const { useTeamViewPrefsStore } = await import('../../../src/renderer/stores/team-view-prefs.store')

const detail = (id: string) => ({ team: { id, name: id }, members: [], edges: [], roster: [], tasks: [], findings: [], activities: [], boardEpochId: 'e' })
const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('two surfaces on two teams', () => {
  beforeEach(() => {
    env.teamGetDetail.mockReset().mockImplementation(async (id: string) => ({ success: true, data: detail(id) }))
    env.teamListEpochs.mockReset().mockResolvedValue({ success: true, data: [] })
    env.teamListConversations.mockReset().mockImplementation(async (id: string) => ({
      success: true,
      data: id === 'B' ? [{ epochId: 'b1' }, { epochId: 'b2' }] : [{ epochId: 'a1' }],
    }))
    useTeamStore.setState({ currentTeamId: null, detail: null, conversations: [], views: {} })
  })

  it('the Teams page on A and a canvas tab on B each show their own team, with no selection tug of war', async () => {
    useTeamStore.getState().selectTeam('A')
    const release = useTeamStore.getState().retainTeamView('B')
    await flush()

    const s = useTeamStore.getState()
    expect(s.currentTeamId).toBe('A')
    expect(s.detail?.team.id).toBe('A')
    expect(s.views.B.detail?.team.id).toBe('B')
    expect(s.views.B.conversations).toHaveLength(2)
    expect(s.conversations).toHaveLength(1)

    // Components read the team of the surface they are in.
    expect(teamViewOf(s, null).detail?.team.id).toBe('A')
    expect(teamViewOf(s, 'B').detail?.team.id).toBe('B')
    expect(teamViewOf(s, 'B').conversations).toHaveLength(2)

    // An update of B refreshes B's view only.
    env.teamListConversations.mockClear()
    useTeamStore.getState().applyTeamUpdated({ teamId: 'B', changed: ['conversations'] })
    await flush()
    expect(env.teamListConversations).toHaveBeenCalledWith('B')
    expect(env.teamListConversations).not.toHaveBeenCalledWith('A')

    expect(useTeamStore.getState().currentTeamId).toBe('A')
    release()
    expect(useTeamStore.getState().views).toEqual({})
  })

  it('reads one task after leaving its team page without truncating the remembered list', async () => {
    const state = useTeamStore.getState()
    state.selectTeam('B')
    const leave = state.holdTeamRoster('B')
    await flush()
    leave()
    const release = state.retainTeamView('B', 'task')
    const close = state.retainTask('B', 'b2')
    await flush()
    expect(env.teamListConversations.mock.calls).toEqual([['B'], ['B', { epochIds: ['b2'] }]])
    expect(useTeamStore.getState().views.B.conversations).toEqual([{ epochId: 'b2' }])
    expect(useTeamStore.getState().conversations).toHaveLength(2)
    const back = state.holdTeamRoster('B')
    await flush()
    expect(env.teamListConversations).toHaveBeenLastCalledWith('B')
    expect(useTeamStore.getState().views.B.conversations).toHaveLength(2)
    back(); close(); release()
  })

  it('reads only mounted task IDs and never replaces a team list with a late task response', async () => {
    const state = useTeamStore.getState()
    const release = state.retainTeamView('B', 'task')
    expect(env.teamListConversations).not.toHaveBeenCalled()
    let finish!: (data: unknown) => void
    env.teamListConversations.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    const close = state.retainTask('B', 'b1')
    expect(env.teamListConversations.mock.calls).toEqual([['B', { epochIds: ['b1'] }]])
    expect(env.teamListEpochs).not.toHaveBeenCalled()
    const closeList = state.retainTeamView('B')
    await flush()
    expect(env.teamListEpochs).toHaveBeenCalledTimes(1)
    expect(env.teamListConversations).toHaveBeenLastCalledWith('B')
    finish({ success: true, data: [{ epochId: 'b1', label: 'obsolete' }] })
    await flush()
    expect(useTeamStore.getState().views.B.conversations).toEqual([{ epochId: 'b1' }, { epochId: 'b2' }])
    closeList()
    state.applyTeamUpdated({ teamId: 'B', changed: ['epochs', 'conversations'] })
    await flush()
    expect(env.teamListEpochs).toHaveBeenCalledTimes(1)
    expect(env.teamListConversations).toHaveBeenLastCalledWith('B', { epochIds: ['b1'] })
    expect(useTeamStore.getState().views.B.conversations).toEqual([{ epochId: 'b1' }])
    close(); release()
  })

  it.each([true, false])('keeps A when B settles after switching back (success: %s)', async success => {
    const state = useTeamStore.getState()
    const release = state.retainTeamView('A', 'task')
    const close = state.retainTask('A', 'a1')
    await flush()
    close()
    let finish!: (data: unknown) => void
    env.teamListConversations.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    state.retainTask('A', 'a2')()
    const back = state.retainTask('A', 'a1')
    finish({ success, data: [{ epochId: 'a2' }] })
    await flush()
    expect(useTeamStore.getState().views.A).toMatchObject({ conversations: [{ epochId: 'a1' }], isLoadingConversations: false, conversationsError: null })
    expect(env.teamListConversations.mock.calls).toEqual([['A', { epochIds: ['a1'] }], ['A', { epochIds: ['a2'] }]])
    env.teamListConversations.mockResolvedValueOnce({ success: true, data: [] })
    await state.loadConversations('A')
    expect(useTeamStore.getState().views.A.conversations).toEqual([])
    back(); release()
  })

  it('reads an updated task on reopening its canvas without fetching it while closed', async () => {
    const state = useTeamStore.getState()
    const home = state.retainTeamView('B', 'task')
    const closeHome = state.retainTask('B', 'b1')
    await flush()
    const canvas = state.retainTeamView('B', 'task')
    env.teamListConversations.mockResolvedValueOnce({ success: true, data: [{ epochId: 'b1' }, { epochId: 'b2', failure: { activityId: 'f' } }] })
    const close = state.retainTask('B', 'b2')
    await flush()
    close(); canvas()
    env.teamListConversations.mockClear()
    vi.useFakeTimers()
    try {
      state.applyTeamBlackboard({ teamId: 'B', epochId: 'b2', kind: 'activity', activity: { status: 'error' } } as Parameters<typeof state.applyTeamBlackboard>[0])
      await vi.runAllTimersAsync()
      expect(env.teamListConversations).not.toHaveBeenCalled()
    } finally { vi.useRealTimers() }

    const refreshed = [{ epochId: 'b1' }, { epochId: 'b2', failure: { activityId: 'new' } }]
    env.teamListConversations.mockResolvedValueOnce({ success: true, data: refreshed })
    const reopen = state.retainTeamView('B', 'task')
    const back = state.retainTask('B', 'b2')
    await flush()
    const rows = useTeamStore.getState().views.B.conversations
    back(); reopen(); closeHome(); home()
    expect(rows).toEqual(refreshed)
    expect(env.teamListConversations.mock.calls).toEqual([['B', { epochIds: ['b1', 'b2'] }]])
  })

  it('a view is shared by its holders and dropped after the last one leaves', async () => {
    const r1 = useTeamStore.getState().retainTeamView('B')
    const r2 = useTeamStore.getState().retainTeamView('B')
    await flush()
    expect(env.teamGetDetail).toHaveBeenCalledTimes(1)
    r1()
    expect(useTeamStore.getState().views.B).toBeDefined()
    r2()
    expect(useTeamStore.getState().views.B).toBeUndefined()
  })

  it('selecting a task in a view leaves the Teams page selection alone', async () => {
    useTeamStore.getState().selectTeam('A')
    const release = useTeamStore.getState().retainTeamView('B')
    await flush()
    useTeamStore.getState().selectViewConversation('B', 'b2')
    expect(useTeamStore.getState().views.B.selectedConversationId).toBe('b2')
    expect(useTeamStore.getState().selectedConversationId).not.toBe('b2')
    release()
  })

  it('starting a task in a canvas tab leaves the Teams page selection and its remembered task alone', async () => {
    useTeamStore.getState().selectTeam('A')
    useTeamStore.setState({ selectedConversationId: 'a1' })
    useTeamViewPrefsStore.getState().setLastTask('A', 'a1')
    const release = useTeamStore.getState().retainTeamView('B')
    await flush()
    env.teamOpenConversation.mockResolvedValueOnce({ success: true, data: { epochId: 'b2' } })

    expect(await useTeamStore.getState().openConversation('B')).toBe('b2')
    expect(useTeamStore.getState().selectedConversationId).toBe('a1')
    expect(useTeamViewPrefsStore.getState().taskByTeam.A).toBe('a1')
    release()
  })

  it('has the newly created row ready for draft promotion without requesting the whole list', async () => {
    const state = useTeamStore.getState()
    const release = state.retainTeamView('B', 'task')
    env.teamOpenConversation.mockResolvedValueOnce({ success: true, data: { epochId: 'b2' } })
    await state.openConversation('B')
    expect(useTeamStore.getState().views.B.conversations).toEqual([{ epochId: 'b2' }])
    const close = state.retainTask('B', 'b2')
    expect(env.teamListConversations.mock.calls).toEqual([['B', { epochIds: ['b2'] }]])
    close(); release()
  })

  it('keeps a failed cleanup check with its task across view changes until confirmed', async () => {
    const state = useTeamStore.getState()
    env.teamArchiveConversation.mockResolvedValueOnce({ success: false }).mockResolvedValueOnce({ success: true })
    await state.archiveConversation('A', 'a1', 123)
    state.selectTeam('B')
    await flush()
    expect(useTeamStore.getState().archiveFailures.get('a1')).toBe(123)
    expect(useTeamStore.getState().archiveFailures.has('b1')).toBe(false)
    await state.archiveConversation('A', 'a1', 123)
    expect(env.teamArchiveConversation).toHaveBeenLastCalledWith('A', 'a1', 123)
    expect(useTeamStore.getState().archiveFailures.has('a1')).toBe(false)
  })

  it('starting a task on the Teams page selects it there', async () => {
    useTeamStore.getState().selectTeam('A')
    await flush()
    env.teamOpenConversation.mockResolvedValueOnce({ success: true, data: { epochId: 'a1' } })

    await useTeamStore.getState().openConversation('A')
    expect(useTeamStore.getState().selectedConversationId).toBe('a1')
  })

  it('keeping a collaboration retains its source room without changing task selection', async () => {
    env.teamListConversations.mockImplementation(async (id: string) => ({
      success: true,
      data: id === 'C' ? [{ epochId: 'room', kind: 'collab' }] : [],
    }))
    env.teamSaveCollab.mockResolvedValueOnce({ success: true })
    env.teamList.mockResolvedValue({ success: true, data: [] })
    useTeamStore.getState().selectTeam('A')
    const release = useTeamStore.getState().retainTeamView('C')
    await flush()
    useTeamStore.getState().selectViewConversation('C', null)
    env.teamGetDetail.mockClear()

    expect(await useTeamStore.getState().saveCollab('C')).toBe(true)
    expect(env.teamGetDetail).toHaveBeenCalledWith('C')
    expect(useTeamStore.getState().views.C.selectedConversationId).toBeNull()
    expect(useTeamStore.getState().views.C.conversations).toEqual([{ epochId: 'room', kind: 'collab' }])
    expect(useTeamStore.getState().selectedConversationId).not.toBe('room')
    release()
  })

  it('resolves a remote member from whichever surface shows its team', async () => {
    const remoteDetail = {
      ...detail('B'),
      members: [{ appId: 'm1', origin: 'remote', ownerNodeId: 'node-2' }],
    }
    env.teamGetDetail.mockImplementation(async (id: string) => ({ success: true, data: id === 'B' ? remoteDetail : detail(id) }))
    useTeamStore.getState().selectTeam('A')
    const release = useTeamStore.getState().retainTeamView('B')
    await flush()

    expect(isRemoteMemberAppId('B', 'm1')).toBe(true)
    expect(isRemoteMemberAppId('A', 'm1')).toBe(false)
    release()
  })
})
