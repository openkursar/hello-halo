import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { materializeFact, type UsageContext } from '../../../../src/main/services/usage/facts'
import { prepareSdkObservation, setSdkFrameObserver } from '../../../../src/main/services/agent/sdk-frame-observer'
import { createUsageCollector } from '../../../../src/main/services/usage/collector'
import { createUsageDatabase } from '../../../../src/main/services/usage/ledger/database'
import { normalizeUsage } from '../../../../src/main/services/usage/metrics'
import { createUsageDetails } from '../../../../src/main/services/usage/query/detail'
import { createUsageQueries } from '../../../../src/main/services/usage/query/read'

const start = Date.parse('2026-01-01T00:00:00Z')
const context: UsageContext = { workKind: 'team', app: { key: 'worker', name: 'Worker' }, channel: 'desktop', initiator: 'owner', trigger: 'team_dispatch' }
const root = { activityId: 'root', segmentId: 'root', context }
const child = { activityId: 'child', segmentId: 'child', context: { ...context, parentActivityId: 'root' } }
const begin = (identity: typeof root) => [
  materializeFact({ ...identity, kind: 'activity_started', eventId: `start:${identity.activityId}`, payload: { acceptedAt: start } }, start),
  materializeFact({ ...identity, kind: 'segment_started', eventId: `segment:${identity.segmentId}`,
    payload: { executionId: identity.activityId, engine: 'halo', provenance: 'new' } }, start),
]
function model(n: number, input?: number, identity = root, attempt = 1) {
  const at = start + n * 10
  return materializeFact({ ...identity, requestId: `request-${n}`, attempt, eventId: `model:${n}:${attempt}`, kind: 'model_attempt',
    payload: { authority: 'sdk', model: { key: 'test' }, startedAt: at, endedAt: at + 5, firstTokenAt: null, outcome: 'succeeded',
      usage: input === undefined ? normalizeUsage() : normalizeUsage({ input, output: 0, cacheRead: 0, cacheCreation: 0 }) } }, at + 5)
}
function tool(n: number, server: string, attempt?: number) {
  const at = start + n * 10 + 6
  const id = `${n}:${server}`
  return materializeFact({ ...root, requestId: `request-${n}`, attempt, eventId: `tool:${id}`, toolCallId: id, kind: 'tool_call',
    payload: { tool: { key: 'read' }, toolKind: 'mcp', ownership: 'user_configured', mcpServer: { key: server },
      requestedAt: at, startedAt: at, endedAt: at + 1, outcome: 'succeeded', excludedFromTotal: false } }, at + 1)
}

describe('activity detail snapshots', () => {
  let now: number
  let db: ReturnType<typeof createUsageDatabase>
  const read = () => createUsageDetails(db, createUsageQueries(db), () => now)
  const detail = (cursor?: string) => read().detail({ activityId: 'root', cursor })!
  beforeEach(() => {
    now = start + 500
    db = createUsageDatabase(':memory:', () => now)
    db.append(begin(root))
  })
  afterEach(() => db.close(true))

  it('keeps a running activity and its collaborators at the same instant without turning absent usage into zero', () => {
    db.append([...begin(child), model(0, 0, child), ...Array.from({ length: 21 }, (_, i) => model(i + 1))])
    const page = detail()
    expect(page.tokens.coverage).toBe('none')
    expect(page.includingDelegates).toEqual({ total: 0, estimated: 0, coverage: 'partial' })
    now += 500
    db.append([model(22, 100), tool(22, 'next', 1), model(23, 50, child),
      materializeFact({ ...root, eventId: 'file', kind: 'file_change', payload: { fileKey: 'file', method: 'write', added: 1, removed: 0 } }, now),
      materializeFact({ ...root, eventId: 'end', kind: 'activity_ended', payload: { executionId: 'root', endedBy: 'completed', outcome: 'succeeded' } }, now)])
    const last = detail(page.nextCursor!)
    expect(last).toMatchObject({ row: page.row, tokens: page.tokens, counts: page.counts, split: page.split, files: null,
      includingDelegates: page.includingDelegates, attempts: [{ requestId: 'request-21' }], tools: [], nextCursor: null })
    expect(detail(last.previousCursor!)).toEqual(page)
    expect(detail()).toMatchObject({ row: { status: 'succeeded', toolCalls: 1 }, tokens: { total: 100, coverage: 'partial' },
      includingDelegates: { total: 150 }, counts: { requests: 22 }, files: { added: 1 } })
  })

  it('counts committed files without exposing paths or treating an unavailable delta as zero', async () => {
    const changes: string[] = []
    let activityId = ''
    const collector = createUsageCollector(fact => {
      if (fact.kind === 'file_change') {
        activityId = fact.activityId!
        changes.push(JSON.stringify(fact))
      }
      db.append([fact])
    }, () => now)
    setSdkFrameObserver(collector.observer)
    try {
      const { observation } = prepareSdkObservation({}, 'halo', 'session')
      collector.observer.attached?.(observation!.key, { context })
      const init = { type: 'system', subtype: 'init' }
      const file = { type: 'system', v: 1, operation_index: 0, attempt: 1, tool_use_id: 'call', method: 'write' }
      async function* frames() {
        yield init
        yield { ...file, request_id: 'first', subtype: 'file_change_identity', path: '/private/large' }
        yield { ...file, request_id: 'second', subtype: 'file_change_identity', method: 'edit', path: '/private/large' }
        yield { ...file, request_id: 'third', subtype: 'file_change', path: '/private/small', added: 1, removed: 0 }
      }
      const visible = []
      for await (const frame of observation!.stream(frames())) visible.push(frame)
      expect(visible).toEqual([init])
      expect(changes).toHaveLength(3)
      expect(changes.join('')).not.toContain('/private/')
      expect(read().detail({ activityId })?.files).toEqual({ files: 2, added: null, removed: null, coverage: 'partial' })
    } finally { setSdkFrameObserver() }
  })

  it('does not present a partially retained segment as a complete activity', () => {
    db.append([model(1, 10)])
    db.open().prepare('INSERT INTO archive_segment VALUES (?)').run(root.segmentId)
    expect(detail()).toMatchObject({ archived: true, split: null, tokens: { coverage: 'partial', total: 10 }, truncated: true })
  })

  it('samples running time at the query instant even if admission preceded engine entry', () => {
    const queued = start - 240_000
    db.open().prepare('UPDATE p_activity SET accepted_at = ? WHERE activity_id = ?').run(queued, root.activityId)
    now = start + 60_000
    db.append(Array.from({ length: 21 }, (_, i) => model(i, 1)))
    const first = detail()
    expect(first.split).toMatchObject({ sampledAt: now, elapsedMs: 300_000 })
    expect(first.row.startedAt).toBe(start)
    now += 500
    expect(detail(first.nextCursor!).split).toEqual(first.split)
    db.open().prepare("UPDATE p_activity SET status = 'unknown' WHERE activity_id = ?").run(root.activityId)
    expect(detail().split).toBeNull()
  })

  it('links both calls to request 11 on page one, while paging all actions independently', () => {
    for (let i = 1; i <= 21; i++) db.append([model(i, 1), ...(i <= 11 ? [tool(i, 'first', 1), tool(i, 'second', 1)] : [])])
    const first = detail()
    expect(first.tools).toHaveLength(20)
    expect(first.attempts[10]).toMatchObject({ requestId: 'request-11', tools: [
      { name: 'read', serverName: 'first' }, { name: 'read', serverName: 'second' },
    ] })
    const last = detail(first.nextCursor!)
    expect(last.tools.map(item => item.requestId)).toEqual(['request-11', 'request-11'])
    expect(last.attempts).toMatchObject([{ requestId: 'request-21', tools: [] }])
    expect(last.nextCursor).toBeNull()
  })

  it('bounds tool previews by attempt, without guessing a missing attempt or hiding an overflow call', () => {
    db.append([model(1, 0), model(1, 1, root, 2), tool(1, 'unassigned'), tool(1, 'first', 1),
      ...Array.from({ length: 21 }, (_, i) => tool(1, `retry-${i}`, 2))])
    const page = detail()
    expect(page.attempts[0].tools).toEqual([{ name: 'read', serverName: 'first' }])
    expect(page.attempts[1].tools?.map(item => item.serverName)).toEqual(Array.from({ length: 20 }, (_, i) => `retry-${i}`))
    expect(page.attempts[1].moreTools).toBe(true)
    const rest = detail(page.nextCursor!)
    expect(rest.attempts).toHaveLength(0)
    expect(rest.tools.map(item => item.serverName)).toEqual(['retry-18', 'retry-19', 'retry-20'])
    expect(rest.nextCursor).toBeNull()
    expect(read().detail({ activityId: 'root', requestId: 'request-1' })?.attempts).toEqual(page.attempts)
  })

  it('does not resurrect a deleted name or link, mix scopes, or trust an expired snapshot', () => {
    db.append([materializeFact({ ...root, eventId: 'link', kind: 'activity_linked', payload: { conversationId: 'chat', messageId: 'reply' } }, start),
      ...Array.from({ length: 21 }, (_, i) => model(i, 1))])
    const cursor = detail().nextCursor!
    expect(() => read().detail({ activityId: 'root', requestId: 'request-2', cursor })).toThrow('Invalid usage snapshot')
    expect(() => detail(cursor.replace(':20:', ':21:'))).toThrow('Invalid usage cursor')
    db.markDeleted('app', ['worker'], false)
    expect(detail(cursor)).toMatchObject({ row: { label: { appName: null, appDeleted: true } }, link: null })
    db.append([model(22, 99)])
    db.setMeta('archive_revision', 1)
    expect(detail(cursor)).toMatchObject({ tokens: { total: 120 }, pageNumber: 1, previousCursor: null })
    const beginning = detail()
    for (let i = 0; i < 8; i++) detail()
    db.append([model(23, 100)])
    expect(detail(beginning.nextCursor!)).toMatchObject({ pageNumber: 1, tokens: { total: 220 } })
    db.setMeta('ledger_id', 'replacement')
    expect(() => detail(cursor)).toThrow('Invalid usage snapshot')
  })

  it.skipIf(process.env.HALO_BENCH_USAGE !== '1')('measures initial pages, next pages and explicit reply lookups', () => {
    db.append([materializeFact({ ...root, eventId: 'link', kind: 'activity_linked', payload: { conversationId: 'chat', messageId: 'reply' } }, start)])
    now += 60_000
    let inserted = 0
    const measure = <T>(samples: number[], action: () => T) => {
      const at = performance.now()
      const result = action()
      samples.push(performance.now() - at)
      return result
    }
    const median = (samples: number[]) => +samples.sort((a, b) => a - b)[3].toFixed(2)
    for (const size of [100, 1101, 5000]) {
      while (inserted < size) db.append(Array.from({ length: Math.min(200, size - inserted) }, () => model(++inserted, 100)))
      const first: number[] = [], next: number[] = [], reply: number[] = []
      for (let i = 0; i < 7; i++) {
        const page = measure(first, () => detail())
        expect(page.tokens.input.value).toBe(size * 100)
        const second = measure(next, () => detail(page.nextCursor!))
        expect(second.attempts[0].requestId).toBe('request-21')
        const message = measure(reply, () => read().messages({ conversationId: 'chat', messageIds: ['reply'] }).reply)
        expect(message?.components.input.value).toBe(size * 100)
      }
      console.log('[Usage detail benchmark]', { size, firstMs: median(first), secondMs: median(next), replyMs: median(reply) })
    }
  })
})
