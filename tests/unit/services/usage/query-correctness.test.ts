import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { materializeFact, type UsageContext, type UsageFact } from '../../../../src/main/services/usage/facts'
import { createUsageDatabase } from '../../../../src/main/services/usage/ledger/database'
import { localDaySlices, normalizeUsage } from '../../../../src/main/services/usage/metrics'
import { planUsageCsv, usageCsvLines } from '../../../../src/main/services/usage/query/csv'
import { createUsageDetails } from '../../../../src/main/services/usage/query/detail'
import { createUsageQueries } from '../../../../src/main/services/usage/query/read'
import { workActivities, workPage } from '../../../../src/main/services/usage/query/work'
import { createEviction } from '../../../../src/main/services/usage/ledger/eviction'

vi.mock('../../../../src/main/foundation/config.service', () => ({ getHaloDir: () => '/unused' }))

const hour = 3_600_000
const at = Date.parse('2026-03-09T03:30:00Z')
const query = { period: 'week', offset: 0, timezone: 'UTC' } as const
const context: UsageContext = { workKind: 'space_chat', trigger: 'user_message', initiator: 'owner', channel: 'desktop',
  workspace: { key: 'project', name: 'Project' }, app: { key: 'assistant', name: 'Assistant' } }
const identity = (activityId: string, segmentId = activityId, ctx = context) => ({ activityId, segmentId, context: ctx })
const usage = normalizeUsage({ input: 5, output: 2, cacheRead: 0, cacheCreation: 0 })
const appendStart = (activity: string, time: number, ctx = context) => materializeFact({ ...identity(activity, activity, ctx),
  kind: 'activity_started', eventId: `as:${activity}`, occurredAt: time, payload: { acceptedAt: time } }, time)
const segmentStart = (activity: string, segment: string, time: number, zone = 'UTC', offset = 0) => ({
  ...materializeFact({ ...identity(activity, segment), kind: 'segment_started', eventId: `ss:${segment}`, occurredAt: time,
    payload: { executionId: segment, engine: 'halo', provenance: segment === activity ? 'new' : 'resumed' } }, time, zone), tzOffsetMin: offset,
})
const segmentEnd = (activity: string, segment: string, time: number) => materializeFact({ ...identity(activity, segment),
  kind: 'segment_ended', eventId: `se:${segment}`, occurredAt: time, payload: { endedBy: 'completed' } }, time)
const interval = (activity: string, id: string, startedAt: number, endedAt: number, blocking: boolean) => materializeFact({ ...identity(activity),
  kind: 'interval', eventId: id, occurredAt: endedAt, payload: { intervalKind: blocking ? 'ask_user' : 'retry_backoff', startedAt, endedAt, blocking } }, endedAt)
const model = (activity: string, request: string, name: string, time: number) => ({
  ...materializeFact({ ...identity(activity), kind: 'model_attempt', requestId: request, attempt: 1, eventId: `ma:${request}#1`, occurredAt: time,
    payload: { authority: 'sdk', model: { key: name }, startedAt: time - 10, firstTokenAt: null, endedAt: time, outcome: 'succeeded', usage } }, time), tzOffsetMin: 0,
})
const file = (activity: string, id: string, time: number) => ({
  ...materializeFact({ ...identity(activity), kind: 'file_change', eventId: id, occurredAt: time,
    payload: { fileKey: 'file-key', added: 3, removed: 1, method: 'edit' } }, time), tzOffsetMin: 0,
})
const tool = (activity: string, id: string, toolKind: 'builtin' | 'mcp', time: number, excludedFromTotal = false) => ({
  ...materializeFact({ ...identity(activity), kind: 'tool_call', eventId: id, occurredAt: time,
    payload: { tool: { key: 'same-key', name: id }, toolKind, ...(toolKind === 'mcp' ? { mcpServer: { key: id } } : {}),
      ownership: 'unknown', outcome: 'succeeded', requestedAt: time, startedAt: time, endedAt: time + 10, excludedFromTotal } }, time), tzOffsetMin: 0,
})

describe('usage query correctness', () => {
  let dir: string
  let path: string
  let ledger: ReturnType<typeof createUsageDatabase>
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'halo-usage-query-'))
    path = join(dir, 'usage.db')
    ledger = createUsageDatabase(path)
  })
  afterEach(() => { ledger.close(true); rmSync(dir, { recursive: true, force: true }) })

  it.each([
    ['spring forward', '2026-03-08T04:30:00Z', '2026-03-09T05:30:00Z', ['2026-03-07', '2026-03-08', '2026-03-09'], [.5, 23, 1.5]],
    ['fall back', '2026-11-01T03:30:00Z', '2026-11-02T06:30:00Z', ['2026-10-31', '2026-11-01', '2026-11-02'], [.5, 25, 1.5]],
  ] as const)('assigns real elapsed time to the local %s day', (_name, start, end, days, hours) => {
    const slices = [...localDaySlices({ startedAt: Date.parse(start), endedAt: Date.parse(end) }, -300, 'America/New_York')]
    expect(slices.map(slice => slice.day)).toEqual(days)
    expect(slices.map(slice => slice.durationMs)).toEqual(hours.map(value => value * hour))
  })

  it('unions overlapping segments, subtracts only blocking waits across midnight, and replays with the capture zone', async () => {
    const from = Date.parse('2026-03-08T04:30:00Z')
    const to = Date.parse('2026-03-09T05:30:00Z')
    const facts: UsageFact[] = [appendStart('first', from), segmentStart('first', 'first', from, 'America/New_York', -300),
      segmentStart('first', 'second', from + hour, 'America/New_York', -300),
      interval('first', 'early', from - hour, from + hour, true),
      interval('first', 'backoff', from + hour, from + 4 * hour, false),
      segmentEnd('first', 'first', to), segmentEnd('first', 'second', to - hour),
      interval('first', 'late', from + .75 * hour, from + 2 * hour, true),
      { ...materializeFact({ ...identity('first'), kind: 'decision_opened', eventId: 'do:decision', occurredAt: to - hour,
        payload: { decisionId: 'decision', questionCount: 1 } }, to), tzOffsetMin: 0 },
      { ...materializeFact({ ...identity('first'), kind: 'decision_closed', eventId: 'dc:decision', occurredAt: to + hour,
        payload: { decisionId: 'decision', closeReason: 'answered' } }, to), tzOffsetMin: 0 }]
    ledger.append(facts)
    const snapshot = () => ({
      days: ledger.open().prepare('SELECT day, work_ms FROM p_activity_day WHERE work_ms > 0 ORDER BY day').all(),
      total: ledger.open().prepare('SELECT work_ms FROM p_activity').pluck().get(),
    })
    const expected = { days: [{ day: '2026-03-08', work_ms: 21.5 * hour }, { day: '2026-03-09', work_ms: .5 * hour }], total: 22 * hour }
    expect(snapshot()).toEqual(expected)
    expect(ledger.open().prepare("SELECT time_zone FROM fact WHERE event_id = 'ss:first'").pluck().get()).toBe('America/New_York')
    ledger.setMeta('projection_version', 0)
    ledger.close(true)
    ledger = createUsageDatabase(path)
    ledger.open()
    await vi.waitFor(() => expect(ledger.status().rebuilding).toBeNull())
    expect(snapshot()).toEqual(expected)
    expect(ledger.open().prepare('SELECT COUNT(*) FROM fact').pluck().get()).toBe(facts.length)
  })

  it('counts one failure on the first execution day only until the same activity resumes or succeeds', async () => {
    const first = at - 5 * hour
    const reads = createUsageQueries(ledger, () => at + hour)
    const end = (executionId: string, time: number, outcome: 'failed' | 'succeeded') => materializeFact({ ...identity('a', executionId),
      kind: 'activity_ended', eventId: `ae:${time}`, occurredAt: time, payload: { executionId, outcome, endedBy: outcome === 'failed' ? 'error' : 'completed' } }, time)
    const resume = (executionId: string, time: number) => materializeFact({ ...identity('a', executionId), kind: 'activity_resumed',
      eventId: `ar:${executionId}`, occurredAt: time, payload: { executionId, acceptedAt: time } }, time)
    function check(failed: number) {
      for (const models of [undefined, ['main']]) {
        const previous = { ...query, offset: -1, appIds: ['assistant'], models }
        expect(reads.summary(previous).activities).toEqual({ started: 1, failed })
        expect(reads.breakdown({ ...previous, by: 'app' }).rows).toMatchObject([{ activities: 1, failed }])
        expect(reads.activities({ ...previous, status: 'failed' }).rows).toHaveLength(failed)
        expect(reads.summary({ ...query, models }).activities).toEqual({ started: 0, failed: 0 })
        expect(reads.activities({ ...query, models, status: 'failed' }).rows).toHaveLength(0)
      }
    }
    ledger.append([appendStart('a', first), { ...segmentStart('a', 'a', first), context: { ...context, app: undefined } },
      model('a', 'r', 'main', first + 1), segmentEnd('a', 'a', first + 2), end('a', first + 3, 'failed')])
    check(1)
    ledger.append([resume('b', at)])
    check(0)
    ledger.append([segmentStart('a', 'b', at), end('a', at + 1, 'succeeded'), segmentEnd('a', 'b', at + 2), end('b', at + 3, 'failed')])
    check(1)
    ledger.setMeta('projection_version', 7)
    ledger.close(true)
    ledger.open()
    await vi.waitFor(() => expect(ledger.status().rebuilding).toBeNull())
    check(1)
    ledger.append([resume('c', at + 4), segmentStart('a', 'c', at + 4), segmentEnd('a', 'c', at + 5), end('c', at + 6, 'succeeded')])
    check(0)
    expect(reads.activities(query).rows[0].status).toBe('succeeded')
  })

  it('keeps a resumed run intact but attributes each execution to its own workspace across replay and cleanup', async () => {
    const activityId = 'run:one'
    const first: UsageContext = { ...context, workKind: 'automation', trigger: 'manual', runId: 'one' }
    const next: UsageContext = { ...first, trigger: 'continue_followup', workspace: { key: 'new', name: 'New' } }
    const execution = (ctx: UsageContext, id: string, start: number, amount: number) => {
      const request = model(activityId, id, 'same-model', start + 50)
      request.payload.usage = normalizeUsage({ input: amount - 10, output: 0, cacheRead: 10, cacheCreation: 0 })
      const facts: UsageFact[] = [id === 'first' ? appendStart(activityId, start, ctx) : materializeFact({
        activityId, kind: 'activity_resumed', eventId: `ar:${id}`, payload: { executionId: id, acceptedAt: start },
      }, start), segmentStart(activityId, id, start), { ...request, segmentId: id },
      segmentEnd(activityId, id, start + amount), materializeFact({ activityId, kind: 'activity_ended', eventId: `ae:${id}`,
        payload: { executionId: id, outcome: 'succeeded', endedBy: 'completed' } }, start + amount)]
      ledger.append(facts.map(fact => ({ ...fact, context: ctx, tzOffsetMin: 0, timeZone: 'UTC' })))
    }
    execution(first, 'first', at, 100)
    execution(next, 'next', at + 1000, 200)
    ledger.append([{ ...interval(activityId, 'late', at + 10, at + 30, true), context: next, tzOffsetMin: 0 }])
    const reads = createUsageQueries(ledger, () => at + hour)
    const detail = createUsageDetails(ledger, reads)
    const check = () => {
      const whole = workPage(reads, query).rows[0]
      expect(whole).toMatchObject({ activities: 1, total: 300, workMs: 280 })
      expect(detail.detail({ activityId })?.tokens.total).toBe(300)
      for (const [workspaceIds, total, workMs, lastAt] of [
        [['project'], 100, 80, at + 100], [['new'], 200, 200, at + 1200], [['project', 'new'], 300, 280, at + 1200],
      ] as const) {
        const scope = { ...query, workspaceIds: [...workspaceIds] }
        const selected = { ...scope, models: ['same-model'], appIds: ['assistant'] }
        const label = { workspaceName: workspaceIds[0] === 'project' ? 'Project' : 'New' }
        for (const input of [scope, selected]) {
          expect(reads.summary(input)).toMatchObject({ tokens: { total }, workMs, activities: { started: Number(workspaceIds[0] === 'project') } })
          expect(reads.trend({ ...input, metric: 'workMs' }).buckets[0].value).toBe(workMs)
          expect(workPage(reads, input).rows).toMatchObject([{ workId: whole.workId, activityId, label, total, workMs, lastAt, activities: 1 }])
          expect(workPage(reads, { ...input, period: 'year' }).rows).toMatchObject([{ total, workMs }])
          expect(workActivities(reads, { ...input, activityId })).toMatchObject({ contributors: [{ total, workMs }], rows: [{ tokens: total, label, workMs, lastAt }] })
          for (const sort of ['recent', 'tokens'] as const) expect(reads.activities({ ...input, sort }).rows)
            .toMatchObject([{ activityId, tokens: total, label, workMs, lastAt, cacheRead: 10 * workspaceIds.length }])
          expect(detail.drills({ ...input, target: { by: 'app', key: 'assistant', day: '2026-03-09' } }).rows)
            .toMatchObject([{ activityId, tokens: total, activityLabel: label, durationMs: workMs }])
        }
        const csv = [...usageCsvLines(ledger.open(), planUsageCsv(selected, at))].slice(1).map(line => line.trim().split(','))
        expect(csv.map(row => row[0])).toEqual(['activity', ...workspaceIds.map(() => 'model_call')])
        expect(csv[0][5]).toBe(workspaceIds[0] === 'project' ? 'Project' : 'New')
        expect(Number(csv[0][14])).toBe(workMs / 1000)
        expect(csv.every(row => row.at(-1) === 'A1')).toBe(true)
      }
      expect(reads.breakdown({ ...query, models: ['same-model'], by: 'workspace' }).rows)
        .toMatchObject([{ key: 'new', tokens: 200, workMs: 200 }, { key: 'project', tokens: 100, workMs: 80 }])
    }
    check()
    ledger.setMeta('projection_version', 11)
    ledger.close(true)
    ledger.open()
    await vi.waitFor(() => expect(ledger.ready).toBe(true))
    check()
    createEviction(ledger.open())(at + hour)
    expect(reads.breakdown({ ...query, by: 'workspace' }).rows).toEqual([])
  })

  it('uses the recorded local day for point gaps and half-open spans crossing a week', () => {
    const midnight = Date.parse('2026-12-13T16:00:00Z')
    const gap = (reason: string, from: number, to: number) => materializeFact({ kind: 'recording_gap', eventId: reason, occurredAt: to,
      payload: { reason, from, to, knownLost: null } }, to, 'Asia/Shanghai')
    ledger.append([gap('point', midnight + hour / 2, midnight + hour / 2), gap('overlap', midnight - 1, midnight + 1),
      gap('before', midnight - hour, midnight), { ...gap('legacy', midnight, midnight), timeZone: undefined, tzOffsetMin: 480 }])
    const reads = createUsageQueries(ledger, () => midnight + 10 * hour)
    const reasons = (offset: number) => reads.summary({ ...query, offset }).gaps.map(g => g.reason).sort()
    expect(reasons(0)).toEqual(['legacy', 'overlap', 'point'])
    expect(reasons(-1)).toEqual(['before', 'overlap'])
  })

  it('searches past page one and returns selected options independently of a literal search', () => {
    for (let n = 0; n < 25; n++) {
      const app = { key: `id-${n}`, name: n === 24 ? 'Last %_ Person' : `Name ${n}` }
      ledger.append([{ ...model(`a${n}`, `r${n}`, 'main', at), context: { ...context, app } }])
    }
    const reads = createUsageQueries(ledger, () => at)
    const input = { ...query, by: 'app' as const, selected: ['id-24', 'not-here'] }
    const first = reads.breakdown(input)
    expect(first.rows).toHaveLength(20)
    expect(first.selected).toMatchObject([{ key: 'id-24' }])
    const search = reads.breakdown({ ...input, search: 'last %_', selected: ['id-1'] })
    expect(search.rows).toMatchObject([{ key: 'id-24' }])
    expect(search.selected).toMatchObject([{ key: 'id-1' }])
    expect(reads.breakdown({ ...input, offset: -1 }).selected).toEqual([])
    expect(() => reads.breakdown({ ...input, selected: Array(101).fill('id-1') })).toThrow('Too many usage filters')
  })

  it('shares deletion identity between a review and its follow-up without previewing the review instructions', () => {
    const conversationId = 'review-chat'
    for (const id of ['review', 'follow']) {
      const ctx: UsageContext = { ...context, conversationId, feature: id === 'review' ? 'code_review' : undefined }
      ledger.append([appendStart(id, at, ctx), { ...segmentStart(id, id, at), context: ctx },
        materializeFact({ ...identity(id, id, ctx), kind: 'activity_linked', eventId: `link:${id}`,
          payload: { conversationId, messageId: `reply-${id}` } }, at + 1)])
    }
    const reads = createUsageQueries(ledger, () => at)
    const page = reads.activities(query)
    const key = page.rows[0].label.chatKey
    expect(key).toBeTruthy()
    expect(page.rows.map(row => row.label.chatKey)).toEqual([key, key])
    expect(createUsageDetails(ledger, reads).detail({ activityId: 'review' })?.row.label.chatKey).toBe(key)
    expect(page.titleTargets.find(target => target.activityId === 'review')).toEqual({ activityId: 'review', spaceId: 'project', conversationId })
    expect(page.titleTargets.find(target => target.activityId === 'follow')).toMatchObject({ replyId: 'reply-follow', acceptedAt: at })
  })

  it('retains deleted native chat totals across restart without exposing the ledger key or preview lookup', () => {
    const conversationId = 'chat:' + 'a'.repeat(64)
    const ctx: UsageContext = { ...context, conversationId, workKind: 'human_chat', channel: 'remote_web' }
    ledger.append([appendStart('one', at, ctx), { ...segmentStart('one', 'one', at), context: ctx },
      { ...model('one', 'r', 'model', at + 10), context: ctx }, materializeFact({ ...identity('one', 'one', ctx), kind: 'activity_linked',
        eventId: 'link:one', payload: { conversationId, messageId: 'reply' } }, at + 11)])
    const before = createUsageQueries(ledger, () => at).activities(query)
    expect(before.titleTargets).toMatchObject([{ replyId: 'reply', requirePersonalSource: true }])
    expect(JSON.stringify(before.rows)).not.toContain(conversationId)
    ledger.markDeleted('chat', [conversationId], true)
    ledger.close(true)
    ledger = createUsageDatabase(path)
    const reads = createUsageQueries(ledger, () => at)
    const after = reads.activities(query)
    expect(after.rows).toMatchObject([{ tokens: 7, label: { chatKey: before.rows[0].label.chatKey, chatDeleted: true } }])
    expect(after.titleTargets).toEqual([])
    expect(createUsageDetails(ledger, reads).detail({ activityId: 'one' })?.row.label.chatDeleted).toBe(true)
  })

  it('looks up only the displayed page and never asks for deleted, hidden or opaque conversation titles', () => {
    const reads = createUsageQueries(ledger, () => at)
    const details = createUsageDetails(ledger, reads)
    for (let i = 0; i < 24; i++) {
      const id = `activity-${i}`
      const ctx: UsageContext = { ...context, conversationId: `conversation-${i}` }
      if (i === 22) ctx.feature = 'knowledge_ask'
      if (i === 23) Object.assign(ctx, { workKind: 'human_chat', conversationId: 'chat:opaque' })
      ledger.append([appendStart(id, at + i, ctx), { ...segmentStart(id, id, at + i), context: ctx }])
    }
    const first = reads.activities(query)
    expect(first.titleTargets).toHaveLength(18)
    expect(first.titleTargets.map(target => target.activityId)).toEqual(first.rows.slice(2).map(row => 'activityId' in row && row.activityId))
    expect(reads.activities({ ...query, cursor: first.nextCursor! }).titleTargets).toHaveLength(4)
    expect(details.detail({ activityId: 'activity-22' })?.titleTargets).toEqual([])
    ledger.markDeleted('workspace', ['project'], true)
    expect(reads.activities(query).titleTargets).toEqual([])
    expect(details.detail({ activityId: 'activity-1' })?.titleTargets).toEqual([])
  })

  it('keeps deleted dimensions anonymous for historical, queued and late observations', () => {
    const reads = createUsageQueries(ledger, () => at)
    const details = createUsageDetails(ledger, reads)
    ledger.markDeleted('app', ['assistant'], true)
    ledger.append([appendStart('a', at), segmentStart('a', 'a', at), model('a', 'one', 'main', at),
      materializeFact({ ...identity('a'), kind: 'activity_linked', eventId: 'link', occurredAt: at,
        payload: { conversationId: 'c', messageId: 'm' } }, at)])
    expect(ledger.markDeleted('workspace', ['project'], false)).toBe(true)
    ledger.append([model('a', 'two', 'main', at + 1)])
    expect(reads.summary(query).topApp).toMatchObject({ deleted: true, name: '', tokens: 14 })
    expect(reads.breakdown({ ...query, by: 'workspace' }).rows).toMatchObject([{ deleted: true, name: '', tokens: 14 }])
    expect(reads.activities(query).rows[0].label).toMatchObject({ appDeleted: true, workspaceDeleted: true })
    expect(details.detail({ activityId: 'a' })?.link).toBeNull()
    expect([...usageCsvLines(ledger.open(), planUsageCsv(query, at))].join('')).not.toMatch(/Assistant|Project/)
  })

  it('distinguishes unreported token counts from reported zero and inactive days', () => {
    const reads = createUsageQueries(ledger, () => at)
    const details = createUsageDetails(ledger, reads)
    for (const [id, total] of [['unknown', null], ['zero', 0]] as const) {
      const fact = model(id, id, id, at)
      fact.payload.usage = total === null ? normalizeUsage() : normalizeUsage({ input: 0, output: 0, cacheRead: 0, cacheCreation: 0 })
      ledger.append([appendStart(id, at), segmentStart(id, id, at), fact, materializeFact({ ...identity(id), kind: 'activity_linked',
        eventId: `link:${id}`, occurredAt: at, payload: { conversationId: 'c', messageId: id } }, at)])
      const scope = { ...query, models: [id] }
      expect(reads.summary(scope).topApp?.tokens).toBe(total)
      expect(reads.trend({ ...scope, metric: 'tokens' }).buckets.slice(0, 2).map(bucket => bucket.value)).toEqual([total, 0])
      expect(details.drills({ ...scope, target: { by: 'model', key: id } }).rows[0].tokens).toBe(total)
      expect(details.messages({ conversationId: 'c', messageIds: [id] })[id]?.byModel).toMatchObject([{ total }])
    }
  })

  it('replays legacy segments consistently with the captured fixed offset, without guessing DST', () => {
    const from = Date.parse('2026-03-08T04:30:00Z')
    const to = Date.parse('2026-03-09T05:30:00Z')
    ledger.append([appendStart('legacy', from), { ...segmentStart('legacy', 'legacy', from, 'UTC', -300), timeZone: undefined }, segmentEnd('legacy', 'legacy', to)])
    expect(ledger.open().prepare('SELECT day, work_ms FROM p_activity_day WHERE work_ms > 0 ORDER BY day').all()).toEqual([
      { day: '2026-03-07', work_ms: .5 * hour }, { day: '2026-03-08', work_ms: 24 * hour }, { day: '2026-03-09', work_ms: .5 * hour },
    ])
  })

  it('keeps file identities and unknown line counts separate through filtering, retries and replay', async () => {
    const overwrite = (id: string) => ({ ...file('changed', id, at),
      payload: { fileKey: 'file-key', method: 'write' as const, added: null, removed: null } })
    const known = file('changed', 'patch', at)
    const empty = file('zero', 'empty', at)
    const queryFor = (model: string) => ({ ...query, models: [model] })
    const reads = createUsageQueries(ledger, () => at + hour)
    const details = createUsageDetails(ledger, reads, () => at + hour)
    ledger.append([appendStart('changed', at), model('changed', 'one', 'model-one', at), overwrite('first'), overwrite('second'),
      { ...known, payload: { ...known.payload, fileKey: 'another' } }, appendStart('zero', at), model('zero', 'two', 'model-two', at),
      { ...empty, payload: { ...empty.payload, added: 0, removed: 0 } }])
    expect(ledger.append([overwrite('first')])).toEqual({ inserted: 0, conflicts: 0 })
    const verify = () => {
      const unknown = { files: 2, added: null, removed: null, coverage: 'partial' }
      expect(reads.summary(query).lines).toEqual(unknown)
      expect(reads.summary(queryFor('model-one')).lines).toEqual(unknown)
      expect(reads.summary(queryFor('model-two')).lines).toEqual({ files: 1, added: 0, removed: 0, coverage: 'partial' })
      expect(reads.summary(queryFor('no-match')).lines).toBeNull()
      expect(reads.breakdown({ ...query, by: 'workspace' }).rows[0].lines).toEqual({ added: null, removed: null })
      expect(details.detail({ activityId: 'changed' })?.files).toEqual(unknown)
      expect(ledger.open().prepare('SELECT SUM(unknown_lines), SUM(added), SUM(removed) FROM p_daily_activity').raw().get()).toEqual([2, 3, 1])
    }
    verify()
    ledger.setMeta('projection_version', 10)
    ledger.close(true)
    ledger.open()
    await vi.waitFor(() => expect(ledger.ready).toBe(true))
    verify()
  })

  it('labels only the estimated share of the selected model or day without multiplying work time', () => {
    const details = createUsageDetails(ledger, createUsageQueries(ledger, () => at + hour))
    const measured = model('mixed', 'billed', 'same', at + 10)
    const estimate = model('mixed', 'local', 'same', at + 20)
    estimate.payload.usage = normalizeUsage({ input: 5 }, { output: 2 })
    ledger.append([appendStart('mixed', at), segmentStart('mixed', 'mixed', at), measured, estimate,
      model('mixed', 'extra', 'other', at + 30), segmentEnd('mixed', 'mixed', at + 1000)])
    const scope = { ...query, models: ['same'], workspaceIds: ['project'] }
    expect(details.drills({ ...scope, target: { by: 'model', key: 'same' } }).rows).toMatchObject([
      { requestId: 'local', tokens: 7, estimated: 2 }, { requestId: 'billed', tokens: 7, estimated: 0 },
    ])
    const target = { by: 'app', key: 'assistant', day: '2026-03-09' } as const
    expect(details.drills({ ...scope, target }).rows).toMatchObject([{ tokens: 14, estimated: 2, durationMs: 1000 }])
    expect(details.drills({ ...query, target }).rows).toMatchObject([{ tokens: 21, estimated: 2, durationMs: 1000 }])
  })

  it('scopes work, files, tools and drilled rows separately from model tokens across a week boundary', () => {
    const started = at - 4 * hour
    const ended = at + hour
    const reads = createUsageQueries(ledger, () => ended + hour)
    const details = createUsageDetails(ledger, reads)
    const matched = model('selected', 'request', 'selected-model', ended)
    const dispatch: UsageFact<'model_dispatch'> = { ...matched, kind: 'model_dispatch', dispatch: 1, eventId: 'md:request#1#1',
      activityId: undefined, segmentId: undefined, context: undefined, payload: { ...matched.payload, authority: 'router' } }
    ledger.append([
      { ...appendStart('selected', started), tzOffsetMin: 0 }, segmentStart('selected', 'selected', started),
      { ...segmentEnd('selected', 'selected', ended), tzOffsetMin: 0 }, dispatch, matched,
      model('selected', 'second-model', 'other-model', ended), file('selected', 'file-selected', ended),
      { ...tool('selected', 'builtin', 'builtin', ended), requestId: 'request', attempt: 1 },
      { ...tool('selected', 'server-a', 'mcp', ended), requestId: 'request', attempt: 1 },
      { ...tool('selected', 'server-b', 'mcp', ended), requestId: 'request', attempt: 1 },
      { ...tool('selected', 'other-producer', 'mcp', ended), requestId: 'second-model', attempt: 1 },
      tool('selected', 'unknown-producer', 'mcp', ended),
      tool('selected', 'excluded', 'mcp', ended, true),
      { ...appendStart('excluded', ended), tzOffsetMin: 0 }, model('excluded', 'not-selected', 'other-model', ended),
      file('excluded', 'file-excluded', ended), tool('excluded', 'wrong-activity', 'mcp', ended),
    ])
    const scope = { ...query, workspaceIds: ['project'], models: ['selected-model'] }
    expect(reads.summary(scope)).toMatchObject({ workMs: 4.5 * hour, activities: { started: 0 }, tokens: { total: 7 }, lines: { added: 3, removed: 1, coverage: 'partial' } })
    expect(reads.trend({ ...scope, metric: 'workMs' }).buckets[0]).toMatchObject({ start: '2026-03-09', value: 4.5 * hour })
    expect(reads.breakdown({ ...scope, by: 'workspace' }).rows).toMatchObject([{ key: 'project', workMs: 4.5 * hour, tokens: 7 }])
    expect(reads.activities(scope).rows).toMatchObject([{ activityId: 'selected', tokens: 7, workMs: 4.5 * hour }])
    expect(reads.activities(query).rows).toContainEqual(expect.objectContaining({ activityId: 'selected', tokens: 14, workMs: 4.5 * hour }))
    expect(details.drills({ ...scope, target: { by: 'model', key: 'selected-model' } }).rows).toMatchObject([{ activityId: 'selected', tokens: 7 }])
    expect(details.drills({ ...scope, target: { by: 'model', key: 'other-model' } }).rows).toEqual([])
    for (const server of ['server-a', 'server-b']) {
      expect(details.drills({ ...scope, target: { by: 'mcp', key: 'same-key', server } }).rows.map(row => row.label)).toEqual([server])
    }
    expect(() => details.drills({ ...scope, target: { by: 'mcp', key: 'same-key' } })).toThrow('Invalid usage identifier')
    expect(details.tools({ ...scope, view: 'tools' }).rows.map((row) => row.name)).toEqual(['builtin', 'server-a', 'server-b'])
    expect(details.drills({ ...scope, target: { by: 'app', key: 'assistant', day: '2026-03-09' } }).rows).toMatchObject([
      { activityId: 'selected', durationMs: 4.5 * hour, tokens: 7 },
    ])
    expect(details.drills({ ...scope, target: { by: 'app', key: 'assistant', day: '2026-03-08' } }).rows).toEqual([])
    const csv = [...usageCsvLines(ledger.open(), planUsageCsv(scope, ended + hour))].join('')
    expect(csv.match(/^model_call,/gm)).toHaveLength(1)
    expect(csv.match(/^tool_call,/gm)).toHaveLength(3)
    expect(csv).toContain('M1 · same-key')
    expect(csv).toContain('M2 · same-key')
    expect(csv).not.toMatch(/server-a|server-b/)
    expect(csv).toContain(',16200,')
    expect(csv).not.toContain('other-model')
  })

  it('uses stable file-local aliases when a qualified tool no longer matches its service', () => {
    const server = `privatecustomer${'a'.repeat(43)}`
    const shortened = 'mcp__privatecustomer__lookup_T123456789'
    const calls = [`mcp__${server}__lookup`, shortened, shortened, `${shortened}_2`, 'mcp__obscured__lookup']
    ledger.append(calls.map((key, index) => {
      const item = tool('a', `call-${index}`, 'mcp', at)
      item.payload.tool = { key }
      item.payload.mcpServer = index === calls.length - 1 ? undefined : { key: server }
      return item
    }))
    const csv = [...usageCsvLines(ledger.open(), planUsageCsv(query, at))].join('')
    expect(csv).not.toMatch(/privatecustomer|obscured|mcp__|T123456789/)
    expect(csv).toContain('M1 · lookup')
    expect(csv.match(/M1 · T1/g)).toHaveLength(2)
    expect(csv).toContain('M1 · T2')
    expect(csv).toContain(',T3,')
  })

  it('keeps weighted median duration across buckets, excluding unknown durations and separating MCP servers', () => {
    const details = createUsageDetails(ledger, createUsageQueries(ledger, () => at))
    const facts = [1, 8, 8, 8, 64, null, null, null].map((ms, index) => {
      const fact = tool('a', `call-${index}`, 'builtin', at)
      fact.payload.startedAt = ms === null ? null : at - ms
      fact.payload.endedAt = at
      return fact
    })
    const unknown = tool('a', 'server', 'mcp', at)
    unknown.payload.startedAt = null
    ledger.append([...facts, unknown, tool('a', 'other', 'mcp', at)])
    expect(details.tools({ ...query, view: 'tools' }).rows).toMatchObject([
      { calls: 8, medianMs: 11 }, { serverName: 'other', calls: 1, medianMs: 11 }, { serverName: 'server', calls: 1, medianMs: null },
    ])
    expect(details.tools({ ...query, view: 'mcp', mcpServer: 'server' }).rows).toHaveLength(1)
  })

  it.each([false, true])('closes only the original activity for a context-only decision close (before open: %s)', closeFirst => {
    const openAt = at + 10
    const closeAt = at + 40
    const endedAt = at + 100
    const opened = materializeFact({ ...identity('original'), kind: 'decision_opened', eventId: 'do:global', occurredAt: openAt,
      payload: { decisionId: 'global', questionCount: 1 } }, openAt)
    const closed = materializeFact({ kind: 'decision_closed', context, eventId: 'dc:global', occurredAt: closeAt,
      payload: { decisionId: 'global', closeReason: 'answered' } }, closeAt)
    const mismatched = { ...closed, activityId: 'other', eventId: 'dc:mismatch', payload: { ...closed.payload, decisionId: 'mismatch' } }
    ledger.append([appendStart('original', at), appendStart('other', at), segmentStart('original', 'original', at),
      segmentStart('other', 'other', at), ...(closeFirst ? [closed, opened] : [opened, closed]),
      { ...opened, occurredAt: at + 80, eventId: 'do:mismatch', payload: { ...opened.payload, decisionId: 'mismatch' } }, mismatched,
      segmentEnd('original', 'original', endedAt), segmentEnd('other', 'other', endedAt)])
    const rows = ledger.open().prepare('SELECT activity_id, open_decisions, work_ms FROM p_activity ORDER BY activity_id').all()
    expect(rows).toEqual([{ activity_id: 'original', open_decisions: 1, work_ms: 70 }, { activity_id: 'other', open_decisions: 0, work_ms: 100 }])
    const details = createUsageDetails(ledger, createUsageQueries(ledger), () => endedAt)
    expect(details.detail({ activityId: 'original' })?.split?.wait.decisionMs).toBe(50)
    expect(details.detail({ activityId: 'other' })?.split?.wait.decisionMs).toBe(0)
  })

  it('keeps the latest direct conversation link even beyond the activity detail cap', () => {
    const link = (id: string) => materializeFact({ ...identity('activity'), kind: 'activity_linked', eventId: `link:${id}`, occurredAt: at,
      payload: { conversationId: 'conversation', messageId: id } }, at)
    ledger.append([appendStart('activity', at), link('old'), file('activity', 'change', at)])
    for (let index = 0; index < 1_000; index += 200) ledger.append(Array.from({ length: 200 }, (_, offset) =>
      interval('activity', `backoff:${index + offset}`, at, at + 1, false)))
    const late = file('activity', 'late-change', at)
    ledger.append([link('latest'), { ...late, payload: { ...late.payload, fileKey: 'second-file' } }])
    const details = createUsageDetails(ledger, createUsageQueries(ledger), () => at + 10)
    expect(details.detail({ activityId: 'activity' })).toMatchObject({ truncated: false, nextCursor: null, split: { modelMs: 1 },
      link: { conversationId: 'conversation', messageId: 'latest', exists: false, target: { kind: 'space', spaceId: 'project' } },
      files: { files: 2, added: 6, removed: 2, coverage: 'partial' },
    })
  })

  it('only proposes an original run link when its stored activity identity agrees', () => {
    const ctx: UsageContext = { ...context, workKind: 'automation', runId: 'run-id', conversationId: 'app-run:assistant:run-id' }
    ledger.append([appendStart('run:run-id', at, ctx), appendStart('mismatch', at, { ...ctx, conversationId: 'app-run:other:run-id' }),
      appendStart('hashed', at, { ...ctx, workKind: 'human_chat', conversationId: 'chat:synthetic-hash' })])
    const details = createUsageDetails(ledger, createUsageQueries(ledger), () => at)
    expect(details.detail({ activityId: 'run:run-id' })?.link).toEqual({ conversationId: ctx.conversationId, messageId: null, exists: false,
      target: { kind: 'run', appId: 'assistant', runId: 'run-id' },
    })
    expect(details.detail({ activityId: 'mismatch' })?.link).toBeNull()
    expect(details.detail({ activityId: 'hashed' })?.link).toBeNull()
  })

  it('merges scoped skipped and rejected triggers into recent activity without creating work', () => {
    const automation: UsageContext = { ...context, workKind: 'automation', trigger: 'schedule', team: { key: 'team' } }
    const trigger = (id: string, decision: 'skipped' | 'rejected' | 'accepted' | 'merged', ctx = automation, occurredAt = at) => ({
      ...materializeFact({ kind: 'trigger', eventId: `trigger:${id}:${decision}`, context: ctx, occurredAt,
        payload: { decision, trigger: 'schedule', reasonCode: 'private-reason' } }, occurredAt), tzOffsetMin: 0,
    })
    ledger.append([
      { ...appendStart('ran', at, automation), tzOffsetMin: 0 }, { ...segmentStart('ran', 'ran', at), context: automation },
      { ...model('ran', 'request', 'selected-model', at), context: automation },
      ...Array.from({ length: 22 }, (_, i) => trigger(`skip-${i}`, i % 2 ? 'rejected' : 'skipped')),
      trigger('not-work', 'accepted'), trigger('not-separate-work', 'merged'),
      trigger('unrelated', 'rejected', { ...automation, app: { key: 'other' } }),
      trigger('other-week', 'skipped', automation, at - 86_400_000),
    ])
    const reads = createUsageQueries(ledger, () => at + 100)
    const input = { ...query, source: 'automation' as const, appIds: ['assistant'], workspaceIds: ['project'], teamIds: ['team'] }
    const first = reads.activities(input)
    expect(first.nextCursor).toEqual(expect.any(String))
    expect(first.rows[0]).toMatchObject({ activityId: 'ran' })
    const second = reads.activities({ ...input, cursor: first.nextCursor! })
    const triggered = [...first.rows.slice(1), ...second.rows]
    expect(triggered).toHaveLength(22)
    expect(second.nextCursor).toBeNull()
    const keys = triggered.map(row => 'rowKey' in row ? row.rowKey : null)
    expect(keys).not.toContain(null)
    expect(new Set(keys).size).toBe(22)
    expect(triggered[0]).toMatchObject({ kind: 'trigger', observedAt: at, status: 'rejected', label: { trigger: 'schedule' } })
    expect(JSON.stringify(triggered)).not.toMatch(/private-reason|runId|eventId|activityId/)
    expect(reads.activities({ ...input, status: 'skipped' }).rows.every(row => 'rowKey' in row)).toBe(true)
    expect(reads.activities({ ...input, status: 'failed' }).rows).toEqual([])
    expect(reads.activities({ ...input, models: ['selected-model'], status: 'skipped' }).rows).toEqual([])
    expect(reads.summary(input).activities.started).toBe(1)
    expect([...usageCsvLines(ledger.open(), planUsageCsv(input, at + 100))].join('').match(/^activity,/gm)).toHaveLength(1)
  })

  it('filters an admitted setup failure as skipped without counting it as started', () => {
    const automation: UsageContext = { ...context, workKind: 'automation', trigger: 'manual' }
    ledger.append([
      { ...materializeFact({ activityId: 'run:setup', kind: 'activity_resumed', eventId: 'ar:setup', context: automation, occurredAt: at,
        payload: { acceptedAt: at, executionId: 'setup' } }, at), tzOffsetMin: 0 },
      { ...materializeFact({ activityId: 'run:setup', kind: 'activity_ended', eventId: 'ae:setup', context: automation, occurredAt: at,
        payload: { executionId: 'setup', outcome: 'never_ran', endedBy: 'error' } }, at), tzOffsetMin: 0 },
    ])
    const reads = createUsageQueries(ledger, () => at)
    expect(reads.activities({ ...query, status: 'skipped' }).rows).toEqual([
      expect.objectContaining({ activityId: 'run:setup', status: 'never_ran', workMs: 0, coverage: 'none' }),
    ])
    expect(reads.summary(query).activities).toMatchObject({ started: 0, failed: 0 })
  })

  it('does not let an over-budget reply hide an exact sibling or return an incomplete total', () => {
    const link = (id: string) => materializeFact({ ...identity(id), kind: 'activity_linked', eventId: `link:${id}`, occurredAt: at,
      payload: { conversationId: 'conversation', messageId: id } }, at)
    ledger.append([link('oversized'), link('small'), model('small', 'small', 'fixture', at)])
    for (let index = 0; index < 5_001; index += 200) ledger.append(Array.from({ length: Math.min(200, 5_001 - index) },
      (_, offset) => model('oversized', `large-${index + offset}`, 'fixture', at)))
    const reads = createUsageQueries(ledger)
    const details = createUsageDetails(ledger, reads)
    expect(details.messages({ conversationId: 'conversation', messageIds: ['oversized', 'small', 'missing'] })).toMatchObject({
      oversized: { attempts: 5001, total: 35007, components: { input: { value: 25005 }, output: { value: 10002 } } },
      small: { attempts: 1, total: 7, coverage: 'complete' }, missing: null,
    })
  })
})
