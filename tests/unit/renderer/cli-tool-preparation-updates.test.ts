import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const fixture = vi.hoisted(() => ({
  changed: undefined as (() => void) | undefined,
  dispose: undefined as (() => void) | undefined,
  unsubscribe: vi.fn(), refresh: vi.fn(), getState: vi.fn(), device: 0,
}))
vi.mock('react', () => ({ useEffect: (effect: () => () => void) => { fixture.dispose = effect() } }))
vi.mock('../../../src/renderer/api', () => ({ api: { onCliToolsChanged: (cb: () => void) => { fixture.changed = cb; return fixture.unsubscribe } } }))
vi.mock('../../../src/renderer/stores/cli-tools.store', () => ({
  refreshCliToolPreparation: fixture.refresh,
  sameDeviceCheck: () => { const device = fixture.device; return () => device === fixture.device },
  useCliToolsStore: { getState: fixture.getState },
}))
import { useCliToolPreparationUpdates } from '../../../src/renderer/hooks/useCliToolPreparationUpdates'

beforeEach(() => { vi.useFakeTimers(); vi.resetAllMocks(); fixture.refresh.mockResolvedValue(undefined) })
afterEach(() => { fixture.dispose?.(); vi.useRealTimers() })

it('recovers a missed completion when switching pages, including a catalog carried from the store', async () => {
  fixture.getState.mockReturnValue({ catalogPreparation: { pending: { reports: 'installing' } } })
  useCliToolPreparationUpdates(false)
  expect(fixture.refresh).toHaveBeenCalledWith(true)
  await vi.runAllTimersAsync()
  expect(fixture.refresh).toHaveBeenCalledTimes(1)
})

it('retries a failed final refresh only while mounted and on the same computer', async () => {
  fixture.getState.mockReturnValue({})
  useCliToolPreparationUpdates(false)
  expect(fixture.refresh).not.toHaveBeenCalled()
  fixture.getState.mockReturnValue({ loadFailed: true })
  fixture.changed!()
  await vi.advanceTimersByTimeAsync(2000)
  expect(fixture.refresh).toHaveBeenCalledTimes(2)
  fixture.device++
  await vi.runAllTimersAsync()
  expect(fixture.refresh).toHaveBeenCalledTimes(2)
  fixture.changed!()
  await Promise.resolve()
  fixture.dispose!()
  await vi.runAllTimersAsync()
  expect(fixture.refresh).toHaveBeenCalledTimes(3)
  expect(fixture.unsubscribe).toHaveBeenCalled()
})

it('stops retries after three attempts instead of polling indefinitely', async () => {
  fixture.getState.mockReturnValue({ catalogError: 'OFFLINE' })
  useCliToolPreparationUpdates(true)
  fixture.changed!()
  await vi.runAllTimersAsync()
  expect(fixture.refresh).toHaveBeenCalledTimes(4)
})
