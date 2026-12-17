import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Response } from 'express'
import { describe, expect, it, vi } from 'vitest'
import { normalizeOpenAIUsage } from '../../../../src/main/openai-compat-router/converters/response/usage'
import { createUsageRequest, onUsageDispatch } from '../../../../src/main/openai-compat-router/server/usage-dispatch'
import { createUsageCollector } from '../../../../src/main/services/usage/collector'
import { encodeUsageBatch } from '../../../../src/main/services/analytics/providers/usage-batch'
import { materializeFact, type UsageFact } from '../../../../src/main/services/usage/facts'
import { normalizeUsage } from '../../../../src/main/services/usage/metrics'
import { createUsageDatabase } from '../../../../src/main/services/usage/ledger/database'
import { planUsageCsv, usageCsvLines } from '../../../../src/main/services/usage/query/csv'
import { createUsageQueries } from '../../../../src/main/services/usage/query/read'
import { createUsageDetails } from '../../../../src/main/services/usage/query/detail'
import { createUsageTelemetryUploader, usageFactEvent, usageTelemetryLedger } from '../../../../src/main/services/usage/telemetry'
import { TelemetryProvider } from '../../../../src/main/services/analytics/providers/telemetry'
import type { AnalyticsEvent, UserContext } from '../../../../src/main/services/analytics/types'

vi.mock('../../../../src/main/foundation/config.service', () => ({ getHaloDir: () => '/unused' }))
vi.mock('../../../../src/main/services/proxy-fetch', () => ({ proxyFetch: (url: string, init: RequestInit) => fetch(url, init) }))
vi.mock('electron', () => ({ app: { getVersion: () => '1.2.3' } }))
vi.mock('@electron-toolkit/utils', () => ({ is: { dev: false } }))

const query = { period: 'month', offset: 0, timezone: 'UTC' } as const
const client: UserContext = { userId: randomUUID(), platform: 'darwin', arch: 'arm64', electronVersion: '42.0.0', appVersion: '1.2.3' }

describe('usage across the protocol and storage boundaries', () => {
  it('preserves native stream correlation and safe SDK diagnostics in the final encoded events', () => {
    const ledger = createUsageDatabase(':memory:')
    try {
      const collector = createUsageCollector(fact => ledger.append([fact]))
      const { observer } = collector
      const requestId = 'rq_01H12345678901234567890123'
      const context = { workKind: 'space_chat', trigger: 'user_message', channel: 'desktop', initiator: 'owner' } as const
      for (const engine of ['anthropic', 'halo'] as const) {
        observer.opened({ key: engine, engine, kind: 'session', routed: false, context: { context } })
        observer.frame(engine, { type: 'system', subtype: 'init' })
      }
      for (const event of [{ type: 'message_start', message: { id: 'opaque-provider-id', model: 'claude-fixture', usage: { input_tokens: 11 } } },
        { type: 'message_delta', usage: { output_tokens: 4 } }, { type: 'message_stop' }]) observer.frame('anthropic', { type: 'stream_event', event })
      const system = (subtype: string, data: Record<string, unknown>) => observer.frame('halo', { type: 'system', subtype, v: 1, request_id: requestId, ...data })
      system('model_fallback', { from_model: 'openai/gpt-fixture', to_model: 'claude-fixture', error_status: 503, reason: '/private/provider-text' })
      system('compact_boundary', { compact_metadata: { trigger: 'manual', pre_tokens: 32, post_tokens: 17 }, summary: '/private/summary' })
      system('request_attempt', { attempt: 2, model: 'claude-fixture', retry_reason: 'stream_incomplete', ended_at: Date.now(), outcome: 'succeeded' })
      system('tool_outcome', { tool_use_id: 'tool-1', tool_name: 'Read', outcome: 'rejected', reject_stage: 'pre_hook', decision_source: 'hook' })
      system('tool_outcome', { tool_use_id: 'tool-2', tool_name: 'Read', outcome: 'failed', error_class: 'tool_error' })
      system('skill_load', { name: 'fixture', scope: 'plugin', outcome: 'loaded', entry_mode: 'agent_tool' })
      collector.observeRun({ appId: randomUUID(), kind: 'app_state_changed', from: 'active', to: 'paused', at: Date.now() })
      for (const outcome of ['escalation', null] as const) collector.add({ kind: 'epoch_ended', eventId: randomUUID(), payload: { epochId: randomUUID(), outcome, endReason: 'completed' } })
      const page = usageTelemetryLedger(ledger).read()!
      const events = page.rows.flatMap(({ fact }) => fact ? usageFactEvent(fact) ?? [] : [])
      expect(JSON.stringify(page)).not.toMatch(/private\/provider-text|private\/summary/)
      const encoded = encodeUsageBatch(events, client, new Set(['modelName', 'responseModel', 'inputTokens', 'outputTokens']), Date.now())
      const fields = JSON.parse(encoded.body!).events.map((row: AnalyticsEvent) => ({ name: row.name, ...row.properties }))
      expect(encoded.body).not.toMatch(/originInstanceId|"kind"|opaque-provider-id|tool-1|tool-2/)
      expect(fields).toEqual(expect.arrayContaining([
        { name: 'llm.invocation', source: 'agent', status: 'ok', requestId: expect.stringMatching(/^es_[a-f\d]{32}$/), inputTokens: 11, outputTokens: 4 },
        { name: 'context.compaction', requestId, compactionReason: 'manual', contextBefore: 32, contextAfter: 17 },
        { name: 'llm.fallback', requestId, fallbackReason: 'model_fallback', modelName: 'openai/gpt-fixture', responseModel: 'claude-fixture', httpStatus: 503 },
        { name: 'llm.invocation', requestId, attempt: 2, retryReason: 'stream_incomplete' },
        { name: 'tool.call', rejectStage: 'pre_hook', decisionSource: 'hook', toolOutcome: 'rejected' },
        { name: 'tool.call', errorClass: 'tool_error', toolOutcome: 'failed' },
        { name: 'skill.load', skillScope: 'plugin' }, { name: 'app.state.changed', fromState: 'active', toState: 'paused' },
        { name: 'team.run.ended', epochOutcome: 'escalation', endReason: 'completed' },
      ].map(row => expect.objectContaining(row))))
      expect(fields.filter((row: Record<string, unknown>) => row.name === 'team.run.ended' && !Object.hasOwn(row, 'epochOutcome'))).toHaveLength(1)
    } finally { ledger.close(true) }
  })

  it.each([true, false])('counts each dispatch once across ledger pages (SDK first: %s)', async sdkFirst => {
    const ledger = createUsageDatabase(':memory:')
    try {
      const requestId = 'rq_01H12345678901234567890123'
      const conversationId = randomUUID()
      const activityId = randomUUID()
      const now = Date.now()
      const sdk = materializeFact({ kind: 'model_attempt', eventId: `ma:${requestId}#2`, requestId, attempt: 2,
        activityId, segmentId: randomUUID(), context: { workKind: 'space_chat', conversationId, trigger: 'user_message', channel: 'desktop', initiator: 'owner' },
        payload: { authority: 'sdk', model: { key: 'requested' }, engine: 'halo', purpose: 'main', retryReason: 'timeout',
          startedAt: now - 90, firstTokenAt: now - 5, endedAt: now, outcome: 'succeeded', stopReason: 'end_turn', usage: normalizeUsage({ input: 999 }) } })
      const dispatches = [1, 2].map(dispatch => materializeFact({ kind: 'model_dispatch', requestId, attempt: 2, dispatch,
        eventId: `md:${requestId}#2#${dispatch}`, payload: { authority: 'router', requestIdSource: 'sdk_header', model: { key: `actual-${dispatch}` },
          provider: 'openai', startedAt: now - 20, firstTokenAt: null, endedAt: now, outcome: dispatch === 1 ? 'failed' : 'succeeded',
          usage: normalizeUsage({ input: dispatch * 10 }) } }))
      const local = Array.from({ length: 200 }, (_, index) => materializeFact({ kind: 'mid_turn_input', eventId: `local:${index}`, payload: { disposition: 'merged' } }))
      const facts: UsageFact[] = sdkFirst ? [sdk, ...local, ...dispatches] : [...dispatches, ...local, sdk]
      expect(ledger.append(facts).inserted).toBe(facts.length)
      const sent: AnalyticsEvent[] = []
      await createUsageTelemetryUploader({ ...usageTelemetryLedger(ledger), enabled: () => true, isIdle: () => true,
        prepareBatch(events) {
          const batch = encodeUsageBatch(events, client, new Set(['inputTokens', 'modelName']), now)
          sent.push(...JSON.parse(batch.body!).events)
          return { ...batch, send: async () => 'accepted' }
        },
      }).tick()
      expect(sent.map(row => row.name)).toEqual(['llm.invocation', 'llm.invocation'])
      expect(sent[0].properties).toMatchObject({ eventId: usageFactEvent(sdk)!.properties!.eventId, activityId, conversationId,
        requestId, attempt: 2, dispatch: 1, inputTokens: 10, modelName: 'actual-1', modelProvider: 'openai', status: 'error', engine: 'halo' })
      expect(sent[0].properties).not.toHaveProperty('stopReason')
      expect(sent[0].properties).not.toHaveProperty('firstTokenMs')
      expect(sent[1].properties).toMatchObject({ activityId, conversationId, dispatch: 2, inputTokens: 20, status: 'ok', firstTokenMs: 15,
        modelName: 'actual-2', stopReason: 'end_turn', retryReason: 'timeout', purpose: 'main' })
      expect(sent[1].properties!.eventId).not.toBe(sent[0].properties!.eventId)
      expect(createUsageQueries(ledger).summary(query).tokens.total).toBe(30)
      expect(usageTelemetryLedger(ledger).read()!.rows).toHaveLength(0)
      ledger.append([
        { ...dispatches[0], eventId: `md:${requestId}#1#1`, attempt: 1,
          payload: { ...dispatches[0].payload, dispatchReason: 'failover' } },
        { ...sdk, eventId: `ma:${requestId}#3`, attempt: 3, payload: { ...sdk.payload, retryReason: 'server_error' } },
      ])
      const csv = [...usageCsvLines(ledger.open(), planUsageCsv(query))].join('').trim().split('\r\n')
      const columns = csv[1].split(',')
      const models = csv.slice(2).map(line => line.split(','))
      expect(models.map(row => ['recordType', 'model', 'totalTokens', 'retryReason'].map(key => row[columns.indexOf(key)]))).toEqual([
        ['model_call', 'actual-1', '10', 'timeout'], ['model_call', 'actual-2', '20', 'timeout'],
        ['model_call', 'actual-1', '10', ''], ['model_call', 'requested', '999', 'server_error'],
      ])
    } finally { ledger.close(true) }
  })

  it('keeps a gateway cache increment in the reply, dashboard, CSV and acknowledged upload', async () => {
    const ledger = createUsageDatabase(':memory:')
    const collector = createUsageCollector(fact => ledger.append([fact]), Date.now, undefined, () => 'Fixture Account')
    const unsubscribe = onUsageDispatch(collector.dispatch)
    const model = 'openai/gpt-fixture'
    const gateway = { prompt_tokens: 5, cache_read_input_tokens: 100, completion_tokens: 2 }
    const common = { appId: randomUUID(), trigger: 'schedule' as const, at: Date.now() }
    const runs = [randomUUID(), randomUUID()]
    const received: Record<string, any>[][] = []
    const receiptIds = new Set<string>()
    const server = createServer(async (req, res) => {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const { context, events } = JSON.parse(Buffer.concat(chunks).toString())
      const facts: Record<string, unknown>[] = events.map((event: AnalyticsEvent) => ({ name: event.name, ...event.properties }))
      for (const fact of facts) receiptIds.add(`${context.userId}:${fact.eventId}`)
      received.push(facts)
      res.writeHead(204).end()
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const provider = new TelemetryProvider({ endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, apiKey: 'fixture',
      allowedSensitiveFields: ['modelName', 'responseModel', 'sourceName', 'inputTokens', 'cacheReadTokens', 'outputTokens'] })
    try {
      await provider.init('fixture')
      const { observer } = collector
      expect(normalizeOpenAIUsage(gateway)).toMatchObject({ inputTokens: 5, cacheReadTokens: 100, outputTokens: 2 })
      for (const runId of runs) {
        const session = `s_${randomUUID()}`
        collector.observeRun({ ...common, kind: 'trigger', triggerId: randomUUID(), runId, decision: 'accepted' })
        const executionId = randomUUID()
        const settle = collector.observeRun({ ...common, kind: 'execution_admitted', runId, executionId, resumed: false })
        observer.opened({ key: session, kind: 'session', engine: 'halo', routed: true })
        observer.attached!(session, { executionId, context: { workKind: 'automation', runId, conversationId: runId, app: { key: common.appId }, initiator: 'system', channel: 'internal', trigger: 'schedule' } })
        observer.frame(session, { type: 'system', subtype: 'init' })
        const lane = createUsageRequest({}, model, session)!.lane(new EventEmitter() as Response)
        const dispatch = lane.start({ url: 'http://unused.invalid', key: '', sourceId: 'fixture-source' }, 'openai', model, 'openai')!
        dispatch.observe(model, gateway)
        dispatch.normalized({ input: true, output: true, cacheRead: true, cacheCreation: true })
        lane.finish('succeeded')
        observer.captureReply!(session)!.linkReply('reply')
        observer.frame(session, { type: 'result', subtype: 'success' })
        settle?.({ outcome: 'succeeded', endedBy: 'completed', at: Date.now() })
        observer.ended(session, 'closed')
      }
      collector.observeRun({ ...common, kind: 'trigger', triggerId: randomUUID(), decision: 'skipped', reasonCode: 'app_busy' })
      const reads = createUsageQueries(ledger)
      expect(reads.summary(query).tokens.total).toBe(214)
      expect(createUsageDetails(ledger, reads).messages({ conversationId: runs[0], messageIds: ['reply'] }).reply).toMatchObject({ total: 107,
        components: { input: { value: 5, quality: 'reported' }, cacheRead: { value: 100, quality: 'reported' }, cacheCreation: { quality: 'zero_filled' } } })
      const csv = [...usageCsvLines(ledger.open(), planUsageCsv(query))].join('')
      expect(csv.match(/,107,0,5,2,100,,/g)).toHaveLength(2)
      const uploader = createUsageTelemetryUploader({ ...usageTelemetryLedger(ledger), enabled: () => true, isIdle: () => true,
        prepareBatch: events => provider.prepareUsageBatch(events, client) })
      await uploader.tick()
      ledger.setMeta('telemetry_cursor_seq', 0)
      await uploader.tick()
      expect(received).toHaveLength(2)
      expect(received[0]).toEqual(received[1])
      expect(receiptIds.size).toBe(received[0].length)
      expect([...receiptIds].every(key => key.startsWith(`${client.userId}:`))).toBe(true)
      for (const id of runs) {
        const activity = received[0].filter(fact => fact.activityId === `run:${id}`)
        expect(activity.map(fact => fact.name).sort()).toEqual(['activity.segment.ended', 'llm.invocation', 'trigger.decision'])
        expect(activity.find(fact => fact.name === 'llm.invocation')).toMatchObject({ runId: id, source: 'app-run', inputTokens: 5, cacheReadTokens: 100, outputTokens: 2,
          sourceName: 'Fixture Account', modelName: model, cacheReadQ: 'reported', cacheCreationQ: 'zero_filled' })
      }
      const skipped = received[0].find(fact => fact.triggerDecision === 'skipped')
      expect(skipped).toMatchObject({ appId: common.appId, reasonCode: 'app_busy' })
      expect(skipped).not.toHaveProperty('activityId')
    } finally {
      unsubscribe(); await provider.destroy(); ledger.close(true)
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })
})
