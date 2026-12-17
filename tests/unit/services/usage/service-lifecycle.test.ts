import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { utilityProcess } from 'electron'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { getUsageService, initUsage, shutdownUsage } from '../../../../src/main/services/usage'

let dir: string
vi.mock('../../../../src/main/foundation/config.service', () => ({ getHaloDir: () => dir }))
vi.mock('../../../../src/main/services/analytics', () => ({
  analytics: { whenSettled: async () => {} }, isUsageTelemetryEnabled: () => false, prepareUsageTelemetryBatch: vi.fn(), AnalyticsEvents: {},
}))
vi.mock('electron', () => ({ app: { getVersion: () => 'test' }, utilityProcess: { fork: vi.fn() } }))
vi.mock('../../../../src/main/services/usage/query/read-worker.ts?modulePath', () => ({ default: 'reader' }))

const query = { period: 'year', offset: 0, timezone: 'UTC' } as const
const changed = vi.fn()
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'halo-usage-service-'))
  changed.mockReset()
  initUsage(changed)
})
afterEach(async () => {
  vi.useRealTimers()
  await shutdownUsage()
  rmSync(dir, { recursive: true, force: true })
})

it('waits for the reader to exit on clear and refuses a file selection from before the clear', async () => {
  const reader = Object.assign(new EventEmitter(), { postMessage: vi.fn(), kill: vi.fn(() => true) })
  vi.mocked(utilityProcess.fork).mockImplementationOnce(() => {
    queueMicrotask(() => reader.emit('spawn'))
    return reader as unknown as Electron.UtilityProcess
  })
  const service = getUsageService()
  const plan = service.queries.planCsv(query)
  const result = expect(service.queries.tools({ ...query, view: 'tools' })).rejects.toThrow('USAGE_READ_CANCELLED')
  await vi.waitFor(() => expect(reader.postMessage).toHaveBeenCalledTimes(1))
  const clearing = service.clear()
  await result
  expect(() => service.queries).toThrow('USAGE_LEDGER_CLEARING')
  expect(reader.kill).toHaveBeenCalledTimes(1)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  reader.emit('exit', 0)
  await clearing
  const deliver = vi.fn()
  expect(() => service.queries.writeCsv(plan, new AbortController().signal, join(dir, 'old.csv'), deliver)).toThrow('USAGE_LEDGER_CLEARING')
  expect(deliver).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(2000)
  expect(changed.mock.calls).toEqual([[{ at: expect.any(Number), reset: true }]])
  expect(service.queries.status().recording).toBe('not_started')
})
