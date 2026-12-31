import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TelemetryProvider } from '../../../../src/main/services/analytics/providers/telemetry'
import type { UsageChannel } from '../../../../src/main/services/analytics/usage'
import { createUsageDatabase } from '../../../../src/main/services/usage/ledger/database'
import { materializeFact, type UsageFact } from '../../../../src/main/services/usage/facts'
import { normalizeUsage } from '../../../../src/main/services/usage/metrics'
import { createUsageCollector } from '../../../../src/main/services/usage/collector'
import { createUsageTelemetryUploader } from '../../../../src/main/services/usage/telemetry'
import { usageTelemetryLedger } from '../../../../src/main/services/usage/telemetry-ledger'
import { createUsageDetails } from '../../../../src/main/services/usage/query/detail'
import { createUsageQueries } from '../../../../src/main/services/usage/query/read'
import type { UsageInputProfile } from '../../../../src/shared/types/usage'

vi.mock('electron', () => ({ app: { getVersion: () => '1.0.0' } }))
vi.mock('@electron-toolkit/utils', () => ({ is: { dev: false } }))
vi.mock('../../../../src/main/foundation/config.service', () => ({ getConfig: vi.fn() }))
vi.mock('../../../../src/main/services/proxy-fetch', () => ({ proxyFetch: (url: string, init: RequestInit) => {
  if (new URL(url).hostname !== '127.0.0.1') throw new Error('Loopback only')
  return fetch(url, init)
} }))

const start = Date.UTC(2026, 9, 12, 12)
const ref = 's_' + 'b'.repeat(24)
const activityId = randomUUID()
const segmentId = randomUUID()
const teamId = randomUUID()
const appId = randomUUID()
const epochId = randomUUID()
const sentinel = 'Synthetic delegated text'
const task = { activityId, segmentId, context: { workKind: 'team', app: { key: appId }, epochId, team: { key: teamId, name: sentinel },
  conversationId: 'not-an-id:recipient-sentinel', trigger: 'team_dispatch', channel: 'internal', initiator: 'system' } } as const
const basic = ['usageEvents', 'instanceId', 'requestId', 'inputTokens', 'outputTokens', 'totalTokens', 'providerTotalTokens', 'modelName']
const detailed = [...basic, 'inputCategories', 'inputSources', 'appId', 'teamId', 'epochId', 'segmentId', 'activityId', 'runId', 'teamName']
const cleanup: (() => Promise<void> | void)[] = []

afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

function direct(requestId: string, n: number, inputProfile?: UsageInputProfile) {
  return materializeFact({ kind: 'model_attempt', ...task, requestId, attempt: 1, eventId: `ma:${requestId}#1`,
    payload: { authority: 'sdk', route: 'direct', model: { key: 'demo' }, engine: 'halo', purpose: 'main',
      startedAt: start - 12, endedAt: start, firstTokenAt: start - 6, outcome: 'succeeded',
      usage: normalizeUsage({ input: n, output: 0, total: n }), inputProfile } }, start)
}

function dispatch(requestId: string, ordinal = 1) {
  return materializeFact({ kind: 'model_dispatch', requestId, attempt: 1, dispatch: ordinal,
    eventId: `md:${requestId}#1#${ordinal}`, payload: { authority: 'router', route: 'routed', requestIdSource: 'sdk_header',
      model: { key: `actual-${ordinal}` }, startedAt: start - 10, firstTokenAt: null, endedAt: start,
      outcome: ordinal === 1 ? 'failed' : 'succeeded', usage: normalizeUsage({ input: ordinal === 1 ? 10 : 90 }) } }, start)
}

function mirror(requestId: string) {
  const sdk = direct(requestId, 90)
  sdk.payload.route = 'routed'
  sdk.payload.purpose = 'compaction'
  return sdk
}

function taskFacts(): UsageFact[] {
  const producerId = randomUUID()
  return [direct(producerId, 100), materializeFact({ kind: 'tool_call', ...task, eventId: 'tool:synthetic', requestId: producerId, attempt: 1,
    toolCallId: 'tool-input-sentinel', payload: { toolKind: 'mcp', tool: { key: 'mcp__fixture__snapshot' }, mcpServer: { key: 'fixture' },
      sourceRef: ref, resultTokens: 10000, requestedAt: start, startedAt: start, endedAt: start, excludedFromTotal: false,
      ownership: 'user_configured', outcome: 'succeeded' } }, start),
  ...[10000, 10000, 2000].map((n, i) => direct(randomUUID(), n, { version: 1, basis: 'openai', estimatorVersion: 1,
    coverage: 'complete', categories: [['mcp_result', n]], sources: [['mcp_result', ref, n, i === 1 ? n : 0, i === 1 ? 0 : n, 0]], flags: [] }))]
}

type WireEvent = { name: string; properties: Record<string, any> }
type Frame = { batchId: string; version: number; context: { userId: string }; events: WireEvent[] }
async function receiver(ack: 'atomic' | 'items' = 'atomic') {
  const frames: Frame[] = []
  const values = new Map<string, WireEvent>()
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const frame: Frame = JSON.parse(Buffer.concat(chunks).toString())
    frames.push(frame)
    const saved = ack === 'items' && frames.length === 1 ? frame.events.filter((_, index) => index !== 1) : frame.events
    for (const event of saved) {
      const key = `${frame.context.userId}:${event.properties.eventId}`
      if ((values.get(key)?.properties.revision ?? 0) < event.properties.revision) values.set(key, event)
    }
    const accepted = ack === 'atomic' ? true : saved.map(({ properties }) => ({ eventId: properties.eventId, revision: properties.revision }))
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ version: 2, batchId: frame.batchId, accepted }))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  cleanup.push(() => new Promise<void>(resolve => server.close(() => resolve())))
  return { target: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, frames, values }
}

async function channelFor(target: string, fields: string[], revisions = true, ack: 'atomic' | 'items' = 'atomic') {
  const provider = new TelemetryProvider({ endpoint: target, apiKey: 'fixture', allowedSensitiveFields: fields,
    usageDelivery: { target, version: 2, ack, revisions, idempotent: true } })
  const userId = randomUUID()
  await provider.init(userId)
  cleanup.push(() => provider.destroy())
  return provider.activateUsage({ userId, appVersion: '1.0.0', platform: 'darwin', arch: 'arm64', electronVersion: '1.0.0', externalUserId: sentinel })
}

function fixture(channel: UsageChannel | null) {
  let now = start
  const ledger = createUsageDatabase(':memory:', () => now)
  const transport = usageTelemetryLedger(ledger, () => now)
  const uploader = createUsageTelemetryUploader({ ...transport, channel: () => channel, paused: () => false, now: () => now, random: () => 0 })
  cleanup.push(() => { uploader.stop(); ledger.close(true) })
  function append(...facts: UsageFact[]) {
    const result = ledger.append(facts.map(fact => ({ ...fact, telemetry: uploader.capture() })))
    expect(result.inserted).toBe(facts.length)
    uploader.committed()
  }
  return { append, ledger, transport, uploader, advance(ms: number) { now += ms }, change(next: UsageChannel | null) { channel = next },
    status: () => ledger.status().delivery, reads: createUsageQueries(ledger, () => now) }
}

const query = { period: 'week', timezone: 'UTC', offset: 0, teamIds: [teamId] } as const

describe('usage receiver contract', () => {
  it.each(['space_chat', 'human_chat', 'automation', 'team'] as const)('checks each delegated %s ancestor against its own run grant', async workKind => {
    const remote = await receiver()
    const root = randomUUID(), parent = randomUUID(), child = randomUUID()
    const run = workKind === 'team' || workKind === 'automation'
    for (const grant of [false, true]) {
      const channel = await channelFor(remote.target, [...basic, 'activityId', 'parentActivityId', 'rootActivityId', ...(grant ? ['runId'] : [])])
      const { append, uploader } = fixture(channel)
      const { observer } = createUsageCollector(fact => append(fact), () => start)
      function open(key: string, parentKey?: string) {
        const context = { ...task.context, conversationId: key, workKind: parentKey ? 'team' : workKind,
          runId: parentKey || run ? key : undefined, ...(parentKey && observer.captureDelegation!(parentKey)) }
        observer.opened({ key, kind: 'session', engine: 'halo', routed: false, context: { context, executionId: randomUUID() } })
        observer.frame(key, { type: 'system', subtype: 'init' })
      }
      open(root); open(parent, root); open(child, parent)
      const expected = observer.captureDelegation!(root)!.parentActivityId
      observer.ended(child, 'closed')
      await uploader.tick()
      const props = remote.frames.at(-1)!.events.find(event => event.name === 'activity.segment.ended')!.properties
      expect(props.activityId).toBe(grant ? child : undefined)
      expect(props.parentActivityId).toBe(grant ? parent : undefined)
      expect(props.rootActivityId).toBe(grant || !run ? expected : undefined)
      if (workKind === 'automation') expect(expected).toBe(`run:${root}`)
      expect(JSON.stringify(props)).not.toContain('IsRun')
    }
  })

  it('links each file to its tool across reused native IDs, preserving only permitted skill measurements and known gaps', async () => {
    const remote = await receiver()
    for (const sources of [false, true]) {
      const channel = await channelFor(remote.target, [...basic, 'inputCategories', 'toolCallId', ...(sources ? ['inputSources'] : [])])
      const { append, uploader, ledger } = fixture(channel)
      const { observer } = createUsageCollector(fact => append(fact), () => start)
      observer.opened({ key: 'session', engine: 'halo', kind: 'session', routed: false, context: { context: task.context } })
      const frame = (subtype: string, fields: object) => observer.frame('session', { type: 'system', subtype, v: 1, ...fields })
      frame('init', { usage_dropped: 2 })
      const request = randomUUID()
      for (const [i, id] of [request, request, randomUUID()].entries()) {
        const call = { tool_use_id: 'reused', request_id: id, attempt: i === 1 ? 2 : 1 }
        const file = { ...call, method: 'edit', path: `/private-file/${i}`, added: 1, removed: 0 }
        frame('file_change', file)
        frame('tool_outcome', { ...call, tool_name: 'Edit', outcome: 'succeeded' })
      }
      frame('skill_load', { name: 'test', scope: 'space', source_ref: -1, result_tokens: 93, outcome: 'loaded', entry_mode: 'user_command' })
      frame('request_attempt', { request_id: randomUUID(), attempt: 1, input_profile: { version: 99 }, outcome: 'failed' })
      const file = ledger.open().prepare("SELECT COUNT(*) AS n FROM fact WHERE kind='file_change'").get()
      expect(file).toEqual({ n: 3 })
      await uploader.tick()
      const events = remote.frames.at(-1)!.events
      const select = (name: string) => events.filter(event => event.name === name).map(event => event.properties)
      const ids = select('file.change').map(row => row.toolCallId)
      expect(new Set(ids).size).toBe(3)
      expect(ids).toEqual(select('tool.call').map(row => row.toolCallId))
      expect(select('usage.recording_gap').map(row => row.gapReason)).toEqual(['sdk_overflow', 'unsupported_input_profile'])
      expect(select('skill.load')[0].resultTokens).toBe(sources ? 93 : undefined)
      expect(JSON.stringify(events)).not.toMatch(/private-file|reused/)
    }
  })

  it('stops waking the writer on replacement or a final ACK without losing new commits or cancelled reads', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const channel = (await channelFor('http://127.0.0.1:1', basic))!
    const { transport, append } = fixture(channel)
    append(direct(randomUUID(), 1))
    const read = vi.fn(async () => transport.read(channel.grant))
    const uploader = createUsageTelemetryUploader({ channel: () => channel, paused: () => false, read, checkpoint: transport.checkpoint, random: () => 0.5 })
    cleanup.push(uploader.stop)
    const minute = 60_000
    uploader.capture(); uploader.committed(); uploader.cancel(); uploader.reset()
    await vi.advanceTimersByTimeAsync(5 * minute)
    expect(read).not.toHaveBeenCalled()
    let reject!: () => void
    read.mockImplementationOnce(() => new Promise((_, fail) => { reject = () => fail(new Error('old ledger')) }))
    uploader.capture()
    await vi.advanceTimersByTimeAsync(minute)
    uploader.reset(); reject()
    await vi.advanceTimersByTimeAsync(5 * minute)
    expect(read).toHaveBeenCalledTimes(1)
    channel.send = async () => { uploader.committed(); return 'accepted' }
    uploader.capture(); uploader.cancel()
    await vi.advanceTimersByTimeAsync(2 * minute)
    expect(read).toHaveBeenCalledTimes(3)
    channel.send = async () => 'accepted'
    append(direct(randomUUID(), 2)); uploader.committed()
    await vi.advanceTimersByTimeAsync(5 * minute)
    expect(read).toHaveBeenCalledTimes(4)
  })

  it('checks all four permission levels against the same local source and replays two isolated installations', async () => {
    const remote = await receiver()
    const facts = taskFacts()
    for (const [i, allowed] of [[], basic, [...basic, 'inputCategories'], detailed, detailed].entries()) {
      const channel = await channelFor(remote.target, allowed)
      const { append, ledger, uploader, reads, transport } = fixture(channel)
      append(...facts)
      const scope = { ...query, teamIds: [teamId] }
      const local = createUsageDetails(ledger, reads).sources(scope)
      expect(local.rows[0]).toMatchObject({ key: ref, produced: 10000, carried: 22000, repeated: 10000, first: 12000, unknown: 0 })
      if (!channel) {
        await uploader.tick()
        expect(remote.frames).toHaveLength(0)
        expect(ledger.status().delivery).toBeUndefined()
        continue
      }
      const page = transport.read(channel.grant)!
      await uploader.tick()
      const frame = remote.frames.at(-1)!
      expect(frame.version).toBe(2)
      expect(frame.context.userId).toBe(channel.grant.context.userId)
      expect(JSON.stringify(frame)).not.toMatch(/Synthetic delegated text|recipient-sentinel|tool-input-sentinel|fixture__snapshot/)
      const models = frame.events.filter(e => e.name === 'llm.invocation')
      expect(models.reduce((sum, e) => sum + e.properties.totalTokens, 0)).toBe(reads.summary(scope).tokens.total)
      expect(models[0].properties).toMatchObject({ outputTokens: 0, outputQ: 'reported', totalTokens: 100 })
      const profiles = frame.events.filter(e => e.name === 'usage.input_profile').map(e => e.properties.inputProfile)
      expect(profiles).toHaveLength(i === 1 ? 0 : 3)
      if (i < 3) {
        expect(JSON.stringify(frame)).not.toContain(ref)
        expect(JSON.stringify(frame)).not.toContain(teamId)
        expect(JSON.stringify(frame)).not.toContain('resultTokens')
        if (i === 2) expect(profiles[0]).toMatchObject({ categories: [['mcp_result', 10000]], sourcesRestricted: true })
      } else {
        expect(frame.events.every(e => e.properties.teamId === teamId && e.properties.appId === appId && e.properties.epochId === epochId)).toBe(true)
        const tool = frame.events.find(e => e.name === 'tool.call')!.properties
        expect(tool.sourceRef).toBe(ref)
        expect(tool.resultTokens).toBe(local.rows[0].produced)
        expect(profiles.reduce((sum, p) => sum + p.sources[0][2], 0)).toBe(local.rows[0].carried)
        expect(profiles.reduce((sum, p) => sum + p.sources[0][3], 0)).toBe(local.rows[0].repeated)
        const before = remote.values.size
        expect(await channel.send(page.batch!, new AbortController().signal)).toBe('accepted')
        expect(remote.values.size).toBe(before)
      }
    }
    expect(remote.values.size).toBe(5 + 8 + 8 + 8)
  })

  it.each([true, false])('settles independently and applies late SDK context only as a revision (supported: %s)', async revisions => {
    const remote = await receiver()
    const channel = await channelFor(remote.target, detailed, revisions)
    const { append, uploader, advance, status, reads } = fixture(channel)
    const request = randomUUID()
    append(dispatch(request), dispatch(request, 2), direct(randomUUID(), 5))
    await uploader.tick()
    expect(remote.frames[0].events.map(e => e.properties.totalTokens)).toEqual([5])
    advance(120_000)
    await uploader.tick()
    expect(remote.frames[1].events.map(e => e.properties.totalTokens)).toEqual([10, 90])
    append(mirror(request))
    await uploader.tick()
    expect(reads.summary({ ...query, teamIds: [teamId] }).tokens.total).toBe(105)
    expect(remote.values.size).toBe(3)
    expect([...remote.values.values()].reduce((sum, e) => sum + e.properties.totalTokens, 0)).toBe(105)
    if (revisions) {
      const changed = remote.frames[2].events
      expect(changed).toHaveLength(2)
      expect(changed[0].properties).toMatchObject({ revision: 2, activityId, purpose: 'compaction', requestId: request, inputTokens: 10 })
      expect(changed[1].properties).toMatchObject({ revision: 2, activityId, purpose: 'compaction', requestId: request, inputTokens: 90 })
    } else {
      expect(remote.frames).toHaveLength(2)
      expect(status()?.late).toBe(2)
    }
  })

  it('keeps sending while the producer stays busy, bounds work per tick and yields between pages', async () => {
    const channel = (await channelFor('http://127.0.0.1:1', basic))!
    const { append, uploader, status, advance } = fixture(channel)
    const sizes: number[] = []
    let inFlight = false
    channel.send = async batch => {
      expect(inFlight).toBe(false)
      inFlight = true
      expect(Buffer.byteLength(batch.body)).toBeLessThanOrEqual(256 * 1024)
      expect(JSON.stringify(batch)).not.toContain(sentinel)
      sizes.push(batch.keys.length)
      append(direct(randomUUID(), 1))
      await uploader.tick()
      inFlight = false
      return 'accepted'
    }
    for (let i = 0; i < 12; i++) append(...Array.from({ length: 200 }, () => direct(randomUUID(), 1)))
    advance(60_000)
    await uploader.tick()
    expect(sizes).toHaveLength(10)
    expect(Math.max(...sizes)).toBeLessThanOrEqual(200)
    expect(status()?.pending).toBeGreaterThan(400)
    expect(status()?.oldestAt).toBe(start)
    advance(60_000)
    await uploader.tick()
    expect(status()?.pending).toBe(1)
    expect(status()?.accepted).toBe(2400 + sizes.length - 1)
  })

  it('delays the first tick, holds a single slow batch, fences cancellation and expires outstanding work', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const channel = (await channelFor('http://127.0.0.1:1', basic))!
    const { append, change, uploader, advance, status } = fixture(null)
    uploader.start()
    expect(vi.getTimerCount()).toBe(0)
    change(channel)
    let resolve!: () => void
    const send = vi.fn((_batch, _signal) => new Promise<'accepted'>(done => { resolve = () => done('accepted') }))
    channel.send = send
    append(direct(randomUUID(), 1))
    await vi.advanceTimersByTimeAsync(29_999)
    expect(send).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(send).toHaveBeenCalledTimes(1)
    await uploader.tick()
    expect(send).toHaveBeenCalledTimes(1)
    uploader.cancel()
    expect(send.mock.calls[0][1].aborted).toBe(true)
    resolve()
    await vi.advanceTimersByTimeAsync(1)
    expect(status()).toMatchObject({ pending: 1, accepted: 0 })
    advance(7 * 86_400_000 + 1)
    await uploader.tick()
    expect(status()).toMatchObject({ expired: 1, pending: 0, accepted: 0 })
    expect(send).toHaveBeenCalledTimes(1)
    uploader.stop()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('honors Retry-After, backs off offline and on server errors, pauses after rejection and resumes on a fresh grant', async () => {
    const channel = (await channelFor('http://127.0.0.1:1', basic))!
    const { append, uploader, advance, status, change } = fixture(channel)
    const sent: string[] = []
    const results = [{ kind: 'retry', status: 429, retryAfterMs: 190_000 }, { kind: 'retry' },
      { kind: 'retry', status: 503 }, { kind: 'rejected', status: 403 }] as const
    channel.send = async batch => { sent.push(batch.keys[0].eventId); return results[sent.length - 1] }
    append(direct(randomUUID(), 1))
    for (const [i, delay] of [190_000, 120_000, 240_000, 1_800_000].entries()) {
      await uploader.tick()
      advance(delay - 1)
      await uploader.tick()
      expect(sent).toHaveLength(i + 1)
      advance(1)
    }
    await uploader.tick()
    expect(sent).toHaveLength(4)
    expect(new Set(sent).size).toBe(1)
    expect(status()).toMatchObject({ pending: 1, accepted: 0 })
    const next = (await channelFor('http://127.0.0.1:1', basic))!
    next.send = async () => 'accepted'
    change(next)
    append(direct(randomUUID(), 2))
    await uploader.tick()
    expect(status()).toMatchObject({ pending: 0, accepted: 1, restricted: 1 })
  })

  it('discards receipts from a replaced ledger, and a correction arriving while an earlier batch is in flight survives its ACK', async () => {
    const channel = (await channelFor('http://127.0.0.1:1', detailed))!
    const { append, ledger, transport, advance, status } = fixture(channel)
    const request = randomUUID()
    append(dispatch(request))
    advance(120_000)
    const page = transport.read(channel.grant)!
    const ack = { ...page.receipt, through: page.tickets[0], accepted: 1 }
    transport.checkpoint({ ...ack, ledgerId: randomUUID() })
    expect(status()?.accepted).toBe(0)
    append(mirror(request))
    transport.checkpoint(ack)
    const next = usageTelemetryLedger(ledger, () => start + 120_000).read(channel.grant)!
    expect(next.tickets[0]).toBeGreaterThan(ack.through)
    expect(next.batch?.keys[0]).toEqual({ ...page.batch!.keys[0], revision: 2 })
  })

  it('handles a partial HTTP 200, missing middle item and idempotent redelivery of the tail', async () => {
    const remote = await receiver('items')
    const channel = await channelFor(remote.target, detailed, true, 'items')
    const { append, advance, uploader, status } = fixture(channel)
    append(...[1, 2, 3].map(n => direct(randomUUID(), n)))
    await uploader.tick()
    expect(status()).toMatchObject({ accepted: 1, pending: 2 })
    expect(remote.values.size).toBe(2)
    advance(59_999)
    await uploader.tick()
    expect(remote.frames).toHaveLength(1)
    advance(1)
    await uploader.tick()
    expect(remote.frames[1].events.map(e => e.properties.totalTokens)).toEqual([2, 3])
    expect(remote.values.size).toBe(3)
    expect(status()).toMatchObject({ accepted: 3, pending: 0 })
  })

  it('keeps a writer restart retryable but never revives old permission after disabling and restarting the host', async () => {
    const target = 'http://127.0.0.1:1'
    const directory = mkdtempSync(join(tmpdir(), 'usage-delivery-'))
    const path = join(directory, 'synthetic.db')
    const provider = new TelemetryProvider({ endpoint: target, apiKey: 'fixture', allowedSensitiveFields: basic,
      usageDelivery: { target, version: 2, ack: 'atomic', revisions: true, idempotent: true } })
    const context = { userId: randomUUID(), platform: 'darwin' as const, arch: 'arm64', appVersion: '1.0.0', electronVersion: '1.0.0' }
    await provider.init(context.userId)
    const first = provider.activateUsage(context)!
    let ledger = createUsageDatabase(path, () => start)
    cleanup.push(() => { ledger.close(true); rmSync(directory, { recursive: true, force: true }) })
    ledger.append([{ ...direct(randomUUID(), 1), telemetry: first.grant.stamp }])
    const original = usageTelemetryLedger(ledger, () => start).read(first.grant)!
    ledger.close(true)
    ledger = createUsageDatabase(path, () => start)
    const replay = usageTelemetryLedger(ledger, () => start).read(first.grant)!
    expect(replay.tickets).toEqual(original.tickets)
    expect(replay.batch!.keys).toEqual(original.batch!.keys)
    await provider.destroy()
    expect(first.signal.aborted).toBe(true)
    expect(await first.send(original.batch!, new AbortController().signal)).toBe('cancelled')
    ledger.append([direct(randomUUID(), 2)])
    ledger.close(true)
    ledger = createUsageDatabase(path, () => start)
    await provider.init(context.userId)
    const next = provider.activateUsage(context)!
    expect(next.grant.stamp.generation).not.toBe(first.grant.stamp.generation)
    ledger.append([{ ...direct(randomUUID(), 3), telemetry: next.grant.stamp }])
    const result = usageTelemetryLedger(ledger, () => start).read(next.grant)!
    expect(JSON.parse(result.batch!.body).events.map((e: WireEvent) => e.properties.inputTokens)).toEqual([3])
    expect(ledger.status().delivery?.restricted).toBe(1)
    await provider.destroy()
  })

  it('does not replay an ambiguous legacy request to a receiver without a deduplication contract', async () => {
    const target = 'http://127.0.0.1:1'
    const provider = new TelemetryProvider({ endpoint: target, apiKey: 'fixture', allowedSensitiveFields: detailed })
    const userId = randomUUID()
    await provider.init(userId)
    const channel = provider.activateUsage({ userId, platform: 'darwin', arch: 'arm64', appVersion: '1.0.0', electronVersion: '1.0.0' })!
    const { append, uploader, status, advance } = fixture(channel)
    const payloads: string[] = []
    channel.send = async batch => { payloads.push(batch.body); return { kind: 'retry' } }
    append(...taskFacts())
    await uploader.tick()
    advance(10 * 60_000)
    await uploader.tick()
    expect(payloads).toHaveLength(1)
    expect(payloads[0]).not.toMatch(/inputProfile|resultTokens|sourceRef|revision|batchId/)
    expect(status()).toMatchObject({ pending: 0, accepted: 0, invalid: 5 })
    await provider.destroy()
  })

  it('withholds an unmatched routed SDK mirror and never borrows evidence across A → B → A', async () => {
    const remote = await receiver()
    const first = await channelFor(remote.target, detailed)
    const { append, change, advance, uploader, status } = fixture(null)
    const request = randomUUID()
    append(mirror(request))
    change(first)
    append(direct(randomUUID(), 111))
    change(await channelFor(`${remote.target}/other`, detailed))
    append(direct(randomUUID(), 222))
    change(null)
    append(direct(randomUUID(), 333))
    change(await channelFor(remote.target, detailed))
    append(dispatch(request), mirror(randomUUID()))
    advance(120_000)
    await uploader.tick()
    expect(remote.frames).toHaveLength(1)
    expect(remote.frames[0].events).toHaveLength(1)
    const only = remote.frames[0].events[0].properties
    expect(only.inputTokens).toBe(10)
    expect(only).not.toHaveProperty('purpose')
    expect(only).not.toHaveProperty('activityId')
    expect(status()).toMatchObject({ restricted: 2, pending: 0 })
  })
})
