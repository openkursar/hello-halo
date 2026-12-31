import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createUsageCollector } from '../../../../src/main/services/usage/collector'
import { createUsageDatabase } from '../../../../src/main/services/usage/ledger/database'
import { createUsageQueries } from '../../../../src/main/services/usage/query/read'
import { createUsageDetails } from '../../../../src/main/services/usage/query/detail'
import { planUsageCsv, usageCsvLines } from '../../../../src/main/services/usage/query/csv'
import { materializeFact, type UsageContext } from '../../../../src/main/services/usage/facts'
import { normalizeUsage } from '../../../../src/main/services/usage/metrics'

const at = Date.parse('2026-02-11T12:00:00Z')
const scope = { period: 'week', offset: 0, timezone: 'UTC', teamIds: ['team-a'], appIds: ['member'] } as const
const query = { ...scope, teamIds: [...scope.teamIds], appIds: [...scope.appIds] }
const context: UsageContext = { workKind: 'team', team: { key: 'team-a', name: 'private assignment marker' }, app: { key: 'member' },
  initiator: 'owner', trigger: 'team_dispatch', channel: 'desktop', epochId: 'test-task', conversationId: 'test-chat' }
const identity = { activityId: 'local', segmentId: 'segment', context }
const measure = (input: number) => normalizeUsage({ input, output: 0, cacheRead: 0, cacheCreation: 0 })
const model = (n: number) => materializeFact({ ...identity, requestId: `request-${n}`, attempt: 1, eventId: `ma:${n}`, kind: 'model_attempt',
  payload: { authority: 'sdk', model: { key: 'B' }, startedAt: at + 10 * n, firstTokenAt: null,
    endedAt: at + 10 * n + 5, outcome: 'succeeded', usage: measure(n === 0 ? 90 : 100) } }, at + 10 * n + 5)

describe('request evidence and local input composition', () => {
  let db: ReturnType<typeof createUsageDatabase>
  beforeEach(() => { db = createUsageDatabase(':memory:', () => at + 20_000) })
  afterEach(() => db.close(true))

  it('keeps one SDK estimate across failovers and reaches the last attempt without dropping components or wall time', () => {
    const send = (dispatch: number, amount: number) => materializeFact({ kind: 'model_dispatch', requestId: 'request-0', dispatch,
      attempt: 1, eventId: `md:${dispatch}`, payload: { ...model(0).payload, authority: 'router', model: { key: dispatch === 1 ? 'A' : 'B' },
        outcome: dispatch === 1 ? 'failed' : 'succeeded', usage: measure(amount) } }, at + 5)
    db.append([materializeFact({ ...identity, kind: 'activity_started', eventId: 'start', payload: { acceptedAt: at } }, at),
      materializeFact({ ...identity, kind: 'segment_started', eventId: 'segment', payload: { executionId: 'execution', engine: 'halo', provenance: 'new' } }, at),
      send(1, 10), send(2, 90), model(0), materializeFact({ ...identity, kind: 'activity_linked', eventId: 'link', payload: { conversationId: 'test-chat', messageId: 'm' } }, at + 5)])
    for (let i = 1; i <= 1100; i += 100) db.append(Array.from({ length: 100 }, (_, j) => model(i + j)))
    const details = createUsageDetails(db, createUsageQueries(db, () => at), () => at + 20_000)
    let page = details.detail({ activityId: 'local' })!
    expect(page).toMatchObject({ tokens: { input: { value: 110100 }, total: 110100 }, counts: { requests: 1101, attempts: 1101, dispatches: 1102 }, split: { modelMs: 5505 } })
    expect(page.attempts[0]).toMatchObject({ total: 100, dispatches: 2, executionId: 'execution', requestNumber: 1 })
    expect(details.messages({ conversationId: 'test-chat', messageIds: ['m'] }).m).toMatchObject({ total: 110100, attempts: 1101, components: { input: { value: 110100 } } })
    const ids = page.attempts.map(item => item.requestId)
    db.append([model(-1)])
    while (page.nextCursor) {
      page = details.detail({ activityId: 'local', cursor: page.nextCursor })!
      ids.push(...page.attempts.map(item => item.requestId))
    }
    expect(ids).toEqual(Array.from({ length: 1101 }, (_, i) => `request-${i}`))
    expect(page.tokens).toMatchObject({ input: { value: 110100 }, total: 110100 })
    const previous = details.detail({ activityId: 'local', cursor: page.previousCursor! })!
    expect(previous.attempts.at(-1)?.requestId).toBe('request-1099')
  })

  it('separates original, carried and repeated input across two teams without exporting a derived label', () => {
    const { observer } = createUsageCollector(row => db.append([row]), () => at)
    for (const key of ['team-a', 'team-b']) {
      observer.opened({ key, engine: 'halo', kind: 'session', routed: false,
        context: { context: { ...context, team: { ...context.team, key }, conversationId: key } } })
      const frame = (subtype: string, extra: Record<string, unknown>) => observer.frame(key, { type: 'system', v: 1, subtype, ...extra })
      frame('init', {})
      const send = (id: number, profile?: unknown) => frame('request_attempt', { request_id: `${key}-${id}`, attempt: 1, model: 'test',
        started_at: at + id, ended_at: at + id + 1, outcome: 'succeeded', usage_raw: { input: 12000, output: 0, cache_read: 0, cache_creation: 0 }, input_profile: profile })
      send(1)
      frame('tool_outcome', { tool_name: 'snapshot', mcp_server: 'browser', tool_use_id: 't', source_ref: -1, request_id: `${key}-1`,
        attempt: 1, result_tokens: 10000, outcome: 'succeeded', ended_at: at, content: 'never persist result marker' })
      const profile = (tokens: number, repeated: number) => ({ version: 1, basis: 'anthropic', estimatorVersion: 1,
        categories: [['mcp_result', tokens], ['other', 5]], sources: [['mcp_result', -1, tokens, repeated, tokens - repeated, 0]], coverage: 'complete', flags: [] })
      send(2, profile(10000, 0)); send(3, profile(10000, 10000)); send(4, profile(2000, 0)); send(5, { ...profile(0, 0), sources: [] })
      send(6, { ...profile(9999, 0), version: 2, content: 'never persist result marker' })
      observer.ended(key, 'closed')
    }
    const reads = createUsageQueries(db, () => at)
    const details = createUsageDetails(db, reads)
    const result = details.sources(query)
    expect(result).toMatchObject({ covered: 4, missing: 2, unclassified: 20,
      rows: [{ name: 'browser · snapshot', produced: 10000, carried: 22000, first: 12000, repeated: 10000, unknown: 0 }] })
    const { key, category, basis, estimatorVersion } = result.rows[0]
    const hits = details.drills({ ...query, target: { by: 'input', key, category, basis, estimatorVersion } }).rows
    expect(hits.map(hit => hit.requestId)).toEqual(['team-a-4', 'team-a-3', 'team-a-2'])
    expect(details.detail({ activityId: hits[0].activityId!, requestId: hits[0].requestId })?.attempts).toMatchObject([
      { requestId: 'team-a-4', reportedInput: 12000, inputProfile: { sources: [['mcp_result', key, 2000, 0, 2000, 0]] } },
    ])
    expect(reads.summary(query).tokens.total).toBe(72000)
    const csv = [...usageCsvLines(db.open(), planUsageCsv(query, at))].join('')
    expect(csv).not.toMatch(/private assignment marker|never persist result marker|team-a|team-b|test-chat/)
    expect(db.open().prepare("SELECT 1 FROM fact WHERE payload LIKE '%never persist%'").get()).toBeUndefined()
    const [, header, ...rows] = csv.trim().split('\r\n')
    const columns = header.split(',')
    expect(rows.every(line => line.split(',').length === columns.length)).toBe(true)
    expect(rows.filter(line => line.startsWith('input_source,')).map(line => Number(line.split(',')[columns.indexOf('inputEstimate')]))).toEqual([10000, 10000, 2000])
  })

  it('counts nested delegates once and numbers requests across segments of one execution', () => {
    for (const [index, activityId] of ['root', 'child', 'nested'].entries()) {
      const parentActivityId = [undefined, 'root', 'child'][index]
      const data = { activityId, segmentId: activityId, context: { ...context, parentActivityId } }
      const amount = { ...model(index), ...data }
      db.append([materializeFact({ ...data, kind: 'activity_started', eventId: `start-${index}`, payload: { acceptedAt: at } }, at),
        materializeFact({ ...data, kind: 'segment_started', eventId: `enter-${index}`, payload: { executionId: activityId, engine: 'halo', provenance: 'new' } }, at),
        amount, amount])
    }
    const second = { activityId: 'root', segmentId: 'continuation', context }
    db.append([materializeFact({ ...second, kind: 'segment_started', eventId: 'second', payload: { executionId: 'root', engine: 'halo', provenance: 'resumed' } }, at + 25),
      { ...model(3), ...second }])
    const reads = createUsageQueries(db, () => at)
    const root = createUsageDetails(db, reads).detail({ activityId: 'root' })!
    expect(root).toMatchObject({ tokens: { total: 190 }, includingDelegates: { total: 390 }, attempts: [{ requestNumber: 1 }, { requestNumber: 2 }] })
    expect(reads.summary(query).tokens.total).toBe(390)
  })

  it('keeps an established page stable when a late dispatch replaces an SDK amount', () => {
    db.append([materializeFact({ ...identity, kind: 'activity_started', eventId: 'start', payload: { acceptedAt: at } }, at),
      ...Array.from({ length: 21 }, (_, n) => model(n))])
    const details = createUsageDetails(db, createUsageQueries(db, () => at))
    const cursor = details.detail({ activityId: 'local' })!.nextCursor!
    db.append([materializeFact({ kind: 'model_dispatch', requestId: 'request-20', attempt: 1, dispatch: 1, eventId: 'late',
      payload: { ...model(20).payload, authority: 'router', usage: measure(15) } }, at + 300)])
    expect(details.detail({ activityId: 'local', cursor })).toMatchObject({ tokens: { total: 2090 }, attempts: [{ total: 100 }] })
    expect(details.detail({ activityId: 'local' })!.tokens.total).toBe(2005)
  })

  it('distinguishes a measured absence of consumption from a missing input observation', () => {
    const attempt = model(1)
    db.append([{ ...attempt, payload: { ...attempt.payload, inputProfile: { version: 1, basis: 'anthropic', estimatorVersion: 1,
      coverage: 'complete', categories: [], sources: [], flags: [] } } },
      materializeFact({ ...identity, kind: 'tool_call', eventId: 'unused', toolCallId: 'example', requestId: 'request-1', attempt: 1,
        payload: { tool: { key: 'Read' }, toolKind: 'builtin', ownership: 'halo_builtin', outcome: 'succeeded', requestedAt: at,
          startedAt: at, endedAt: at + 16, sourceRef: 'unused', resultTokens: 33, excludedFromTotal: false } }, at + 16)])
    const details = createUsageDetails(db, createUsageQueries(db, () => at))
    expect(details.sources(query).rows).toMatchObject([{ produced: 33, carried: 0, repeated: 0 }])
    db.append([model(2)])
    expect(details.sources(query).rows).toMatchObject([{ produced: 33, carried: null, repeated: null }])
  })

  it('links known team, automation and environment sources without attributing a restored balance or charging estimates', () => {
    const { observer } = createUsageCollector(row => db.append([row]), () => at)
    observer.opened({ key: 'team', engine: 'halo', kind: 'session', routed: false, context: { context } })
    observer.frame('team', { type: 'system', subtype: 'init', v: 1 })
    const categories = [['collaboration', 170], ['automation', 40], ['environment', 30], ['history', 250],
      ['unknown', 10], ['protocol', 20], ['reminder', 7], ['mcp_directory', 80]]
    observer.frame('team', { type: 'system', subtype: 'request_attempt', v: 1, request_id: 'resumed', attempt: 1, model: 'test',
      outcome: 'succeeded', ended_at: at, usage_raw: { total: 700 }, input_profile: {
        version: 1, basis: 'anthropic', estimatorVersion: 1, coverage: 'partial', categories, flags: ['history'],
        sources: [['collaboration', 12, 70, 60, 10, 0], ['automation', 13, 40, 0, 40, 0], ['environment', 15, 30, 0, 30, 0]],
      } })
    observer.ended('team', 'closed')
    const reads = createUsageQueries(db, () => at)
    const details = createUsageDetails(db, reads)
    const result = details.sources(query)
    expect(result).toMatchObject({ covered: 1, missing: 0, unclassified: 467 })
    expect(result.rows.map(row => row.name)).toEqual(['host:12', 'host:13', 'host:15'])
    const { key, category, basis, estimatorVersion } = result.rows[0]
    const [hit] = details.drills({ ...query, target: { by: 'input', key, category, basis, estimatorVersion } }).rows
    const activity = details.detail({ activityId: hit.activityId!, requestId: hit.requestId })!
    expect(activity.attempts[0]).toMatchObject({ sourceNames: { [key]: 'host:12' }, inputProfile: { categories, flags: ['history'] } })
    expect(activity.tokens.total).toBe(700)
  })

  it('marks only the unnamed host balance as partial without changing reported usage', () => {
    const { observer } = createUsageCollector(row => db.append([row]), () => at)
    observer.opened({ key: 'warm', engine: 'halo', kind: 'session', routed: false, context: { context } })
    observer.frame('warm', { type: 'system', subtype: 'init', v: 1 })
    for (const host of [40, 70]) {
      observer.frame('warm', { type: 'system', subtype: 'request_attempt', v: 1, request_id: `host-${host}`, attempt: 1, model: 'test',
        outcome: 'succeeded', ended_at: at, usage_raw: { input: 100, output: 20, cache_read: 0, cache_creation: 0 },
        input_profile: { version: 1, basis: 'anthropic', estimatorVersion: 1, coverage: 'complete', flags: [],
          categories: [['host', host]], sources: [['host', 9, 40, 0, 40, 0]] } })
    }
    observer.ended('warm', 'closed')
    const details = createUsageDetails(db, createUsageQueries(db, () => at))
    const page = details.sources(query)
    expect(page).toMatchObject({ covered: 2, unclassified: 30, rows: [{ carried: 80 }] })
    const { key, category, basis, estimatorVersion } = page.rows[0]
    const [hit] = details.drills({ ...query, target: { by: 'input', key, category, basis, estimatorVersion } }).rows
    const activity = details.detail({ activityId: hit.activityId! })!
    expect(activity.tokens).toMatchObject({ total: 240, coverage: 'complete' })
    const profiles = Object.fromEntries(activity.attempts.map(attempt => [attempt.requestId, attempt.inputProfile]))
    expect(profiles['host-40']).toMatchObject({ coverage: 'complete', flags: [] })
    expect(profiles['host-70']).toMatchObject({ coverage: 'partial', flags: ['unclassified'] })
  })

  it('keeps categories but reports an unresolved balance when a tool receipt was lost', () => {
    const attempt = model(1)
    db.append([{ ...attempt, payload: { ...attempt.payload, inputProfile: { version: 1, basis: 'openai', estimatorVersion: 1,
      coverage: 'complete', categories: [['tool_result', 90]], sources: [['tool_result', 'lost', 80, 0, 80, 0]], flags: [] } } }])
    const details = createUsageDetails(db, createUsageQueries(db, () => at))
    expect(details.sources(query)).toMatchObject({ covered: 1, unclassified: 90, rows: [] })
  })

  it('keeps the selected model stable across a late dispatch, even after the source window is evicted', () => {
    for (let i = 1; i <= 21; i++) {
      const ref = `t${i}`
      const n = 100 - i
      const sdk = model(i)
      db.append([materializeFact({ ...identity, kind: 'tool_call', eventId: ref, toolCallId: ref,
        payload: { tool: { key: ref }, toolKind: 'builtin', ownership: 'halo_builtin', outcome: 'succeeded', requestedAt: at,
          startedAt: at, endedAt: at, sourceRef: ref, excludedFromTotal: false } }, at),
        { ...sdk, payload: { ...sdk.payload, route: 'routed', inputProfile: { version: 1, basis: 'anthropic', estimatorVersion: 1,
          coverage: 'complete', categories: [['tool_result', n]], sources: [['tool_result', ref, n, 0, n, 0]], flags: [] } } }])
    }
    const details = createUsageDetails(db, createUsageQueries(db, () => at))
    const scope = { ...query, models: ['B'] }
    const first = details.sources(scope)
    expect(first.covered).toBe(21)
    const next = () => details.sources({ ...scope, cursor: first.nextCursor! })
    db.append([materializeFact({ kind: 'model_dispatch', requestId: 'request-1', attempt: 1, dispatch: 1, eventId: 'late',
      payload: { ...model(1).payload, authority: 'router', model: { key: 'A' } } }, at + 300)])
    expect(next().rows.map(row => row.key)).toEqual(['t21'])
    for (let i = 0; i < 6; i++) details.sources({ ...query, models: [`unrelated-${i}`] })
    expect(next()).toMatchObject({ covered: 21, rows: [{ key: 't21' }] })
    expect(details.sources(scope)).toMatchObject({ covered: 20, nextCursor: null })
    expect(details.sources({ ...query, models: ['A'] }).rows.map(row => row.key)).toEqual(['t1'])
    db.setMeta('archive_revision', 1)
    expect(next()).toMatchObject({ restarted: true, covered: 20, nextCursor: null })
  })

  it.each(['agent_tool', 'user_command'])('keeps the original skill body once for %s', entry => {
    const { observer } = createUsageCollector(row => db.append([row]), () => at)
    observer.opened({ key: 'chat', engine: 'halo', kind: 'session', routed: false, context: { context } })
    const frame = (subtype: string, extra: Record<string, unknown>) => observer.frame('chat', { type: 'system', subtype, v: 1, ...extra })
    frame('init', {})
    const call = entry === 'agent_tool' ? { request_id: 'caller', attempt: 1, tool_use_id: 'tool' } : {}
    frame('skill_load', { ...call, name: 'sample', entry_mode: entry, scope: 'space', outcome: 'loaded', source_ref: -1, result_tokens: 93 })
    if (entry === 'agent_tool') frame('tool_outcome', { ...call, tool_name: 'Skill', outcome: 'succeeded', result_tokens: 93 })
    frame('request_attempt', { request_id: 'consumer', attempt: 1, model: 'test', outcome: 'succeeded', ended_at: at,
      usage_raw: { total: 101 }, input_profile: { version: 1, basis: 'anthropic', estimatorVersion: 1, coverage: 'complete',
        categories: [['skill_body', 93]], sources: [['skill_body', -1, 93, 0, 93, 0]], flags: [] } })
    const reads = createUsageQueries(db, () => at)
    expect(createUsageDetails(db, reads).sources(query).rows).toMatchObject([{ category: 'skill_body', produced: 93, carried: 93 }])
    expect(reads.summary(query).tokens.total).toBe(101)
    const [, header, ...rows] = [...usageCsvLines(db.open(), planUsageCsv(query, at))].join('').trim().split('\r\n')
    const column = header.split(',').indexOf('producedEstimate')
    expect(rows.map(row => row.split(',')[column]).filter(Boolean)).toEqual(['93'])
  })

  it('does not charge a routed mirror without a correlated dispatch', () => {
    const sdk = model(0)
    db.append([{ ...sdk, payload: { ...sdk.payload, route: 'routed' } }])
    expect(createUsageQueries(db, () => at).summary(query).tokens.coverage).toBe('none')
  })
})
