import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AnalyticsEvent, UserContext } from '../../../../src/main/services/analytics/types'
import { TelemetryProvider } from '../../../../src/main/services/analytics/providers/telemetry'
import { analytics } from '../../../../src/main/services/analytics/analytics.service'
import { encodeUsageBatch, USAGE_BATCH_BYTES } from '../../../../src/main/services/analytics/providers/usage-batch'
import { createUsageTelemetryUploader, usageFactEvent, usageTelemetryLedger } from '../../../../src/main/services/usage/telemetry'
import { decodeFact, type UsageDatabase } from '../../../../src/main/services/usage/ledger/database'
import type { UsageTelemetrySendResult } from '../../../../src/main/services/analytics/providers/usage-batch'
import { materializeFact } from '../../../../src/main/services/usage/facts'

vi.mock('../../../../src/main/services/proxy-fetch', () => ({ proxyFetch: vi.fn() }))
vi.mock('electron', () => ({ app: { getVersion: () => '1.2.3' } }))
vi.mock('@electron-toolkit/utils', () => ({ is: { dev: false } }))
vi.mock('../../../../src/main/foundation/config.service', () => ({ getConfig: vi.fn(), saveConfig: vi.fn() }))
vi.mock('../../../../src/main/foundation/product-config', () => ({ getTelemetryConfig: vi.fn() }))
vi.mock('../../../../src/main/services/usage/ledger/database', () => ({ decodeFact: vi.fn() }))

import { proxyFetch } from '../../../../src/main/services/proxy-fetch'
const fetch = vi.mocked(proxyFetch)

const id = '00000000-0000-4000-8000-000000000001'
const auth = 'fixture-auth'
const now = Date.UTC(2026, 10, 18)
const validContext: UserContext = {
  userId: id, appVersion: '1.2.3', platform: 'darwin', arch: 'arm64', electronVersion: '42.0.0',
  externalUserId: 'do-not-send', hostIdentity: { username: 'do-not-send' } as UserContext['hostIdentity'],
}

function event(properties: Record<string, unknown> = {}): AnalyticsEvent {
  return { name: 'llm.invocation', timestamp: now, properties: {
    eventId: 'a'.repeat(64), v: 1, occurredAt: now, ...properties,
  } }
}

async function provider(options: Partial<ConstructorParameters<typeof TelemetryProvider>[0]> = {}) {
  const result = new TelemetryProvider({ endpoint: 'https://telemetry.test', apiKey: auth, ...options })
  await result.init('fixture-user')
  return result
}

beforeEach(() => {
  fetch.mockReset()
  fetch.mockImplementation(async () => new Response(null, { status: 204 }))
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('usage batch privacy boundary', () => {
  it.each([
    { apiKey: '' }, { apiKey: '   ' }, { endpoint: '' }, { endpoint: 'file:///tmp/telemetry' },
    { endpoint: 'https://user:password@telemetry.test' },
  ])('requires a configured HTTP(S) endpoint and suitable credentials: %o', async options => {
    const telemetry = await provider(options)
    expect(telemetry.usageBatchEnabled).toBe(false)
    expect(telemetry.prepareUsageBatch([event()], validContext)).toBeNull()
    expect(fetch).not.toHaveBeenCalled()
  })

  it('sends usage to the configured backend without a separate feature flag', async () => {
    const telemetry = await provider({ endpoint: 'http://127.0.0.1:4200/' })
    const prepared = telemetry.prepareUsageBatch([event()], validContext)
    expect(await prepared?.send(new AbortController().signal)).toBe('accepted')
    expect(fetch).toHaveBeenCalledWith('http://127.0.0.1:4200/v1/events', expect.objectContaining({
      headers: expect.objectContaining({ Authorization: `Bearer ${auth}` }), redirect: 'manual',
    }), { privateDiagnostics: false })
  })

  it('cannot use the ordinary tracking route even when the provider is enabled', async () => {
    const telemetry = await provider()
    const track = vi.fn()
    const service = Object.assign(Object.create(analytics), {
      _initialized: true, userContext: validContext, providers: [{ purposes: ['product', 'diagnostic'], track }],
    })
    for (const name of ['usage.fact', 'tool.usage_summary', 'llm.invocation', 'tool.call', 'mcp.connect']) {
      await service.track(name, { scene: 'runtime' })
      await service.trackDiagnostic(name, { scene: 'runtime' })
    }
    expect(track).not.toHaveBeenCalled()
    await telemetry.track(event(), validContext)
    await telemetry.destroy()
    expect(telemetry.queueLength).toBe(0)
    expect(fetch).not.toHaveBeenCalled()
  })

  it.each([validContext, { ...validContext, userId: 'server-01', runtimeMode: 'server' as const }])('uses the ordinary instance identity for $userId without attributing old facts to the current login', async context => {
    const telemetry = await provider()
    await telemetry.track({ name: 'session.start' }, context)
    await telemetry.destroy()
    await telemetry.prepareUsageBatch([event()], context)!.send(new AbortController().signal)
    const [ordinary, usage] = fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).context)
    expect(usage.userId).toBe(ordinary.userId)
    expect(usage.runtimeMode).toBe(ordinary.runtimeMode)
    expect(usage).not.toHaveProperty('externalUserId')
    expect(usage).not.toHaveProperty('hostIdentity')
  })

  it('ships only permitted scalar fields for each named event', async () => {
    const telemetry = await provider({ allowedSensitiveFields: ['modelName', 'inputTokens', 'responseModel', 'mcpId', 'prompt'] })
    const prepared = telemetry.prepareUsageBatch([event({
      content: 'do-not-send', context: { userId: 'do-not-send' }, apiKey: 'do-not-send', prompt: 'do-not-send',
      errorCode: 'arbitrary user text', skillId: 'not-allowed', modelName: 'gpt-fixture', inputTokens: 23,
      responseModel: 'sk-credential-string', mcpId: 'other-event', outputTokens: 4, inputQ: 'reported',
      outcome: 'succeeded', conversationId: 'do-not-send', kind: 'model_attempt', originInstanceId: id,
    }), { ...event(), name: 'usage.fact' }, event({ eventId: 'invalid' })], validContext)!
    expect(prepared).toMatchObject({ consumed: 3, skipped: 2 })
    expect(await prepared.send(new AbortController().signal)).toBe('accepted')
    const [url, request] = fetch.mock.calls[0]
    expect(url).toBe('https://telemetry.test/v1/events')
    expect(request).toMatchObject({ method: 'POST', headers: { Authorization: `Bearer ${auth}` }, redirect: 'manual' })
    expect(JSON.parse(String(request?.body))).toEqual({ sent_at: expect.any(Number), context: {
      userId: id, appVersion: '1.2.3', platform: 'darwin', arch: 'arm64',
    }, events: [{ name: 'llm.invocation', timestamp: now, properties: {
      ...event().properties, modelName: 'gpt-fixture', inputTokens: 23, inputQ: 'reported', outcome: 'succeeded',
    } }] })
  })

  it('uses the build allowlist for optional names and all aliases of team identifiers', () => {
    const context = { workKind: 'team', channel: 'internal', trigger: 'team_dispatch', initiator: 'system',
      team: { key: id }, app: { key: id }, epochId: id, runId: id, teamTaskId: id, taskName: 'Review plan' } as const
    const events = [
      usageFactEvent(materializeFact({ kind: 'activity_started', eventId: 'chat', context: { workKind: 'space_chat',
        channel: 'desktop', trigger: 'user_message', initiator: 'owner', conversationId: id, conversationName: 'New conversation' }, payload: { acceptedAt: now } }, now))!,
      usageFactEvent(materializeFact({ kind: 'team_task', eventId: 'task', activityId: id, context,
        payload: { teamTaskId: id, status: 'done', assigneeAppId: id } }, now))!,
      { ...event({ conversationName: '/private/path', conversationId: 'app-chat:raw:im:recipient' }), name: 'activity.started' },
    ]
    const wire = (...keys: string[]) => JSON.parse(encodeUsageBatch(events, validContext, new Set(keys), now).body!).events.map((e: AnalyticsEvent) => e.properties)
    const [chat, task] = wire()
    expect(chat.conversationId).toBe(id)
    expect(chat).not.toHaveProperty('conversationName')
    expect(task).toMatchObject({ epochId: id, teamTaskId: id, taskStatus: 'done' })
    for (const key of ['appId', 'runId', 'teamId', 'activityId', 'assigneeAppId', 'taskName']) expect(task).not.toHaveProperty(key)
    const allowed = wire('conversationName', 'taskName', 'teamId', 'appId', 'runId')
    expect(allowed[0].conversationName).toBe('New conversation')
    expect(allowed[1]).toMatchObject({ teamId: id, runId: id, activityId: id, appId: id, assigneeAppId: id, taskName: 'Review plan' })
    expect(allowed[2]).toEqual(event().properties)
    expect(usageFactEvent(materializeFact({ kind: 'activity_started', eventId: 'member', context, payload: { acceptedAt: now } }))).toBeNull()
    expect(usageFactEvent(materializeFact({ kind: 'activity_ended', eventId: 'member-end', context,
      payload: { executionId: id, outcome: 'succeeded', endedBy: 'completed' } }))).toBeNull()
  })

  it('keeps only runtime MCP changes in the ledger channel and gates server, tool and skill names independently', () => {
    const payload = { server: { key: 'private' }, status: 'connected' } as const
    expect(usageFactEvent(materializeFact({ kind: 'mcp_server_status', eventId: 'mcp-probe:1', payload }))).toBeNull()
    expect(usageFactEvent(materializeFact({ kind: 'mcp_server_status', eventId: 'test', payload,
      context: { workKind: 'connection_test', feature: 'mcp_test', channel: 'internal', trigger: 'system', initiator: 'system' } }))).toBeNull()
    const events = [usageFactEvent(materializeFact({ kind: 'mcp_server_status', eventId: 'runtime', payload }))!,
      usageFactEvent(materializeFact({ kind: 'tool_call', eventId: 'tool', toolCallId: 'external', activityId: id, payload: {
        tool: { key: 'mcp__private__query' }, toolKind: 'mcp', mcpServer: payload.server, ownership: 'user_configured', outcome: 'succeeded',
        requestedAt: now, startedAt: now, endedAt: now, excludedFromTotal: false } }))!,
      { ...event({ skillId: 'sample', skillOutcome: 'loaded' }), name: 'skill.load' }]
    const wire = (...keys: string[]) => JSON.parse(encodeUsageBatch(events, validContext, new Set(keys), now).body!).events.map((e: AnalyticsEvent) => e.properties)
    expect(JSON.stringify(wire())).not.toMatch(/private|query|sample|external/)
    expect(wire()[0]).toMatchObject({ scene: 'runtime', status: 'connected' })
    expect(wire('mcpToolName')[1]).toMatchObject({ mcpToolName: 'query', toolCallId: expect.stringMatching(/^[a-f\d]{64}$/) })
    expect(wire('mcpToolName')[1]).not.toHaveProperty('mcpId')
    expect(wire('mcpId')[0].mcpId).toBe('private')
    expect(wire('skillId')[2].skillId).toBe('sample')
  })

  it('permits only known vendor namespaces in opted-in model names, not paths, credentials or other names', () => {
    const examples = ['openai/gpt-4o', 'anthropic/claude-sonnet-4', '/tmp/model', 'Users/private', 'openai/../private', 'openai/sk-secret', 'openai/github_pat_canary', 'google/private/path']
    const events = examples.map(name => event({ modelName: name, responseModel: name, sourceName: name }))
    const wire = (allow: string[]) => JSON.parse(encodeUsageBatch(events, validContext, new Set(allow), now).body!).events.map((row: AnalyticsEvent) => row.properties)
    expect(wire(['modelName', 'responseModel', 'sourceName'])).toEqual(examples.map((name, index) => ({ ...event().properties, ...(index < 2 ? { modelName: name, responseModel: name } : {}) })))
    expect(wire([])).toEqual(examples.map(() => event().properties))
  })

  it('applies the byte budget to the exact JSON body after sanitization and caps event count', () => {
    const hugeUnknownValue = 'x'.repeat(USAGE_BATCH_BYTES)
    const unknown = encodeUsageBatch(Array.from({ length: 205 }, () => event({ message: hugeUnknownValue })), validContext, new Set(), now)
    expect(unknown.consumed).toBe(200)
    expect(Buffer.byteLength(unknown.body!)).toBeLessThan(USAGE_BATCH_BYTES)
    const text = '模型'.repeat(64)
    const names = ['modelName', 'responseModel', 'sourceName']
    const fields = { activityId: id, segmentId: id, conversationId: id, ...Object.fromEntries(names.map(name => [name, text])) }
    const batch = encodeUsageBatch(Array.from({ length: 200 }, () => event(fields)), validContext, new Set(names), now)
    expect(batch.consumed).toBeGreaterThan(0)
    expect(batch.consumed).toBeLessThan(200)
    expect(Buffer.byteLength(batch.body!)).toBeLessThanOrEqual(USAGE_BATCH_BYTES)
    expect(JSON.parse(batch.body!).events).toHaveLength(batch.consumed)
  })

  it.each([[503, 'retry'], [429, 'retry'], [403, 'rejected'], [307, 'rejected']] as const)('does not retry inside provider after HTTP %d', async (status, kind) => {
    const telemetry = await provider()
    fetch.mockResolvedValueOnce(new Response('do not log response', { status }))
    const prepared = telemetry.prepareUsageBatch([event()], validContext)!
    expect(await prepared.send(new AbortController().signal)).toEqual({ kind, status })
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('transforms external-ID natural keys to stable opaque upload IDs', () => {
    const fact = materializeFact({ kind: 'file_change', eventId: 'fc:generated:upstream-secret:1', payload: {
      fileKey: '/private/path', method: 'write', added: 2, removed: 1,
    } }, now)
    const mapped = usageFactEvent(fact)!
    expect(mapped).toEqual(usageFactEvent(fact))
    expect(mapped.properties?.eventId).toMatch(/^[a-f\d]{64}$/)
    expect(mapped.properties).toMatchObject({ linesAdded: 2, linesRemoved: 1, method: 'write' })
    expect(JSON.stringify(mapped)).not.toMatch(/upstream-secret|private\/path/)
    expect(usageFactEvent(materializeFact({ kind: 'activity_linked', eventId: 'local-only', payload: {
      conversationId: 'conversation', messageId: 'message',
    } }, now))).toBeNull()
  })
})

function uploaderFixture() {
  let time = now
  let enabled = true
  let idle = true
  let cursor = 0
  const rows = Array.from({ length: 3 }, (_, index) => ({
    seq: index + 1,
    fact: materializeFact({ kind: 'activity_started', eventId: `fact-${index + 1}`, payload: { acceptedAt: now } },
      index === 0 ? now - 8 * 86_400_000 : now),
  }))
  const read = vi.fn(() => ({ cursor, rows: rows.filter(row => row.seq > cursor) }))
  const checkpoint = vi.fn((_: unknown, seq: number, _skipped: number) => { cursor = seq })
  const send = vi.fn(async (_signal: AbortSignal): Promise<UsageTelemetrySendResult> => 'accepted')
  const prepareBatch = vi.fn((events: readonly AnalyticsEvent[]) => ({ consumed: Math.min(1, events.length), skipped: 0, send }))
  const uploader = createUsageTelemetryUploader({ read, checkpoint, prepareBatch, enabled: () => enabled, isIdle: () => idle, now: () => time })
  return { uploader, read, checkpoint, prepareBatch, send, get cursor() { return cursor },
    enable: (value: boolean) => { enabled = value }, setIdle: (value: boolean) => { idle = value }, step: (ms: number) => { time += ms } }
}

describe('durable ledger checkpoint adapter', () => {
  it('atomically advances cursor and skip count, and ignores an old connection after clear', () => {
    const readRows = vi.fn((cursor: number, limit: number) => [
      { seq: 1, kind: 'activity_linked', v: 1 }, { seq: 2, kind: 'activity_started', v: 1 },
    ].filter(row => row.seq > cursor).slice(0, limit))
    const metadata = new Map<string, string>()
    let inTransaction = false
    const open = { open: true, prepare: () => ({ all: readRows }), transaction: (fn: () => void) => () => {
      inTransaction = true
      try { fn() } finally { inTransaction = false }
    } }
    let current = open
    const db = {
      status: () => ({ recording: 'on' }), open: () => current, writable: true,
      getMeta: (key: string) => metadata.get(key) ?? null,
      setMeta: (key: string, value: number) => { expect(inTransaction).toBe(true); metadata.set(key, String(value)) },
    } as unknown as UsageDatabase
    vi.mocked(decodeFact).mockReturnValue(materializeFact({ kind: 'activity_started', eventId: 'event', payload: { acceptedAt: now } }, now))
    const ledger = usageTelemetryLedger(db)
    const page = ledger.read()!
    expect(readRows).toHaveBeenCalledWith(0, 200)
    expect(page.rows[0]).toEqual({ seq: 1, fact: null })
    expect(page.rows[1].fact?.kind).toBe('activity_started')
    ledger.checkpoint(page, 2, 1)
    expect(metadata.get('telemetry_cursor_seq')).toBe('2')
    expect(metadata.get('telemetry_skipped')).toBe('1')
    const afterRestart = usageTelemetryLedger(db)
    const oldPage = afterRestart.read()!
    expect(readRows).toHaveBeenLastCalledWith(2, 200)
    open.open = false
    current = { ...open, open: true }
    metadata.delete('telemetry_cursor_seq')
    metadata.delete('telemetry_skipped')
    afterRestart.checkpoint(oldPage, 3, 1)
    expect(metadata.has('telemetry_cursor_seq')).toBe(false)
    expect(metadata.has('telemetry_skipped')).toBe(false)
  })
})

describe('durable uploader scheduling', () => {
  it('does not start a timer or read when disabled; uses delayed start and checks idle again each batch', async () => {
    vi.useFakeTimers()
    const fixture = uploaderFixture()
    fixture.enable(false)
    fixture.uploader.start()
    await fixture.uploader.tick()
    expect(vi.getTimerCount()).toBe(0)
    expect(fixture.read).not.toHaveBeenCalled()
    fixture.enable(true)
    fixture.uploader.start()
    fixture.send.mockImplementationOnce(async () => { fixture.setIdle(false); return 'accepted' })
    await vi.advanceTimersByTimeAsync(5 * 60_000 - 1)
    expect(fixture.read).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(fixture.cursor).toBe(2)
    expect(fixture.checkpoint.mock.calls[0].slice(1)).toEqual([2, 1])
    expect(fixture.send).toHaveBeenCalledTimes(1)
    fixture.uploader.stop()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('retries the same IDs with backoff and advances only on acknowledgement', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const fixture = uploaderFixture()
    fixture.send.mockResolvedValueOnce({ kind: 'retry' }).mockResolvedValueOnce({ kind: 'retry', status: 429 })
    await fixture.uploader.tick()
    expect(fixture.cursor).toBe(0)
    fixture.step(59_999)
    await fixture.uploader.tick()
    expect(fixture.send).toHaveBeenCalledTimes(1)
    fixture.step(1)
    await fixture.uploader.tick()
    expect(fixture.send).toHaveBeenCalledTimes(2)
    expect(fixture.cursor).toBe(0)
    fixture.step(119_999)
    await fixture.uploader.tick()
    expect(fixture.send).toHaveBeenCalledTimes(2)
    fixture.step(1)
    await fixture.uploader.tick()
    expect(fixture.cursor).toBe(3)
    expect(fixture.send).toHaveBeenCalledTimes(4)
    expect(fixture.prepareBatch.mock.calls[0][0]).toEqual(fixture.prepareBatch.mock.calls[1][0])
    expect(fixture.prepareBatch.mock.calls[0][0]).toEqual(fixture.prepareBatch.mock.calls[2][0])
    expect(fixture.checkpoint.mock.calls.map(([, seq, skipped]) => [seq, skipped])).toEqual([[2, 1], [3, 0]])
  })

  it('fences late acknowledgement after clear and pauses after permanent rejection', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const fixture = uploaderFixture()
    let complete!: () => void
    fixture.send.mockImplementationOnce(() => new Promise(resolve => { complete = () => resolve('accepted') }))
    const running = fixture.uploader.tick()
    fixture.uploader.cancel()
    expect(fixture.send.mock.calls[0][0].aborted).toBe(true)
    complete()
    await running
    expect(fixture.checkpoint).not.toHaveBeenCalled()
    fixture.send.mockResolvedValueOnce({ kind: 'rejected', status: 403 })
    await fixture.uploader.tick()
    fixture.step(30 * 60_000)
    await fixture.uploader.tick()
    expect(fixture.cursor).toBe(0)
    expect(fixture.send).toHaveBeenCalledTimes(2)
  })
})
