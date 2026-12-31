import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { materializeFact, type UsageContext } from '../../../../src/main/services/usage/facts'
import { hostSource } from '../../../../src/main/services/usage/input-profile'
import { createUsageDatabase } from '../../../../src/main/services/usage/ledger/database'
import { hasCompatibleReadSchema } from '../../../../src/main/services/usage/ledger/read-compatibility'
import { normalizeUsage } from '../../../../src/main/services/usage/metrics'
import { createUsageDetails } from '../../../../src/main/services/usage/query/detail'
import { createUsageQueries } from '../../../../src/main/services/usage/query/read'
import type { UsageInputProfile } from '../../../../src/shared/types/usage'

const at = Date.parse('2026-05-06T12:00:00Z')
const query = { period: 'week', offset: 0, timezone: 'UTC' } as const
const context: UsageContext = { workKind: 'space_chat', trigger: 'user_message', initiator: 'owner', channel: 'desktop', workspace: { key: 'space' } }
const activity = { activityId: 'activity', segmentId: 'segment', context }
const request = { ...activity, requestId: 'request', attempt: 1 }
const profile: UsageInputProfile = { version: 1, estimatorVersion: 1, basis: 'openai', coverage: 'complete', flags: ['history'],
  categories: [['system', 7]], sources: [['system', hostSource(1), 7, 2, 5, 0]] }
const extra = { futurePrivate: { content: 'private-marker' } }
const message = { conversationId: 'chat', messageIds: ['reply'] }
const gap = (eventId: string, from: number) => materializeFact({ kind: 'recording_gap', eventId,
  payload: { from, to: from + 100, reason: 'queue_full', knownLost: 1 } }, from, 'UTC')

describe('newer read-only usage ledgers', () => {
  let ledger: ReturnType<typeof createUsageDatabase>
  beforeEach(() => { ledger = createUsageDatabase(':memory:', () => at + 500) })
  afterEach(() => ledger.close(false))

  function readOnly() {
    ledger.setMeta('format_version', 2)
    ledger.open().pragma('query_only = ON')
    expect(hasCompatibleReadSchema(ledger.open())).toBe(true)
    const reads = createUsageQueries(ledger, () => at + 500)
    const details = createUsageDetails(ledger, reads, () => at + 500)
    return { reads, details }
  }

  function seedActivity() {
    const payload = { authority: 'sdk', startedAt: at, endedAt: at + 100, firstTokenAt: null, model: { key: 'model' },
      outcome: 'succeeded', usage: normalizeUsage({ input: 7, output: 2, cacheRead: 0, cacheCreation: 0, total: 9 }) } as const
    ledger.append([
      materializeFact({ ...activity, eventId: 'start', kind: 'activity_started', payload: { acceptedAt: at } }, at),
      materializeFact({ ...activity, eventId: 'segment', kind: 'segment_started', payload: { executionId: 'execution', engine: 'halo', provenance: 'new' } }, at),
      materializeFact({ ...request, eventId: 'model', kind: 'model_attempt', payload: { ...payload, inputProfile: profile } }, at + 100),
      materializeFact({ ...request, eventId: 'send', kind: 'model_dispatch', dispatch: 1, payload: { ...payload, authority: 'router' } }, at + 100),
      materializeFact({ ...request, eventId: 'tool', toolCallId: 'call', kind: 'tool_call', payload: { tool: { key: 'read', name: 'Read' },
        ownership: 'halo_builtin', toolKind: 'builtin', requestedAt: at, startedAt: at, endedAt: at + 5, outcome: 'succeeded', excludedFromTotal: false } }, at + 5),
      materializeFact({ ...activity, eventId: 'link', kind: 'activity_linked', payload: { conversationId: 'chat', messageId: 'reply' } }, at + 100),
    ])
  }

  function patch(id: string, fields: object, version = 1) {
    const result = ledger.open().prepare('UPDATE fact SET v=?, payload=json_patch(payload, ?) WHERE event_id=?').run(version, JSON.stringify(fields), id)
    expect(result.changes).toBe(1)
  }

  it('keeps the gap count and timing but never sends extra fields or future reasons', () => {
    const previous = at - 7 * 86_400_000
    ledger.append([gap('old', previous), gap('current', at)])
    patch('old', { ...extra, reason: 'private-marker' }, 2)
    patch('current', extra)
    const { reads } = readOnly()
    expect(reads.summary(query)).toMatchObject({ gapCount: 1 })
    expect(reads.summary(query).gaps).toEqual([{ from: at, to: at + 100, reason: 'queue_full' }])
    const prior = reads.summary({ ...query, offset: -1 })
    expect(prior.gapCount).toBe(1)
    expect(prior.gaps).toEqual([{ from: previous, to: previous + 100, reason: 'unknown' }])
  })

  it('rejects an incompatible range only when that sample is read', () => {
    ledger.append([gap('old', at - 7 * 86_400_000), gap('current', at)])
    patch('old', { from: extra }, 2)
    const { reads } = readOnly()
    expect(reads.summary(query).gapCount).toBe(1)
    expect(() => reads.summary({ ...query, offset: -1 })).toThrow('USAGE_INCOMPATIBLE_RECORD')
  })

  it('projects only known profile, send, activity and message fields, including legacy usage', () => {
    seedActivity()
    patch('model', { inputProfile: extra })
    patch('send', { ...extra, model: extra, usage: { ...extra, normalizationVersion: null, input: extra, providerTotal: extra,
      measured: { total: 9, estimated: 0, coverage: 'complete', ...extra }, unallocated: { reasoning: 4, ...extra },
      unsettledEstimate: { output: 8, ...extra } } })
    patch('tool', { tool: extra })
    patch('link', extra)
    const { details } = readOnly()
    const detail = details.detail(activity)!
    const reply = details.messages(message).reply!
    expect(detail.attempts[0].inputProfile).toEqual(profile)
    expect(detail.attempts[0].sourceNames).toEqual({ [hostSource(1)]: 'host:1' })
    expect(detail.attempts[0].dispatchDetails[0]).toMatchObject({ total: 9, model: 'model' })
    expect(detail.attempts[0].tools).toEqual([{ name: 'Read', serverName: null }])
    expect(detail.link).toMatchObject({ conversationId: 'chat', messageId: 'reply' })
    for (const data of [detail.tokens, detail.attempts[0].components, reply.components]) {
      expect(data).toMatchObject({ input: { value: 7 }, providerTotal: { value: 9 }, unallocated: { reasoning: 4 }, unsettledEstimate: { output: 8 } })
    }
    expect(JSON.stringify([detail, reply])).not.toMatch(/futurePrivate|private-marker/)
  })

  it.each([
    { version: 2, ...extra }, { categories: [['private-marker', 7]] }, { categories: [['system', 7, extra]] },
    { sources: [['system', hostSource(1), 7, 2, 5, 0, extra]] }, { sources: [['system', extra, 7, 2, 5, 0]] },
    { flags: ['private-marker'] }, { flags: [extra] }, { sources: extra },
  ])('omits an incompatible optional profile without losing the measured usage: %#', fields => {
    seedActivity()
    patch('model', { inputProfile: fields })
    const { details } = readOnly()
    const attempt = details.detail(activity)!.attempts[0]
    expect(attempt.total).toBe(9)
    expect(attempt.inputProfile).toBeUndefined()
    expect(attempt.sourceNames).toBeUndefined()
    expect(JSON.stringify(attempt)).not.toMatch(/futurePrivate|private-marker/)
  })

  it.each([{ usage: { normalizationVersion: 3 } }, { usage: { output: { value: extra } } }, { usage: { measured: extra } },
    { usage: { unallocated: { reasoning: extra } } }, { usage: { protocol: extra } }, { usage: { inputInclusive: extra } }, null])(
    'rejects incompatible billing evidence for both activity and reply: %#', fields => {
      seedActivity()
      patch('send', fields ?? extra, fields ? 1 : 2)
      const { details } = readOnly()
      expect(() => details.detail(activity)).toThrow('USAGE_INCOMPATIBLE_RECORD')
      expect(() => details.messages(message)).toThrow('USAGE_INCOMPATIBLE_RECORD')
    })

  it.each([['model', { purpose: extra }], ['send', { model: { key: extra } }], ['link', { messageId: extra }]] as const)(
    'rejects an object where the %s label should be a scalar', (id, fields) => {
      seedActivity()
      patch(id, fields)
      const { details } = readOnly()
      expect(() => details.detail(activity)).toThrow('USAGE_INCOMPATIBLE_RECORD')
    })

  it('keeps unknown outputs distinct from zero, partial sums and unaffected sources', () => {
    const tool = (id: string, sourceRef: string, resultTokens?: number) => materializeFact({ ...request,
      eventId: id, toolCallId: id, kind: 'tool_call', payload: { tool: { key: 'Read' }, toolKind: 'builtin', ownership: 'halo_builtin',
        requestedAt: at, startedAt: at, endedAt: at, outcome: 'succeeded', excludedFromTotal: false, sourceRef, resultTokens } }, at)
    ledger.append([tool('single', 'future', 1), tool('new', 'mixed', 10), tool('old', 'mixed', 5), tool('normal', 'normal', 6),
      tool('zero', 'zero', 0), tool('fraction', 'fraction', 2), tool('negative', 'negative', 2), tool('string', 'string', 2),
      tool('boolean', 'boolean', 2), tool('missing', 'incomplete'), tool('known', 'incomplete', 5), tool('absent', 'never-reported'),
      tool('wrong-ref', 'other', 42), tool('new-format', 'changed', 10), tool('same-version', 'object', 2),
      materializeFact({ ...request, kind: 'skill_load', eventId: 'skill', payload: { sourceRef: 'mixed', resultTokens: 3,
        skill: { key: 'space:read' }, scope: 'space', entryMode: 'agent_tool', outcome: 'loaded' } }, at)])
    patch('single', { resultTokens: extra }, 2)
    patch('new', { resultTokens: extra }, 2)
    patch('new-format', extra, 2)
    patch('same-version', { resultTokens: extra })
    patch('fraction', { resultTokens: 0.5 })
    patch('negative', { resultTokens: -1 })
    patch('string', { resultTokens: '2' })
    patch('boolean', { resultTokens: true })
    patch('wrong-ref', { sourceRef: extra })
    const { details } = readOnly()
    const { rows } = details.sources(query)
    const produced = Object.fromEntries(rows.map(row => [`${row.category}:${row.key}`, row.produced]))
    expect(produced).toEqual({ 'tool_result:future': null, 'tool_result:mixed': null, 'skill_body:mixed': 3,
      'tool_result:normal': 6, 'tool_result:zero': 0, 'tool_result:fraction': null, 'tool_result:negative': null,
      'tool_result:string': null, 'tool_result:boolean': null, 'tool_result:incomplete': null, 'tool_result:changed': null,
      'tool_result:object': null })
    expect(JSON.stringify(rows)).not.toMatch(/futurePrivate|private-marker/)
  })

  it('does not stringify an object as a tool label in matching model groups or drills', () => {
    seedActivity()
    patch('tool', { tool: { name: extra } })
    const { details } = readOnly()
    expect(() => details.detail(activity)).toThrow('USAGE_INCOMPATIBLE_RECORD')
    expect(() => details.drills({ ...query, target: { by: 'tool', key: 'read' } })).toThrow('USAGE_INCOMPATIBLE_RECORD')
    const tools = details.tools({ ...query, view: 'tools', models: ['model'] })
    expect(tools.rows[0]).toMatchObject({ key: 'read', name: 'read' })
    expect(JSON.stringify(tools)).not.toMatch(/futurePrivate|private-marker/)
  })
})
