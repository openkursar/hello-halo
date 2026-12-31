import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { materializeFact, type UsageContext } from '../../../../src/main/services/usage/facts'
import { createUsageDatabase } from '../../../../src/main/services/usage/ledger/database'
import { normalizeUsage } from '../../../../src/main/services/usage/metrics'
import { createUsageQueries } from '../../../../src/main/services/usage/query/read'
import { createUsageDetails } from '../../../../src/main/services/usage/query/detail'
import { reviewUsage, workActivities, workPage } from '../../../../src/main/services/usage/query/work'

vi.mock('../../../../src/main/foundation/config.service', () => ({ getHaloDir: () => '/unused' }))

const now = Date.UTC(2026, 11, 24, 10)
const query = { period: 'week', offset: 0, timezone: 'UTC' } as const
const workspace = { key: 'space', name: 'Design' }
const chat: UsageContext = { workKind: 'space_chat', initiator: 'owner', trigger: 'user_message', channel: 'desktop', workspace, conversationId: 'chat' }
const team: UsageContext = { ...chat, workKind: 'team', team: { key: 'team', name: 'Studio' }, epochId: 'private-task', app: { key: 'lead', name: 'Lead' } }

describe('work attribution', () => {
  let ledger: ReturnType<typeof createUsageDatabase>
  beforeEach(() => { ledger = createUsageDatabase(':memory:') })
  afterEach(() => ledger.close(true))
  function turn(id: string, context: UsageContext, time: number, count: number, attempts = 1) {
    const fields = { activityId: id, context, segmentId: id }
    ledger.append([
      materializeFact({ ...fields, kind: 'activity_started', eventId: `as:${id}`, occurredAt: time, payload: { acceptedAt: time } }, time, 'UTC'),
      materializeFact({ ...fields, kind: 'segment_started', eventId: `ss:${id}`, occurredAt: time, payload: { executionId: id, engine: 'halo', provenance: 'new' } }, time, 'UTC'),
      ...Array.from({ length: attempts }, (_, i) => materializeFact({ ...fields, kind: 'model_attempt', requestId: `r:${id}`, attempt: i + 1,
        eventId: `ma:${id}#${i + 1}`, occurredAt: time + i + 1, payload: { authority: 'sdk', model: { key: 'model' }, startedAt: time,
          firstTokenAt: null, endedAt: time + i + 1, outcome: 'succeeded', usage: normalizeUsage({ input: count + i, output: 1, cacheCreation: 0, cacheRead: 4 }) } }, time, 'UTC')),
      materializeFact({ ...fields, kind: 'segment_ended', eventId: `se:${id}`, occurredAt: time + 100, payload: { endedBy: 'completed' } }, time, 'UTC'),
      materializeFact({ ...fields, kind: 'activity_ended', eventId: `ae:${id}`, occurredAt: time + 100, payload: { executionId: id, outcome: 'succeeded', endedBy: 'completed' } }, time, 'UTC'),
    ])
  }

  it('identifies a recent team task across members without using names, subtask ids or the short display reference', () => {
    turn('first', team, now, 1)
    turn('second', { ...team, teamTaskId: 'subtask', app: { key: 'other-lead', name: 'Lead' } }, now - 1000, 1)
    turn('another-task', { ...team, epochId: 'other' }, now - 2000, 1)
    turn('another-team', { ...team, team: { key: 'another', name: 'Studio' } }, now - 3000, 1)
    turn('unassigned', { ...team, epochId: undefined }, now - 4000, 1)
    const { rows } = createUsageQueries(ledger, () => now + 500).activities(query)
    const [first, second, otherTask, otherTeam, unassigned] = rows.map(row => row.label.teamTask)
    expect(first?.key).toBeTruthy()
    expect(second?.key).toBe(first?.key)
    expect(second?.memberId).not.toBe(first?.memberId)
    expect(new Set([first?.key, otherTask?.key, otherTeam?.key]).size).toBe(3)
    expect(unassigned).toBeUndefined()
    expect(JSON.stringify(rows)).not.toContain('private-task')
  })

  it('separates source filters, preserves model scope, and keeps work, contributor, and day totals consistent', () => {
    turn('a', team, now - 86400000, 80)
    turn('b', { ...team, app: { key: 'reviewer', name: 'Reviewer' } }, now - 3000, 10)
    turn('c', { ...team, team: { key: 'other' } }, now - 2000, 20)
    turn('d', chat, now - 1000, 1)
    turn('e', { ...chat, workKind: 'human_chat', app: team.app }, now, 2)
    const reads = createUsageQueries(ledger, () => now + 500)
    expect(reads.summary({ ...query, source: 'space_chat' }).tokens.total).toBe(6)
    expect(reads.summary({ ...query, source: 'human_chat' }).tokens.total).toBe(7)
    expect(reads.summary({ ...query, source: 'chat' }).tokens.total).toBe(13)
    expect(reads.activities({ ...query, sort: 'tokens' }).rows.map(row => 'activityId' in row && row.activityId)).toEqual(['a', 'c', 'b', 'e', 'd'])
    const scope = { ...query, models: ['model'], teamIds: ['team'] }
    expect(reads.activities({ ...scope, sort: 'tokens', status: 'succeeded' }).rows).toMatchObject([{ tokens: 85 }, { tokens: 15 }])
    const work = workPage(reads, scope)
    expect(work.rows).toMatchObject([{ total: 100, activities: 2, members: 2, workMs: 200 }])
    expect(JSON.stringify(work.rows)).not.toContain('private-task')
    expect(workPage(reads, query).rows).toHaveLength(4)
    const detail = workActivities(reads, { ...scope, activityId: work.rows[0].activityId })
    expect(detail.contributors).toMatchObject([{ name: 'Lead', total: 85 }, { name: 'Reviewer', total: 15 }])
    expect(workActivities(reads, { ...scope, activityId: 'a', memberId: detail.contributors[1].memberId }).rows).toMatchObject([{ activityId: 'b', tokens: 15 }])
    expect(workPage(reads, { ...scope, bucket: '2026-12-24' }).rows).toMatchObject([{ total: 15, activities: 1 }])
    expect(workPage(reads, { ...scope, period: 'year', bucket: '2026-12-01', metric: 'workMs' }).rows[0].total).toBe(100)
    expect(() => workPage(reads, { ...scope, bucket: '2026-12-01' })).toThrow('Invalid usage bucket')
    expect(workActivities(reads, { ...scope, activityId: 'c' }).rows).toHaveLength(0)
  })

  it.each([
    ['team', team, 'p_activity_team'],
    ['human_chat', { ...chat, workKind: 'human_chat', app: team.app }, 'p_activity_human'],
  ] as const)('seeks the selected %s group for both contributors and activity rows', (_, context, index) => {
    turn('chosen', context, now, 15)
    turn('unrelated', { ...context, epochId: 'other', conversationId: 'other' }, now, 50)
    const db = ledger.open()
    const reads = createUsageQueries(ledger, () => now + 500)
    const prepare = vi.spyOn(db, 'prepare')
    const result = workActivities(reads, { ...query, activityId: 'chosen', models: ['model'] })
    expect(result).toMatchObject({ contributors: [{ total: 20 }], rows: [{ activityId: 'chosen' }] })
    const queries = prepare.mock.calls.map(([sql]) => sql).filter(sql => sql.includes('WITH measured AS'))
    prepare.mockRestore()
    expect(queries).toHaveLength(2)
    for (const sql of queries) {
      const plan = db.prepare<unknown[], { detail: string }>(`EXPLAIN QUERY PLAN ${sql}`).all(...Array(sql.split('?').length - 1).fill(null))
      const operations = plan.map(row => row.detail).join('\n')
      expect(operations).toContain(`SEARCH a USING INDEX ${index}`)
      expect(operations).toContain('USING INDEX p_activity_day_activity')
      expect(operations).not.toMatch(/\bSCAN a\b/)
    }
  })

  it('keeps the selected work and member while new activity ids sort before and after their first turns', () => {
    turn('f', team, now, 75)
    turn('g', { ...team, app: { key: 'reviewer', name: 'Reviewer' } }, now, 15)
    const reads = createUsageQueries(ledger, () => now + 5000)
    const original = workPage(reads, query).rows[0]
    const scope = { ...query, activityId: original.activityId }
    const first = workActivities(reads, scope)
    expect(first.total.total).toBe(100)
    const memberId = first.contributors[0].memberId
    turn('a', team, now + 1000, 115)
    expect(workPage(reads, query).rows[0]).toMatchObject({ workId: original.workId, activityId: original.activityId, total: 220 })
    const expanded = workActivities(reads, { ...scope, memberId })
    expect(expanded).toMatchObject({ total: { total: 220 }, workMs: 300,
      contributors: [{ memberId, total: 200 }, { total: 20 }], rows: [{ activityId: 'a' }, { activityId: 'f' }] })
    turn('z', team, now + 2000, 15)
    expect(workActivities(reads, scope).contributors[0].memberId).toBe(memberId)
  })

  it('keeps a selected member below the top twenty and uses all members for the denominator', () => {
    turn('initial', team, now, 5)
    const reads = createUsageQueries(ledger, () => now + 500)
    const scope = { ...query, activityId: 'initial' }
    const memberId = workActivities(reads, scope).contributors[0].memberId
    for (let i = 0; i < 25; i++) turn(`other-${i}`, { ...team, app: { key: `person-${i}` } }, now, 15)
    const filtered = workActivities(reads, { ...scope, memberId })
    expect(filtered.total.total).toBe(510)
    expect(filtered.contributors).toHaveLength(21)
    expect(filtered.contributors.at(-1)).toMatchObject({ memberId, total: 10 })
    expect(filtered.rows).toMatchObject([{ activityId: 'initial' }])
  })

  it('continues an unchanged ranking through writes in another week or workspace and notices a changed first page', () => {
    const lastWeek = now - 7 * 86400000
    const scope = { ...query, offset: -1, workspaceIds: ['space'] }
    for (let i = 0; i < 45; i++) turn(`past-${i}`, { ...chat, conversationId: `past-${i}` }, lastWeek + i, i + 1)
    const reads = createUsageQueries(ledger, () => now + 500)
    const details = createUsageDetails(ledger, reads)
    const lists = [
      (cursor?: string) => workPage(reads, { ...scope, cursor }),
      (cursor?: string) => reads.activities({ ...scope, cursor }),
      (cursor?: string) => details.drills({ ...scope, target: { by: 'model', key: 'model' }, cursor }),
    ]
    const first = lists.map(load => load())
    turn('today', chat, now, 200)
    const second = lists.map((load, index) => load(first[index].nextCursor!))
    turn('elsewhere', { ...chat, workspace: { key: 'other' } }, lastWeek + 90, 200)
    lists.forEach((load, index) => {
      const last = load(second[index].nextCursor!)
      expect(second[index].restarted).toBeUndefined()
      expect(last.restarted).toBeUndefined()
      expect(last.nextCursor).toBeNull()
      const rows = [...first[index].rows, ...second[index].rows, ...last.rows]
      expect(rows.map(row => 'activityId' in row && row.activityId)).toEqual(Array.from({ length: 45 }, (_, i) => `past-${44 - i}`))
    })
    ledger.markDeleted('workspace', ['space'], false)
    lists.forEach((load, index) => {
      const restarted = load(second[index].nextCursor!)
      expect(restarted.restarted).toBe(true)
      expect(restarted.rows).toEqual(load().rows)
    })
  })

  it('restarts ranked pages on changes to the ledger, filter, day range or selected member before a client notification', () => {
    for (let i = 0; i < 21; i++) {
      turn(`team-${i}`, team, now + i, 10)
      turn(`chat-${i}`, { ...chat, conversationId: `chat-${i}` }, now + i, 10)
    }
    let clock = now + 500
    const reads = createUsageQueries(ledger, () => clock)
    const detail = createUsageDetails(ledger, reads)
    const work = workPage(reads, query)
    const scope = { ...query, activityId: work.rows[0].activityId }
    const child = workActivities(reads, scope)
    const lists = [
      (cursor?: string) => workPage(reads, { ...query, cursor }),
      (cursor?: string) => workActivities(reads, { ...scope, cursor }),
      (cursor?: string) => reads.activities({ ...query, cursor }),
      (cursor?: string) => detail.drills({ ...query, target: { by: 'model', key: 'model' }, cursor }),
    ]
    const first = lists.map(load => load())
    expect(workPage(reads, { ...query, metric: 'workMs', cursor: work.nextCursor! }).restarted).toBe(true)
    expect(workActivities(reads, { ...scope, memberId: child.contributors[0].memberId, cursor: child.nextCursor! }).restarted).toBe(true)
    expect(() => workPage(reads, { ...query, cursor: '20' })).toThrow('Invalid usage cursor')
    turn('added', team, now + 300, 200)
    lists.forEach((load, i) => {
      const next = load(first[i].nextCursor!)
      expect(next.restarted).toBe(true)
      expect(next.rows).toEqual(load().rows)
      expect(load(next.nextCursor!).restarted).toBeUndefined()
    })
    const cursor = workPage(reads, query).nextCursor!
    clock += 7 * 86400000
    expect(workPage(reads, { ...query, cursor })).toMatchObject({ restarted: true, rows: [] })
    clock -= 7 * 86400000
    ledger.setMeta('ledger_id', 'new-ledger')
    expect(workPage(reads, { ...query, cursor }).restarted).toBe(true)
  })

  it('keeps a prior year out of the same conversation and counts work only once across two models', () => {
    turn('old', chat, Date.UTC(2025, 11, 1), 500)
    turn('new', chat, now, 10)
    ledger.append([materializeFact({ activityId: 'new', context: chat, segmentId: 'new', kind: 'model_attempt',
      requestId: 'second', attempt: 1, eventId: 'second', occurredAt: now + 20,
      payload: { authority: 'sdk', model: { key: 'second' }, startedAt: now, firstTokenAt: null, endedAt: now + 20,
        outcome: 'succeeded', usage: normalizeUsage({ input: 4, output: 1, cacheCreation: 0, cacheRead: 0 }) } }, now + 20, 'UTC')])
    const reads = createUsageQueries(ledger, () => now + 500)
    const scope = { ...query, period: 'year' as const }
    expect(workPage(reads, scope).rows).toMatchObject([{ total: 20, workMs: 100, activities: 1 }])
    expect(workPage(reads, { ...scope, models: ['second'] }).rows).toMatchObject([{ total: 5, workMs: 100 }])
    expect(workPage(reads, { ...scope, offset: -1 }).rows).toMatchObject([{ total: 505, workMs: 100 }])
    expect(reads.activities({ ...scope, sort: 'tokens' }).rows).toMatchObject([{ activityId: 'new', tokens: 20 }])
  })

  it('counts a turn once across multiple model-day rows with both sparse and dense prior history', () => {
    const day = 86400000
    turn('f', chat, now, 75)
    const extra = (id: string, at: number, key: string) => materializeFact({ activityId: 'f', context: chat, segmentId: 'f',
      kind: 'model_attempt', requestId: id, attempt: 1, eventId: id, occurredAt: at, payload: {
        authority: 'sdk', model: { key }, startedAt: at - 1, firstTokenAt: null, endedAt: at,
        outcome: 'succeeded', usage: normalizeUsage({ input: 9, output: 1, cacheCreation: 0, cacheRead: 0 }),
      } }, at, 'UTC')
    ledger.append([extra('older', now - 370 * day, 'other'), extra('same', now + 20, 'second'), extra('yesterday', now - day, 'second')])
    const reads = createUsageQueries(ledger, () => now + 500)
    const annual = { ...query, period: 'year' as const }
    const check = () => {
      for (const [models, amount] of [[undefined, 100], [['second'], 20], [['other'], 0]] as const) {
        const scope = { ...annual, models: models && [...models] }
        expect(workPage(reads, scope).rows).toMatchObject([{ activities: 1, workMs: 100, total: amount }])
        expect(workActivities(reads, { ...scope, activityId: 'f' })).toMatchObject({ total: { total: amount }, workMs: 100 })
      }
    }
    check()
    for (let i = 0; i < 260; i++) turn(`old-${i}`, chat, now - 370 * day, 5)
    check()
  })

  it('finds the most expensive retry beyond the first page without changing turn totals', () => {
    turn('multi', chat, now, 1, 22)
    const reads = createUsageQueries(ledger, () => now + 500)
    const details = createUsageDetails(ledger, reads)
    const whole = details.detail({ activityId: 'multi' })!
    expect(whole.largestRequest).toEqual({ requestId: 'r:multi', attempt: 22, tokens: 27 })
    const selected = details.detail({ activityId: 'multi', requestId: 'r:multi', attempt: 22 })!
    expect(selected.attempts).toMatchObject([{ total: 27, attempt: 22 }])
    expect(selected.tokens).toEqual(whole.tokens)
    expect(details.drills({ ...query, target: { by: 'model', key: 'model' } }).rows[0]).toMatchObject({ activityId: 'multi', requestId: 'r:multi', attempt: 22 })
    expect(reads.activities(query).rows[0]).toMatchObject({ cacheRead: 88 })
  })

  it.skipIf(process.env.HALO_BENCH_USAGE !== '1')('measures grouping and expanding 365,000 turns without reading model receipts', () => {
    const db = ledger.open()
    db.exec(`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 364999)
      INSERT INTO p_activity(activity_id,execution_seq,accepted_at,first_started_at,last_fact_at,work_kind,trigger,conversation_id,app_dim,team_dim,workspace_dim,status,tokens,complete,work_ms)
      SELECT 'a-'||i,i,0,0,i,'space_chat','user_message','chat-'||(i/20),0,0,1,'succeeded',120,1,200 FROM n;
      INSERT INTO p_activity_day(day,activity_id,workspace_dim,occurred_at,started,work_ms) SELECT date('2026-01-01','+'||(execution_seq/1000)||' days'),activity_id,workspace_dim,last_fact_at,1,200 FROM p_activity;
      INSERT INTO p_activity_tokens SELECT day,activity_id,workspace_dim,1,120,0,1,0,0,1,80,1,0 FROM p_activity_day;`)
    const reads = createUsageQueries(ledger, () => now)
    for (const period of ['week', 'year'] as const) {
      const input = { ...query, period }
      const start = performance.now()
      const work = workPage(reads, input)
      const listed = performance.now()
      expect(work.rows[0]).toMatchObject({ total: 2400, workMs: 4000 })
      expect(workActivities(reads, { ...input, activityId: work.rows[0].activityId }).rows).toHaveLength(20)
      const expanded = performance.now()
      expect(reads.activities({ ...input, sort: 'tokens', status: 'succeeded' }).rows).toHaveLength(20)
      console.log('[Usage work benchmark]', period, { list: listed - start, expand: expanded - listed, sort: performance.now() - expanded })
    }
  }, 30000)

  it('counts the review, its follow-up and delegates once, excluding the next user conversation', () => {
    turn('review', { ...chat, feature: 'code_review' }, now, 10, 2)
    turn('member', { ...team, parentActivityId: 'review' }, now + 1000, 11)
    turn('report', { ...chat, initiator: 'ai', trigger: 'conversation_send' }, now + 2000, 12)
    turn('later', chat, now + 3000, 300)
    const lookup = { conversationId: 'chat', spaceId: workspace.key }
    expect(reviewUsage(ledger.open(), lookup)).toMatchObject({ own: { total: 48 }, includingDelegates: { total: 64 }, startedAt: now, endedAt: now + 2100 })
    expect(reviewUsage(ledger.open(), { ...lookup, spaceId: 'other' })).toBeNull()
  })
})
