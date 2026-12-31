import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { utilityProcess } from 'electron'
import { expect, it, vi } from 'vitest'
import { materializeFact } from '../../../../src/main/services/usage/facts'
import { createUsageDatabase } from '../../../../src/main/services/usage/ledger/database'
import { normalizeUsage } from '../../../../src/main/services/usage/metrics'
import { createBackgroundReads } from '../../../../src/main/services/usage/query/background'
import { forkWorker, prepareWorker } from './worker-harness'

vi.mock('electron', () => ({ utilityProcess: { fork: vi.fn() } }))
vi.mock('../../../../src/main/services/usage/query/read-worker.ts?modulePath', () => ({ default: 'reader' }))

it('keeps page totals across reader idle exit, but drops them on explicit stop', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'halo-activity-reader-'))
  const database = join(dir, 'usage.db')
  const db = createUsageDatabase(database)
  const reader = createBackgroundReads(async () => ({ database, status: db.status(), ledgerId: db.getMeta('ledger_id')!, commit: Number(db.getMeta('commit_seq')) }))
  const at = Date.now()
  const identity = { activityId: 'work', segmentId: 'part' }
  const model = (n: number) => materializeFact({ ...identity, kind: 'model_attempt', eventId: `call-${n}`, requestId: `call-${n}`, attempt: 1,
    payload: { authority: 'sdk', model: { key: 'example' }, startedAt: at + n, endedAt: at + n + 1, firstTokenAt: null,
      usage: normalizeUsage({ input: 100, cacheRead: 0, cacheCreation: 0, output: 0 }), outcome: 'succeeded' } }, at + n + 1)
  try {
    const entry = prepareWorker(dir, 'reader')
    vi.mocked(utilityProcess.fork).mockImplementation(() => forkWorker(dir, 'reader', {}, entry))
    db.append([materializeFact({ ...identity, eventId: 'start', kind: 'activity_started', payload: { acceptedAt: at } }, at),
      materializeFact({ ...identity, eventId: 'segment', kind: 'segment_started', payload: { executionId: 'exec', engine: 'halo', provenance: 'new' } }, at),
      materializeFact({ ...identity, eventId: 'link', kind: 'activity_linked', payload: { conversationId: 'chat', messageId: 'reply' } }, at)])
    const count = process.env.HALO_BENCH_USAGE === '1' ? 5000 : 21
    for (let i = 0; i < count; i += 100) db.append(Array.from({ length: Math.min(100, count - i) }, (_, j) => model(i + j)))
    const messages = () => reader.read('messages', { conversationId: 'chat', messageIds: ['reply'] })
    const cold = performance.now()
    const first = await messages()
    const warm = performance.now()
    const second = await messages()
    const end = performance.now()
    expect(first.reply?.components.input.value).toBe(count * 100)
    expect(second).toEqual(first)
    if (process.env.HALO_BENCH_USAGE === '1') console.log('[Usage reader benchmark]', { count, coldMs: warm - cold, warmMs: end - warm })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const page = await reader.read('detail', { activityId: 'work' })
    const cursor = page!.nextCursor!
    await vi.advanceTimersByTimeAsync(5001)
    vi.useRealTimers()
    db.append([model(count)])
    const next = await reader.read('detail', { activityId: 'work', cursor })
    expect(utilityProcess.fork).toHaveBeenCalledTimes(2)
    expect(next).toMatchObject({ tokens: page!.tokens, split: page!.split, pageNumber: 2 })
    expect(next?.attempts[0].requestId).toBe('call-20')
    await reader.stop()
    expect(await reader.read('detail', { activityId: 'work', cursor })).toMatchObject({ pageNumber: 1, tokens: { total: (count + 1) * 100 } })
  } finally {
    vi.useRealTimers()
    await reader.stop()
    db.close(true)
    rmSync(dir, { recursive: true, force: true })
  }
})
