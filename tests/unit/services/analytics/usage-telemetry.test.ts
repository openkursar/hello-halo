import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AnalyticsEvent, UserContext } from '../../../../src/main/services/analytics/types'
import { TelemetryProvider } from '../../../../src/main/services/analytics/providers/telemetry'
import { analytics } from '../../../../src/main/services/analytics/analytics.service'
import { verifyReceipt } from '../../../../src/main/services/analytics/providers/usage-receipt'
import { encodeUsageBatch, USAGE_BATCH_BYTES } from '../../../../src/main/services/analytics/providers/usage-batch'
import { usageFactEvent } from '../../../../src/main/services/usage/telemetry-events'
import { materializeFact } from '../../../../src/main/services/usage/facts'

vi.mock('../../../../src/main/services/proxy-fetch', () => ({ proxyFetch: vi.fn() }))
vi.mock('electron', () => ({ app: { getVersion: () => '1.2.3' } }))
vi.mock('@electron-toolkit/utils', () => ({ is: { dev: false } }))
vi.mock('../../../../src/main/foundation/config.service', () => ({ getConfig: vi.fn(), saveConfig: vi.fn() }))
vi.mock('../../../../src/main/foundation/product-config', () => ({ getTelemetryConfig: vi.fn() }))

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
    }), { privateDiagnostics: true })
  })

  it('cannot use the ordinary tracking route even when the provider is enabled', async () => {
    const telemetry = await provider()
    const track = vi.fn()
    const service = Object.assign(Object.create(analytics), {
      _initialized: true, userContext: validContext, providers: [{ purposes: ['product', 'diagnostic'], track }],
    })
    for (const name of ['usage.fact', 'usage.input_profile', 'tool.usage_summary', 'llm.invocation', 'tool.call', 'mcp.connect']) {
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
    await telemetry.prepareUsageBatch([event()], context)!.send(new AbortController().signal)
    await telemetry.destroy()
    expect(telemetry.prepareUsageBatch([event()], context)).toBeNull()
    const [usage, ordinary] = fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).context)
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

  it.each([true, false])('omits unknown line counts but preserves measured zero on file changes (reliable: %s)', reliable => {
    const events = [null, 0].map((count, index) => usageFactEvent(materializeFact({ kind: 'file_change', eventId: `fc:${index}`,
      payload: { fileKey: 'private-file-key', method: 'write', added: count, removed: count } }, now))!)
    const wire = encodeUsageBatch(events, validContext, new Set(), now, reliable)
    expect(wire.body).not.toContain('private-file-key')
    const { events: rows } = JSON.parse(wire.body!)
    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatchObject({ name: 'file.change', properties: { method: 'write' } })
    expect(rows[0].properties).not.toHaveProperty('linesAdded')
    expect(rows[0].properties).not.toHaveProperty('linesRemoved')
    expect(rows[1].properties).toMatchObject({ linesAdded: 0, linesRemoved: 0 })
  })

  it('keeps legacy tool, skill and file correlation at its original scope even with a broad field grant', () => {
    const link = { requestId: id, attempt: 2, dispatch: 3, toolCallId: 'private-call' }
    const events = [
      usageFactEvent(materializeFact({ ...link, kind: 'tool_call', eventId: 'tool', payload: {
        tool: { key: 'Read' }, toolKind: 'builtin', ownership: 'halo_builtin', outcome: 'succeeded',
        requestedAt: now, startedAt: now, endedAt: now, excludedFromTotal: false } }, now))!,
      usageFactEvent(materializeFact({ ...link, kind: 'skill_load', eventId: 'skill', payload: {
        skill: { key: 'space:fixture' }, scope: 'space', entryMode: 'agent_tool', outcome: 'loaded' } }, now))!,
      usageFactEvent(materializeFact({ ...link, kind: 'file_change', eventId: 'file', payload: {
        fileKey: 'private-file', method: 'write', added: 1, removed: 0 } }, now))!,
    ]
    function wire(reliable: boolean, fields: string[]) {
      const body = encodeUsageBatch(events, validContext, new Set(fields), now, reliable).body!
      expect(body).not.toMatch(/private-call|private-file/)
      const batch = JSON.parse(body)
      expect(batch.version).toBe(reliable ? 2 : undefined)
      return batch.events.map(({ properties }: AnalyticsEvent) => Object.fromEntries(
        Object.entries(properties!).filter(([key]) => Object.hasOwn(link, key))))
    }
    const toolCallId = expect.stringMatching(/^[a-f\d]{64}$/)
    const fields = ['requestId', 'toolCallId']
    expect(wire(false, fields)).toEqual([{ requestId: id, toolCallId }, { toolCallId }, { toolCallId }])
    expect(wire(true, [])).toEqual([{}, {}, {}])
    expect(wire(true, fields)).toEqual(events.map(() => ({ ...link, toolCallId })))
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

it('does not acknowledge a wrong batch, unknown key, stale revision, oversized reply or empty HTTP 200', async () => {
  const batch = { batchId: id, keys: [{ eventId: 'a', revision: 2 }], body: '{}' }
  const ok = (accepted: unknown) => JSON.stringify({ version: 2, batchId: id, accepted })
  for (const body of ['', '{}', ' '.repeat(50_000) + ok(batch.keys), ok(true), ok([{ eventId: 'a', revision: 1 }]),
    ok([{ eventId: 'b', revision: 2 }]), JSON.stringify({ version: 2, batchId: 'old', accepted: batch.keys })]) {
    expect(await verifyReceipt(new Response(body), batch, 'items', new AbortController().signal)).toMatchObject({ kind: 'retry' })
  }
  const limited = new Response(null, { status: 429, headers: { 'Retry-After': '190' } })
  expect(await verifyReceipt(limited, batch, 'atomic', new AbortController().signal)).toMatchObject({ kind: 'retry', retryAfterMs: 190000 })
})

it('cannot opt into a reliable channel just by configuring credentials or permissions', async () => {
  const legacy = await provider({ allowedSensitiveFields: ['usageEvents', 'instanceId', 'inputCategories'] })
  expect(legacy.activateUsage({ ...validContext, userId: 'fixture-user' })?.grant.ack).toBe('legacy')
  const target = 'https://telemetry.test'
  const delivery = { target, idempotent: true, ack: 'items', version: 2 } as const
  const allowedSensitiveFields = ['usageEvents', 'instanceId']
  for (const config of [{ usageDelivery: false as const, allowedSensitiveFields }, { usageDelivery: delivery },
    { usageDelivery: { ...delivery, target: 'https://other.test' }, allowedSensitiveFields }]) {
    expect((await provider(config)).usageBatchEnabled).toBe(false)
  }
  expect(fetch).not.toHaveBeenCalled()
})
