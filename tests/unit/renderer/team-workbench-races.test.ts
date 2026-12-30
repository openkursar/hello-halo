import { afterEach, expect, it, vi } from 'vitest'
const env = vi.hoisted(() => ({ runner: null as any, api: {} as Record<string, any>, live: { isGenerating: false, thoughts: [] }, entries: new Set<(data: any) => void>(), responses: new Set<(data: any) => void>(), histories: new Set<(data: any) => void>(), updates: new Set<(data: any) => void>() }))
vi.mock('react', () => ({
  useState: (initial: any) => env.runner.state(initial), useRef: (initial: any) => env.runner.ref(initial),
  useMemo: (compute: any, deps: any[]) => env.runner.memo(compute, deps),
  useEffect: (effect: any, deps: any[]) => env.runner.effect(effect, deps),
  createContext: (value: any) => ({ Provider: () => null, _value: value }),
  useContext: (context: any) => context._value,
}))
vi.mock('../../../src/renderer/api', () => ({ api: env.api }))
vi.mock('../../../src/renderer/i18n', () => ({ default: { t: (s: string) => s } }))
vi.mock('../../../src/renderer/hooks/useConversationDetail', () => ({ useConversationDetail: () => {} }))
vi.mock('../../../src/renderer/stores/chat.store', () => ({ useChatStore: (select: any) => select({ getSession: () => env.live }) }))
vi.mock('../../../src/renderer/stores/team.store', async importOriginal => {
  const original = await importOriginal<typeof import('../../../src/renderer/stores/team.store')>()
  return { ...original, useTeamStore: Object.assign((select: any) => select(original.useTeamStore.getState()), original.useTeamStore) }
})
import { useTaskBoard } from '../../../src/renderer/components/team/workbench/useTaskBoard'
import { useTaskReports } from '../../../src/renderer/components/team/workbench/useTaskReports'
import { useTaskDecisions } from '../../../src/renderer/components/team/workbench/useTaskDecisions'
import { useExecutionState } from '../../../src/renderer/components/team/workbench/useExecutionState'
import { useTeamStore } from '../../../src/renderer/stores/team.store'
import { invalidateTeamSessionHistory, loadTeamSessionHistory, retainTeamSessionHistory } from '../../../src/renderer/components/team/session-history'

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
function listen(set: Set<any>) { return (callback: any) => { set.add(callback); return () => set.delete(callback) } }
function prepare() {
  env.api.onTeamUpdated = listen(env.updates); env.api.onAppActivityEntry = listen(env.entries); env.api.onAppEscalationResolved = listen(env.responses); env.api.onTeamMemberHistory = listen(env.histories)
  env.api.teamChatMessages = vi.fn().mockResolvedValue({ success: true, data: [] })
}

it('returns the task created by this Run even when detail already points at a newer parallel run', async () => {
  prepare()
  const detail: any = { team: { id: 'run-team', currentEpochId: 'other-run', name: 'Team' }, members: [], roster: [], activities: [] }
  env.api.teamRun = vi.fn().mockResolvedValue({ success: true, data: { epochId: 'requested-run' } })
  env.api.teamGetDetail = vi.fn().mockResolvedValue({ success: true, data: detail })
  env.api.teamListConversations = vi.fn().mockResolvedValue({ success: true, data: [{ epochId: 'requested-run' }, { epochId: 'other-run' }] })
  useTeamStore.setState({ currentTeamId: 'run-team', detail })
  expect(await useTeamStore.getState().runTeam('run-team')).toEqual({ epochId: 'requested-run' })
  expect(useTeamStore.getState().detail?.team.currentEpochId).toBe('other-run')
  expect(env.api.teamListConversations).toHaveBeenCalledWith('run-team')
})
afterEach(() => { runners.splice(0).forEach(runner => runner.close()); env.entries.clear(); env.responses.clear(); env.histories.clear(); env.updates.clear(); env.live = { isGenerating: false, thoughts: [] }; vi.useRealTimers() })

it('replays invalidation during an in-flight history request before resolving all readers', async () => {
  prepare()
  const old = deferred<any>(); const fresh = deferred<any>()
  env.api.teamChatMessages.mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise)
  const release = retainTeamSessionHistory('a', 's', 't', 'e')
  const first = loadTeamSessionHistory('a', 's', 't', 'e'); const second = loadTeamSessionHistory('a', 's', 't', 'e')
  await Promise.resolve()
  invalidateTeamSessionHistory('a', 's', 't', 'e'); invalidateTeamSessionHistory('a', 's', 't', 'e')
  const third = loadTeamSessionHistory('a', 's', 't', 'e')
  old.resolve({ success: true, data: [{ id: 'old', seq: 1, role: 'assistant', content: 'Earlier output' }] })
  for (let i = 0; i < 4; i++) await Promise.resolve()
  expect(env.api.teamChatMessages).toHaveBeenCalledTimes(2)
  fresh.resolve({ success: true, data: [{ id: 'old', seq: 1, role: 'assistant', content: 'Earlier output' }, { id: 'final', seq: 2, role: 'assistant', content: 'Final output' }] })
  for (const result of await Promise.all([first, second, third])) expect(result.data).toHaveLength(2)
  release()
})
it('live execution start and end win over an older snapshot, including a late response', async () => {
  prepare(); vi.useFakeTimers(); vi.setSystemTime(1000)
  const old = deferred<any>()
  env.api.appChatSessionState = vi.fn().mockReturnValueOnce(old.promise)
  const runner = mount(() => useExecutionState('t', 'e', 'a', false))
  vi.setSystemTime(1001); env.live = { isGenerating: true, thoughts: [] }; runner.render()
  old.resolve({ success: true, data: { isActive: false, thoughts: [] } }); await runner.settle()
  expect(runner.result.active).toBe(true)
  vi.setSystemTime(1002); env.live = { isGenerating: false, thoughts: [] }; runner.render()
  expect(runner.result.active).toBe(false)
})
it('a closed decision stays closed after a delayed initial page and ignores foreign responses', async () => {
  prepare(); const page = deferred<any>(); env.api.appGetActivity = vi.fn().mockReturnValue(page.promise)
  const runner = mount(() => useTaskDecisions('t', 'e', ['a']))
  const entry = { id: 'd', appId: 'a', type: 'escalation', content: { summary: 'Confirm', teamContext: { teamId: 't', epochId: 'e' } } }
  for (const listener of env.entries) listener({ entry: { ...entry, content: { ...entry.content, resolution: { reason: 'task_closed', ts: 10 } } } })
  runner.render()
  for (const listener of env.responses) listener({ appId: 'a', teamId: 'other', epochId: 'e', entryId: 'd', response: { choice: 'Wrong', ts: 11 } })
  page.resolve({ success: true, data: [entry] }); await runner.settle()
  expect(runner.result.entries[0].content.resolution?.reason).toBe('task_closed')
  expect(runner.result.entries[0].userResponse).toBeUndefined()
})
it('retains task A live records when a later detail response contains task B', async () => {
  prepare()
  let detail: any = { team: { id: 't' }, activities: [], tasks: [], findings: [] }
  env.api.teamEpochBoard = vi.fn().mockResolvedValue({ success: true, data: { epoch: { id: 'a' }, activities: [], tasks: [], findings: [], members: [] } })
  const snapshot = deferred<any>()
  env.api.teamEpochBoard.mockReturnValueOnce(snapshot.promise)
  const runner = mount(() => useTaskBoard(detail, 'a')); await runner.settle()
  detail = { ...detail, activities: [{ id: 'a1', epochId: 'a' }], tasks: [{ id: 'task-a', epochId: 'a', updatedAt: 2, status: 'done' }], findings: [{ id: 'output-a', epochId: 'a' }] }; runner.render()
  detail = { ...detail, activities: [{ id: 'b1', epochId: 'b' }], tasks: [{ id: 'task-b', epochId: 'b' }], findings: [] }; runner.render()
  snapshot.resolve({ success: true, data: { epoch: { id: 'a' }, activities: [], tasks: [{ id: 'task-a', epochId: 'a', updatedAt: 1, status: 'pending' }], findings: [], members: [] } }); await runner.settle()
  expect(runner.result.activities.map(row => row.id)).toEqual(['a1'])
  expect(runner.result.board?.tasks[0].status).toBe('done')
  expect(runner.result.board?.findings[0].id).toBe('output-a')
})
it('retains a witnessed deadline in the open workbench but does not infer one from the stored wait receipt on a cold open', async () => {
  prepare()
  const teamId = 'review', epochId = 'task'
  const receipt = { id: 'receipt', teamId, epochId, actorAppId: 'worker', targetAppId: 'lead', kind: 'reply' as const, status: 'timeout' as const,
    subject: 'Timed out', body: null, refId: null, correlationId: 'request', createdAt: 100 }
  const detail: any = { team: { id: teamId }, roster: [], members: [], tasks: [], findings: [], activities: [] }
  const board = { epoch: { id: epochId, teamId }, tasks: [], findings: [], members: [], roster: [], activities: [] }
  const mountBoard = () => mount(() => useTaskBoard(useTeamStore.getState().detail!, epochId))
  useTeamStore.setState({ currentTeamId: teamId, detail })
  env.api.teamEpochBoard = vi.fn().mockResolvedValue({ success: true, data: board })
  const open = mountBoard(); await open.settle()
  useTeamStore.getState().applyTeamBlackboard({ teamId, epochId, kind: 'activity', activity: { ...receipt, teamTurnTimeoutMs: 720_000 } })
  open.render(); await open.settle()
  expect(open.result.activities).toEqual([{ ...receipt, teamTurnTimeoutMs: 720_000 }])
  expect(env.api.teamEpochBoard).toHaveBeenCalledTimes(1)
  open.close()

  // No viewer retained the detail buffer: reopening reads only the stored receipt.
  useTeamStore.setState({ currentTeamId: teamId, detail })
  env.api.teamEpochBoard.mockResolvedValue({ success: true, data: { ...board, activities: [receipt] } })
  const reopened = mountBoard(); await reopened.settle()
  expect(reopened.result.activities).toEqual([receipt])
  expect(env.api.teamEpochBoard).toHaveBeenCalledTimes(2)
  expect(env.api.teamChatMessages).not.toHaveBeenCalled()
})

it('keeps every task when a burst exceeds the targeted refresh limit', async () => {
  prepare()
  vi.useFakeTimers()
  const conversations = Array.from({ length: 101 }, (_, i) => ({ epochId: `burst-${i}`, label: 'old' }))
  env.api.teamListConversations = vi.fn(async (_teamId, query) => ({ success: true, data: conversations
    .filter(item => !query || query.epochIds.includes(item.epochId))
    .map(item => ({ ...item, label: 'updated' })) }))
  useTeamStore.setState({ currentTeamId: 'burst', conversations: conversations as never })
  useTeamStore.getState().refreshConversations('burst', conversations.map(item => item.epochId))
  await vi.advanceTimersByTimeAsync(500)
  expect(useTeamStore.getState().conversations.map(item => item.label)).toEqual(Array(101).fill('updated'))
})

it('a successful team update with the activity drawer mounted stays within three IPCs', async () => {
  prepare()
  const detail: any = { team: { id: 't', name: 'Team' }, members: [], roster: [{ appId: 'a', memberName: 'A', spaceId: 's' }], activities: [], tasks: [], findings: [] }
  env.api.teamEpochBoard = vi.fn().mockResolvedValue({ success: true, data: { epoch: { id: 'e' }, activities: [], tasks: [], findings: [], members: [] } })
  env.api.teamGetDetail = vi.fn().mockResolvedValue({ success: true, data: detail })
  env.api.teamListEpochs = vi.fn().mockResolvedValue({ success: true, data: [] })
  env.api.teamListConversations = vi.fn().mockResolvedValue({ success: true, data: [{ epochId: 'e', lastActivityAt: 999 }] })
  useTeamStore.setState({ currentTeamId: 't', detail })
  const runner = mount(() => { const current = useTeamStore.getState().detail!; return { board: useTaskBoard(current, 'e'), reports: useTaskReports('t', 'e', current.roster, 0) } })
  await runner.settle()
  expect(env.api.teamEpochBoard).toHaveBeenCalledTimes(1)
  expect(env.api.teamChatMessages).toHaveBeenCalledTimes(1)
  expect(runner.result.board.board).not.toBeNull()
  env.api.teamEpochBoard.mockClear(); env.api.teamChatMessages.mockClear()
  useTeamStore.getState().applyTeamUpdated({ teamId: 't' }); await runner.settle(); runner.render(); await runner.settle()
  expect(env.api.teamGetDetail).toHaveBeenCalledTimes(1)
  expect(env.api.teamListEpochs).toHaveBeenCalledTimes(1)
  expect(env.api.teamListConversations).toHaveBeenCalledTimes(1)
  expect(env.api.teamEpochBoard).not.toHaveBeenCalled()
  expect(env.api.teamChatMessages).not.toHaveBeenCalled()
})

it('live stop is not hidden by an earlier active snapshot', async () => {
  prepare(); vi.useFakeTimers(); vi.setSystemTime(2000)
  env.api.appChatSessionState = vi.fn().mockResolvedValue({ success: true, data: { isActive: true, thoughts: [] } })
  const runner = mount(() => useExecutionState('t', 'e', 'a', false)); await runner.settle()
  expect(runner.result.active).toBe(true)
  vi.setSystemTime(2001); env.live = { isGenerating: true, thoughts: [] }; runner.render()
  vi.setSystemTime(2002); env.live = { isGenerating: false, thoughts: [] }; runner.render()
  expect(runner.result.active).toBe(false)
})
it('accepts a detail without optional activities without a render loop', async () => {
  prepare()
  const detail: any = { team: { id: 't' }, tasks: [], findings: [] }
  env.api.teamEpochBoard = vi.fn().mockResolvedValue({ success: true, data: { epoch: { id: 'e' }, tasks: [], findings: [], members: [] } })
  const runner = mount(() => useTaskBoard(detail, 'e')); await runner.settle()
  expect(runner.result.activities).toEqual([])
  expect(env.api.teamEpochBoard).toHaveBeenCalledTimes(1)
})


it.each([['failure-ignored', 'failureIgnored'], ['execution-recovered', 'executionRecovered']])('keeps %s received during a history read without inserting it into the record', async (prefix, flag) => {
  prepare()
  const detail: any = { team: { id: 'team' }, activities: [], tasks: [], findings: [] }
  const snapshot = deferred<unknown>()
  env.api.teamEpochBoard = vi.fn().mockReturnValue(snapshot.promise)
  const runner = mount(() => useTaskBoard(detail, 'task'))
  const failure = { epochId: 'task', id: 'original', kind: 'reply', status: 'error', subject: '429 rate limit' }
  const other = { ...failure, id: 'another' }
  const marker = { epochId: 'task', id: 'marker', kind: 'decision', status: null, refId: failure.id, correlationId: `${prefix}:original` }
  detail.activities = [marker, { ...marker, epochId: 'elsewhere', refId: other.id, correlationId: 'failure-ignored:another' }]
  runner.render()
  snapshot.resolve({ success: true, data: { activities: [failure, other], tasks: [], findings: [] } })
  await runner.settle()
  expect(runner.result.activities).toEqual([{ ...failure, [flag]: true }, other])
  detail.activities = [failure]
  runner.render()
  expect(runner.result.activities).toEqual([{ ...failure, [flag]: true }, other])
  expect(env.api.teamEpochBoard).toHaveBeenCalledTimes(1)
})

it('coalesces scoped member status refreshes without reloading activity history', async () => {
  prepare(); vi.useFakeTimers()
  const detail: any = { team: { id: 't' }, activities: [], tasks: [], findings: [] }
  env.api.teamEpochBoard = vi.fn().mockResolvedValue({ success: true, data: { epoch: { id: 'a', teamId: 't' }, activities: [{ id: 'history' }], tasks: [], findings: [], members: [], roster: [] } })
  env.api.teamEpochRoster = vi.fn().mockResolvedValue({ success: true, data: { members: [{ appId: 'new' }], roster: [{ appId: 'new', status: 'working' }] } })
  const runner = mount(() => useTaskBoard(detail, 'a'))
  await runner.settle()
  for (const event of [{ teamId: 'other', changed: ['members'] }, { teamId: 't', epochId: 'b', changed: ['members'] }, { teamId: 't', changed: ['board'] }]) {
    for (const listener of env.updates) listener(event)
  }
  await vi.advanceTimersByTimeAsync(200); await runner.settle()
  expect(env.api.teamEpochRoster).not.toHaveBeenCalled()
  for (let i = 0; i < 10; i++) for (const listener of env.updates) listener({ teamId: 't', epochId: 'a', changed: [i % 2 ? 'members' : 'status'] })
  await vi.advanceTimersByTimeAsync(199)
  expect(env.api.teamEpochRoster).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1); await runner.settle()
  expect(env.api.teamEpochRoster).toHaveBeenCalledTimes(1)
  expect(env.api.teamEpochBoard).toHaveBeenCalledTimes(1)
  expect(runner.result.board?.roster).toEqual([{ appId: 'new', status: 'working' }])
  expect(runner.result.activities).toEqual([{ id: 'history' }])
  runner.close()
  expect(env.updates.size).toBe(0)
})

it('replays one roster refresh after in-flight invalidation and drops a closed scope response', async () => {
  prepare(); vi.useFakeTimers()
  const detail: any = { team: { id: 't' }, activities: [], tasks: [], findings: [] }
  env.api.teamEpochBoard = vi.fn().mockResolvedValue({ success: true, data: { epoch: { id: 'a', teamId: 't' }, activities: [], tasks: [], findings: [], members: [], roster: [] } })
  const first = deferred<any>(), second = deferred<any>()
  env.api.teamEpochRoster = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
  const runner = mount(() => useTaskBoard(detail, 'a')); await runner.settle()
  const update = () => { for (const listener of env.updates) listener({ teamId: 't', epochId: 'a', changed: ['members'] }) }
  update(); await vi.advanceTimersByTimeAsync(200)
  update(); update(); await vi.advanceTimersByTimeAsync(200)
  expect(env.api.teamEpochRoster).toHaveBeenCalledTimes(1)
  first.resolve({ success: true, data: { members: [], roster: [{ appId: 'first' }] } }); await runner.settle()
  await vi.advanceTimersByTimeAsync(200)
  expect(env.api.teamEpochRoster).toHaveBeenCalledTimes(2)
  runner.close()
  second.resolve({ success: true, data: { members: [], roster: [{ appId: 'closed' }] } }); await runner.settle()
  expect(runner.result.board?.roster).toEqual([{ appId: 'first' }])
  expect(env.api.teamEpochBoard).toHaveBeenCalledTimes(1)
})

it('keeps a newer roster when the initial full board arrives later', async () => {
  prepare(); vi.useFakeTimers()
  const detail: any = { team: { id: 't' }, activities: [], tasks: [], findings: [] }
  const board = deferred<any>()
  env.api.teamEpochBoard = vi.fn().mockReturnValue(board.promise)
  env.api.teamEpochRoster = vi.fn().mockResolvedValue({ success: true, data: { members: [{ appId: 'new' }], roster: [{ appId: 'new' }] } })
  const runner = mount(() => useTaskBoard(detail, 'a')); await runner.settle()
  for (const listener of env.updates) listener({ teamId: 't', epochId: 'a', changed: ['members'] })
  await vi.advanceTimersByTimeAsync(200); await runner.settle()
  board.resolve({ success: true, data: { epoch: { id: 'a', teamId: 't' }, activities: [{ id: 'history' }], tasks: [], findings: [], members: [], roster: [] } }); await runner.settle()
  expect(runner.result.board?.roster).toEqual([{ appId: 'new' }])
  expect(runner.result.activities).toEqual([{ id: 'history' }])
})

it('keeps a newer roster failure visible when an older board succeeds', async () => {
  prepare(); vi.useFakeTimers()
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  try {
    const detail: any = { team: { id: 't' }, activities: [], tasks: [], findings: [] }
    const board = deferred<any>()
    env.api.teamEpochBoard = vi.fn().mockReturnValue(board.promise)
    env.api.teamEpochRoster = vi.fn().mockResolvedValue({ success: false, error: 'Connection unavailable' })
    const runner = mount(() => useTaskBoard(detail, 'a')); await runner.settle()
    for (const listener of env.updates) listener({ teamId: 't', epochId: 'a', changed: ['members'] })
    await vi.advanceTimersByTimeAsync(200); await runner.settle()
    board.resolve({ success: true, data: { epoch: { id: 'a', teamId: 't' }, activities: [], tasks: [], findings: [], members: [], roster: [] } }); await runner.settle()
    expect(runner.result.failed).toBe(true)
    expect(warn).toHaveBeenCalledTimes(1)
    env.api.teamEpochBoard.mockResolvedValue({ success: true, data: { epoch: { id: 'a', teamId: 't' }, activities: [], tasks: [], findings: [], members: [], roster: [] } })
    runner.result.retry(); runner.render(); await runner.settle()
    expect(runner.result.failed).toBe(false)
  } finally { warn.mockRestore() }
})
