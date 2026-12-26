import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useAppRemindersStore, useConversationReminders, useReminderCount } from '../../../src/renderer/stores/app-reminders.store'

const env = vi.hoisted(() => ({
  release: [] as Array<() => void>,
  api: { appReminderCounts: vi.fn(), appListReminders: vi.fn(), onImSessionUpdated: vi.fn() },
}))
vi.mock('../../../src/renderer/api', () => ({ api: env.api }))
vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useEffect: (run: () => () => void) => env.release.push(run()),
}))

const { appReminderCounts, appListReminders, onImSessionUpdated } = env.api
function show(appId: string, id: string) {
  renderToStaticMarkup(createElement(function Row() {
    useReminderCount(appId, id)
    return null
  }))
  // Static rendering uses the server snapshot; inspect the live store after mounting.
  return String(useAppRemindersStore.getState().counts[appId]?.[id] ?? 0)
}

beforeEach(() => {
  vi.useFakeTimers()
  Object.values(env.api).forEach(mock => mock.mockReset())
})

afterEach(() => {
  env.release.splice(0).forEach(release => release())
  vi.useRealTimers()
  expect(useAppRemindersStore.getState().counts).toEqual({})
})

it('batches visible digital humans, ignores stale responses and drops unmounted counts', async () => {
  const ids = ['app-chat:a', 'app-chat:a:local:direct:two', 'app-chat:b']
  let finish!: (value: unknown) => void
  appReminderCounts.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    .mockResolvedValueOnce({ success: true, data: [{ [ids[0]]: 2 }, { [ids[2]]: 1 }] })
  show('a', ids[0])
  show('a', ids[1])
  show('b', ids[2])
  await Promise.resolve()
  expect(appReminderCounts).toHaveBeenCalledTimes(1)
  expect(appReminderCounts).toHaveBeenCalledWith(['a', 'b'])
  const update = onImSessionUpdated.mock.calls[0][0]
  update({ appId: 'a' })
  update({ appId: 'b' })
  await vi.advanceTimersByTimeAsync(410)
  finish({ success: true, data: [{ [ids[0]]: 1, [ids[1]]: 1 }, { [ids[2]]: 1 }] })
  await Promise.resolve()
  expect(appReminderCounts).toHaveBeenCalledTimes(2)
  expect(appListReminders).not.toHaveBeenCalled()
  expect(useAppRemindersStore.getState().counts).toEqual({ a: { [ids[0]]: 2 }, b: { [ids[2]]: 1 } })
})

it('shares counts across scrolling rows and refreshes once when the app changes', async () => {
  appReminderCounts.mockResolvedValueOnce({ success: true, data: [{ chat20: 3 }] })
    .mockResolvedValueOnce({ success: true, data: [{}] })
  show('a', 'fixed')
  await vi.advanceTimersByTimeAsync(0)
  for (let i = 1; i <= 20; i++) {
    expect(show('a', `chat${i}`)).toBe(i === 20 ? '3' : '0')
    await vi.advanceTimersByTimeAsync(16)
    env.release.pop()!()
  }
  expect(appReminderCounts).toHaveBeenCalledTimes(1)
  const update = onImSessionUpdated.mock.calls[0][0]
  update({ appId: 'a' })
  update({ appId: 'a' })
  await vi.advanceTimersByTimeAsync(410)
  expect(show('a', 'chat20')).toBe('0')
  expect(appReminderCounts).toHaveBeenCalledTimes(2)
})

it.each([true, false])('keeps the newer cancellation when detail returns first: %s', async detailFirst => {
  const id = 'app-chat:a'
  let detail!: (value: unknown) => void
  let count!: (value: unknown) => void
  appListReminders.mockReturnValueOnce(new Promise(resolve => { detail = resolve }))
  appReminderCounts.mockResolvedValueOnce({ success: true, data: [{ [id]: 1 }] })
    .mockReturnValueOnce(new Promise(resolve => { count = resolve }))
  renderToStaticMarkup(createElement(function Chat() {
    useReminderCount('a', id)
    useConversationReminders('a', id)
    return null
  }))
  await vi.advanceTimersByTimeAsync(0)
  env.release.pop()!()
  onImSessionUpdated.mock.calls[0][0]({ appId: 'a' })
  await vi.advanceTimersByTimeAsync(410)
  expect(appReminderCounts.mock.calls).toEqual([[['a']], [['a']]])
  const stale = () => detail({ success: true, data: [{ conversationId: id, nextAt: 100 }] })
  const latest = () => count({ success: true, data: [{}] })
  for (const complete of detailFirst ? [stale, latest] : [latest, stale]) {
    complete()
    await vi.advanceTimersByTimeAsync(0)
  }
  expect(useAppRemindersStore.getState().counts.a).toEqual({})
  expect(useAppRemindersStore.getState().byApp).toEqual({})
})
