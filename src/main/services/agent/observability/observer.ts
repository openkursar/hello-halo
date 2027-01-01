/**
 * Observability — turn observer.
 *
 * Converts the normalized CC-frame stream of ONE turn into the normalized
 * trace model (model.ts) and hands it to the exporter. This module is
 * engine-agnostic by construction: every engine adapter already translates
 * its native protocol into the CC frame shape before the stream processor
 * runs, so a new engine needs NO code here — the frame contract is the
 * integration surface.
 *
 * Hook points (wired in stream-processor.ts and apps/runtime/execute.ts):
 *   onFrame    — every raw SDK message of the turn, including drain frames
 *   onTurnEnd  — the turn's result summary
 *
 * Envelope semantics worth knowing (locked by replay tests):
 * - One envelope per API response (cc, halo): the envelope upgrades the
 *   stream-event-built generation (final usage, missing output) and never
 *   closes it — some engines emit several envelopes per message id.
 * - One envelope per completed block (codex reuses one message id, dsh mints
 *   a fresh id each): while a generation is open, an unknown id continues it
 *   instead of synthesizing a phantom generation per block.
 *
 * The observer never throws and never blocks the stream: export is fire-and-
 * forget with all failures logged and retried by the exporter.
 */

import { randomUUID } from 'node:crypto'
import { isAppChatKey, parseAppChatKey, parseTeamSessionKey } from '../../../../shared/apps/im-keys'
import type { EngineId } from '../../../../shared/types/engine'
import type { NormalizedGeneration, NormalizedToolCall, NormalizedTrace, NormalizedUsage } from './model'
import {
  extractRealAssistantUsage,
  extractStreamDeltaUsage,
  isSyntheticAssistantMessage,
  mergeCallUsage,
} from '../context-usage'
import type { SingleCallUsage } from '../types'
import { getExporter, discardScopeQueue } from './exporter'
import { acquireScopeEpoch, releaseScopeEpoch, getScopeEpoch } from './scope-epoch'
import { resolveObservability } from './observability-settings'
import { transportErrorCategory } from './queued-exporter'
import { getEngineAvailability } from '../engine-availability'

export interface TurnContext {
  spaceId: string
  conversationId: string
  engineId?: EngineId
  /** The user-configured display model (fallback when a frame names no model). */
  displayModel: string
  /** Set for legacy callers that own the full send lifecycle; consumer-sent turns leave it undefined. */
  messageContent?: string
  /** Explicit owning app for surfaces whose conversation id carries no app-chat key (automation runs). */
  appId?: string
  /** Explicit channel override (e.g. 'automation'); defaults to the conversation-key derivation. */
  channel?: string
}

/** Minimal end-of-turn shape — deliberately NOT imported from stream-processor (that would be a cycle). */
export interface TurnEndInfo {
  finalContent: string
  wasAborted?: boolean
  isInterrupted?: boolean
  /** A genuine failure thought (rate limit, provider error) — not an intentional stop. */
  hasErrorThought?: boolean
  endedQuietly?: boolean
}

export interface TurnObserver {
  onFrame(msg: unknown): void
  onTurnEnd(info: TurnEndInfo): void
}

/**
 * Derive the telemetry `source` / `appId` / `channel` for a conversation id.
 * Moved here from stream-processor so the observer and the analytics events
 * share one derivation. Digital-human traffic rides virtual conversationIds
 * under the `app-chat:` namespace; channel-qualified sessions (IM, HTTP,
 * native multi-session) carry four more segments, so the appId must be parsed
 * rather than sliced off the prefix.
 */
export function deriveAnalyticsSource(
  conversationId: string
): { source: 'agent' | 'app-chat'; appId?: string; channel?: string } {
  if (!isAppChatKey(conversationId)) {
    return { source: 'agent' }
  }
  const parsed = parseAppChatKey(conversationId)
  if (parsed) {
    return { source: 'app-chat', appId: parsed.appId, channel: parsed.channel }
  }
  // Native default session: "app-chat:{appId}", no channel qualifier.
  return { source: 'app-chat', appId: conversationId.slice('app-chat:'.length), channel: 'native' }
}

/**
 * Export-only scope derivation for observability (never used by existing
 * analytics): team session keys resolve the owning digital human and 'team'
 * channel for Langfuse export, while deriveAnalyticsSource above keeps its
 * exact pre-existing grouping for analytics regardless of export on/off.
 */
export function deriveObservabilityScope(conversationId: string): { appId?: string; channel?: string } {
  if (isAppChatKey(conversationId)) {
    const team = parseTeamSessionKey(conversationId)
    if (team) return { appId: team.appId, channel: 'team' }
  }
  const { appId, channel } = deriveAnalyticsSource(conversationId)
  return { ...(appId ? { appId } : {}), ...(channel ? { channel } : {}) }
}

// ---------------------------------------------------------------------------
// No-op observer — the hot path when observability is off. Shared instance,
// frozen so a careless write fails loudly in tests instead of corrupting turns.
// ---------------------------------------------------------------------------

const NOOP_OBSERVER: TurnObserver = Object.freeze({
  onFrame: () => undefined,
  onTurnEnd: () => undefined,
})

export function createTurnObserver(ctx: TurnContext): TurnObserver {
  const derived = deriveObservabilityScope(ctx.conversationId)
  const appId = ctx.appId ?? derived.appId
  const scopeKey = appId ?? 'global'
  const resolved = resolveObservability(appId)
  if (!resolved.enabled) {
    // A scope turning off invalidates its own queued retries even though
    // disabled turns never call getExporter (independent scopes keep theirs).
    discardScopeQueue(scopeKey)
    return NOOP_OBSERVER
  }
  return new RecordingObserver(ctx, appId, scopeKey, resolved)
}

// ---------------------------------------------------------------------------
// Recording observer
// ---------------------------------------------------------------------------

type AnyRecord = Record<string, any>

function asRecord(value: unknown): AnyRecord | null {
  return value && typeof value === 'object' ? value as AnyRecord : null
}

function firstLine(text: string | undefined, max = 100): string | undefined {
  if (!text) return undefined
  // Buffer round-trip allocates an independent string so a short title slice
  // can never retain a multi-MB source string's backing store in V8.
  const raw = text.split('\n', 1)[0]?.trim() ?? ''
  if (!raw) return undefined
  const sliced = raw.length > max ? `${raw.slice(0, max)}…` : raw
  return Buffer.from(sliced, 'utf8').toString('utf8')
}

/** Convert the shared per-call usage shape to the normalized model; absent stays absent. */
function convertUsage(usage: SingleCallUsage | null | undefined): NormalizedUsage | undefined {
  if (!usage) return undefined
  return {
    input: usage.inputTokens,
    output: usage.outputTokens,
    total: usage.inputTokens + usage.outputTokens,
    // Only surface cache fields the engine actually reported (the shared
    // shape defaults unseen ones to 0).
    ...(usage.cacheReadTokens > 0 && { cacheRead: usage.cacheReadTokens }),
    ...(usage.cacheCreationTokens > 0 && { cacheCreation: usage.cacheCreationTokens }),
  }
}

function extractText(content: unknown): string | undefined {
  if (typeof content === 'string') return content || undefined
  if (!Array.isArray(content)) return undefined
  const parts: string[] = []
  for (const block of content) {
    const b = asRecord(block)
    if (!b) continue
    if (b.type === 'text' && typeof b.text === 'string') parts.push(b.text)
  }
  return parts.length > 0 ? parts.join('\n') : undefined
}

function extractToolOutput(block: AnyRecord): string | undefined {
  // tool_result content: string, or an array of text/image blocks (possibly nested).
  const direct = extractText(block.content)
  if (direct) return direct
  const content = block.content
  if (typeof content === 'string') return content || undefined
  return undefined
}

/** Memoized engine-version lookup: one probe per engine per process; unknown stays omitted. */
const engineVersionMemo = new Map<string, string | null>()

function enrichEngineVersion(trace: NormalizedTrace, engine: EngineId): Promise<void> {
  const memoized = engineVersionMemo.get(engine)
  if (memoized !== undefined) {
    if (memoized) trace.metadata.engineVersion = memoized
    return Promise.resolve()
  }
  return getEngineAvailability([engine]).then(availability => {
    const version = availability[0]?.version || null
    engineVersionMemo.set(engine, version)
    if (version) trace.metadata.engineVersion = version
  }).catch(() => {
    engineVersionMemo.set(engine, null)
  })
}

/** Module-level handler taking ONLY (promise, traceId): its rejection closure captures neither `trace` nor the observer. */
function settleExportWithoutSourceTrace(promise: Promise<void>, traceId: string): Promise<void> {
  return promise.catch(error => {
    console.warn('[Observability] export transport failure', { exporter: 'observer', stage: 'export-promise', traceId, category: transportErrorCategory(error) })
  })
}

/** Destination identity for turn-bound delivery (format + host + public key + secret). */
function destinationFingerprint(resolved: { format: string; config: { baseUrl?: string; publicKey?: string; secretKey?: string } | null }): string {
  const config = resolved.config
  return JSON.stringify([
    resolved.format,
    (config?.baseUrl ?? '').trim().replace(/\/+$/, ''),
    config?.publicKey ?? '',
    config?.secretKey ?? '',
  ])
}

/** Test hook: clear the engine-version memo. */
export function __resetEngineVersionMemoForTests(): void {
  engineVersionMemo.clear()
}

class RecordingObserver implements TurnObserver {
  private readonly epochAtStart: number
  private epochReleased = false

  private readonly traceId = randomUUID()
  // Bound at the turn's first frame, not when the reader starts waiting:
  // a resident consumer blocks inside stream() between turns, and the idle
  // wait must not count toward the turn's duration or settings snapshot.
  private startedAt: string | null = null

  /** Turn start: the first frame's time, falling back to 'now' for empty turns. */
  private turnStart(): string {
    return this.startedAt ?? (this.startedAt = new Date().toISOString())
  }
  private idSeq = 0
  private inputParts: string[] = []
  private sessionId?: string
  private model?: string
  private readonly generations: NormalizedGeneration[] = []
  private readonly genByMessageId = new Map<string, NormalizedGeneration>()
  /** Per-call usage accumulation, keyed by generation id (deltas merge, envelopes upgrade). */
  private readonly usageAccum = new Map<string, SingleCallUsage>()
  private openGen: NormalizedGeneration | null = null
  private openBlock: { kind: 'text' | 'thinking'; buffer: string } | { kind: 'tool_use'; blockId: string; buffer: string; tool: NormalizedToolCall } | null = null
  private readonly toolCalls: NormalizedToolCall[] = []
  private readonly toolByBlockId = new Map<string, NormalizedToolCall>()
  private resultEndedAt?: string

  constructor(
    private readonly ctx: TurnContext,
    private readonly appId: string | undefined,
    private readonly scopeKey: string,
    private readonly resolved: import('./observability-settings').ResolvedObservability,
  ) {
    this.epochAtStart = acquireScopeEpoch(scopeKey)
    if (typeof ctx.messageContent === 'string' && ctx.messageContent.trim()) {
      this.inputParts.push(ctx.messageContent)
    }
  }

  private nextId(prefix: string): string {
    this.idSeq += 1
    return `${this.traceId}-${prefix}-${this.idSeq}`
  }

  private newGeneration(messageId: string | undefined, model: string | undefined, startedAt: string): NormalizedGeneration {
    const gen: NormalizedGeneration = {
      id: this.nextId('gen'),
      traceId: this.traceId,
      model: model || undefined,
      startedAt,
    }
    if (messageId) this.genByMessageId.set(messageId, gen)
    this.generations.push(gen)
    return gen
  }

  /** Merge newly observed usage into a call and mirror it onto the normalized generation. */
  private applyUsage(gen: NormalizedGeneration, observed: SingleCallUsage | null | undefined): void {
    if (!observed) return
    const merged = mergeCallUsage(this.usageAccum.get(gen.id) ?? null, observed)
    if (!merged) return
    this.usageAccum.set(gen.id, merged)
    gen.usage = convertUsage(merged)
  }

  private closeGen(gen: NormalizedGeneration | null, endedAt: string): void {
    if (gen) gen.endedAt = endedAt
  }

  onFrame(msg: unknown): void {
    if (this.startedAt === null) this.startedAt = new Date().toISOString()
    const frame = asRecord(msg)
    if (!frame || typeof frame.type !== 'string') return
    // Frames tagged with a parent tool call belong to a Task subagent's own
    // stream. Reporting them here would create top-level records that never
    // receive their results — the same rule onUser applies to tool_result
    // deliveries, applied symmetrically to every frame kind.
    if (frame.parent_tool_use_id != null) return
    switch (frame.type) {
      case 'system': this.onSystem(frame); return
      case 'user': this.onUser(frame); return
      case 'stream_event': this.onStreamEvent(asRecord(frame.event)); return
      case 'assistant': this.onAssistant(frame); return
      case 'result': this.onResult(frame); return
      default: return
    }
  }

  private onSystem(frame: AnyRecord): void {
    if (frame.subtype !== 'init') return
    if (typeof frame.session_id === 'string' && frame.session_id) this.sessionId ??= frame.session_id
    // Some adapters (codex/dsh) stamp the model on their synthesized init.
    if (typeof frame.model === 'string' && frame.model) this.model ??= frame.model
  }

  private onUser(frame: AnyRecord): void {
    const message = asRecord(frame.message)
    if (!message) return
    const content = message.content
    if (Array.isArray(content)) {
      for (const raw of content) {
        const block = asRecord(raw)
        if (!block) continue
        if (block.type === 'tool_result') {
          // parent_tool_use_id frames never reach here (filtered at onFrame).
          const tool = typeof block.tool_use_id === 'string' ? this.toolByBlockId.get(block.tool_use_id) : undefined
          if (tool) {
            tool.output = extractToolOutput(block)
            tool.isError = block.is_error === true || block.isError === true || undefined
            tool.endedAt = new Date().toISOString()
          }
          continue
        }
        const text = extractText([block])
        // Skip a prompt echo identical to what messageContent already carried.
        if (text && text !== this.inputParts.at(-1)) this.inputParts.push(text)
      }
    } else {
      const text = extractText(content)
      // Engines echo the prompt as a `user` frame; legacy callers also pass it
      // as messageContent — keep the duplicate echo from doubling the input.
      if (text && text !== this.inputParts.at(-1)) this.inputParts.push(text)
    }
  }

  private onStreamEvent(event: AnyRecord | null): void {
    if (!event || typeof event.type !== 'string') return
    switch (event.type) {
      case 'message_start': {
        const message = asRecord(event.message)
        const messageId = typeof message?.id === 'string' ? message.id : undefined
        const model = (typeof message?.model === 'string' && message.model) ? message.model : (this.model ?? this.ctx.displayModel)
        // A new message_start is a new call boundary: close the previous open
        // generation so interleaved calls never share one.
        if (this.openGen) this.closeGen(this.openGen, new Date().toISOString())
        const gen = this.openGen = this.newGeneration(messageId, model, new Date().toISOString())
        // Anthropic seeds prompt accounting (input + cache) on message_start;
        // output-only frames later must not blank it (shared merge rules).
        this.applyUsage(gen, extractStreamDeltaUsage({ usage: message?.usage } as never))
        return
      }
      case 'content_block_start': {
        const block = asRecord(event.content_block)
        if (!block) return
        if (block.type === 'tool_use') {
          // Attach at block start so streamed input deltas and the later tool_result both bind here.
          let gen = this.openGen
          if (!gen) {
            gen = this.newGeneration(undefined, this.model ?? this.ctx.displayModel, this.turnStart())
            // A tool_use block with no message_start in sight (aggregate-only
            // engines): keep the call open so later blocks land in it too.
            this.openGen = gen
          }
          const tool: NormalizedToolCall = {
            id: this.nextId('tool'),
            traceId: this.traceId,
            generationId: gen.id,
            name: typeof block.name === 'string' && block.name ? block.name : 'unknown',
            startedAt: new Date().toISOString(),
          }
          this.toolCalls.push(tool)
          if (typeof block.id === 'string' && block.id) this.toolByBlockId.set(block.id, tool)
          this.openBlock = { kind: 'tool_use', blockId: typeof block.id === 'string' ? block.id : '', buffer: '', tool }
          return
        }
        if (block.type === 'text' || block.type === 'thinking') {
          const initial = typeof block.text === 'string' ? block.text : typeof block.thinking === 'string' ? block.thinking : ''
          this.openBlock = { kind: block.type, buffer: initial }
        }
        return
      }
      case 'content_block_delta': {
        if (!this.openBlock) return
        const delta = asRecord(event.delta)
        if (!delta) return
        if (this.openBlock.kind === 'text' && typeof delta.text === 'string') this.openBlock.buffer += delta.text
        else if (this.openBlock.kind === 'thinking' && typeof delta.thinking === 'string') this.openBlock.buffer += delta.thinking
        else if (this.openBlock.kind === 'tool_use' && typeof delta.partial_json === 'string') this.openBlock.buffer += delta.partial_json
        return
      }
      case 'content_block_stop': {
        this.finishBlock()
        return
      }
      case 'message_delta': {
        // Real deltas carry output tokens only; the shared merge keeps the
        // call's prompt accounting instead of overwriting it.
        if (this.openGen) this.applyUsage(this.openGen, extractStreamDeltaUsage(event as never))
        return
      }
      case 'message_stop': {
        this.finishBlock()
        this.closeGen(this.openGen, new Date().toISOString())
        this.openGen = null
        return
      }
      default:
        return
    }
  }

  private finishBlock(): void {
    const block = this.openBlock
    this.openBlock = null
    if (!block) return
    if (block.kind === 'tool_use') {
      const trimmed = block.buffer.trim()
      if (!trimmed) return // no input captured -> leave absent: name+status only (model.ts contract)
      try {
        block.tool.input = JSON.parse(trimmed) as unknown
      } catch {
        // Unparseable partial JSON: keep the raw string rather than dropping the input.
        block.tool.input = block.buffer
      }
      block.tool.endedAt ??= new Date().toISOString()
      return
    }
    if (!this.openGen) return
    if (block.kind === 'text') {
      this.openGen.output = this.openGen.output ? this.openGen.output + block.buffer : block.buffer
    } else {
      this.openGen.thinking = this.openGen.thinking ? this.openGen.thinking + block.buffer : block.buffer
    }
  }

  private onAssistant(frame: AnyRecord): void {
    // Synthetic envelopes (interrupt/cancel/tool-rejection notices) and error
    // envelopes are not model calls — never fabricate a generation from them
    // (same rule as stream-processor and model-call-telemetry).
    if (isSyntheticAssistantMessage(frame as never) || frame.error) return
    // Aggregated envelope per API response (cc, halo) or per completed block
    // (codex reuses one message id for all blocks of a call; dsh mints a fresh
    // id per block). Both shapes are folded into the currently tracked call
    // instead of synthesizing a generation per envelope.
    const message = asRecord(frame.message)
    if (!message) return
    const messageId = typeof message.id === 'string' ? message.id : undefined
    const envelopeUsage = extractRealAssistantUsage(frame as never)
    const model = (typeof message.model === 'string' && message.model) ? message.model : undefined
    this.model ??= model
    const now = new Date().toISOString()
    const content = Array.isArray(message.content) ? message.content : []
    const existing = messageId ? this.genByMessageId.get(messageId) : undefined

    if (existing) {
      this.applyUsage(existing, envelopeUsage) // envelope counts upgrade accumulated snapshots
      existing.model ??= model
      // Append text/thinking the envelope carries beyond what stream events
      // already gave (codex emits one envelope per completed block under the
      // same id); mergeAccumulated keeps the aggregate snapshot of the same
      // blocks from doubling the accumulated version.
      const text = extractText(content)
      if (text) existing.output = this.mergeAccumulated(existing.output, text)
      const existingThinking = this.extractThinking(content)
      if (existingThinking) existing.thinking = this.mergeAccumulated(existing.thinking, existingThinking)
      this.ingestToolBlocks(existing, content, now)
      // Never close here: the call may still be streaming (envelopes arrive
      // per block); only message_stop or the turn end closes a generation.
      return
    }

    if (this.openGen) {
      // A block-completed envelope whose id we have not seen continues the
      // open call (dsh's per-block ids). Synthesizing a new generation per
      // envelope would invent model calls that never happened.
      const gen = this.openGen
      this.applyUsage(gen, envelopeUsage)
      gen.model ??= model
      const text = extractText(content)
      if (text) gen.output = this.mergeAccumulated(gen.output, text)
      const thinking = this.extractThinking(content)
      if (thinking) gen.thinking = this.mergeAccumulated(gen.thinking, thinking)
      this.ingestToolBlocks(gen, content, now)
      return
    }

    // No open call: synthesize the generation from the envelope. Aggregated
    // envelopes carry no timing; approximate with a point in time (the
    // whole-turn single-generation case gets the turn interval instead —
    // see onResult/onTurnEnd).
    const textParts: string[] = []
    let thinking: string | undefined
    let sawToolUse = false
    for (const raw of content) {
      const block = asRecord(raw)
      if (!block) continue
      if (block.type === 'text' && typeof block.text === 'string') textParts.push(block.text)
      else if (block.type === 'thinking' && typeof block.thinking === 'string') thinking = block.thinking
      else if (block.type === 'tool_use') sawToolUse = true
    }
    // An envelope that carries neither modelled content nor usage (e.g. a
    // tool_result delivery mislabeled by an adapter) is not a model call —
    // synthesizing an empty generation here would invent a call that never
    // happened.
    if (textParts.length === 0 && !thinking && !sawToolUse && !envelopeUsage) return
    const gen = this.newGeneration(messageId, model ?? this.model ?? this.ctx.displayModel, now)
    gen.endedAt = now
    this.applyUsage(gen, envelopeUsage)
    gen.thinking = thinking
    this.ingestToolBlocks(gen, content, now)
    if (textParts.length > 0) gen.output = textParts.join('\n')
  }

  private extractThinking(content: unknown[]): string | undefined {
    const parts: string[] = []
    for (const raw of content) {
      const block = asRecord(raw)
      if (block?.type === 'thinking' && typeof block.thinking === 'string') parts.push(block.thinking)
    }
    return parts.length > 0 ? parts.join('\n') : undefined
  }

  /**
   * Fold envelope text into stream-accumulated text without doubling. Stream
   * events concatenate blocks directly while aggregate envelopes join them
   * with '\n', so the same content compares unequal by tail — whitespace-
   * normalised equality catches that snapshot case while genuine new blocks
   * (codex/dsh per-block envelopes) still append.
   */
  private mergeAccumulated(current: string | undefined, incoming: string): string {
    if (!current) return incoming
    if (current.endsWith(incoming)) return current
    if (current.replace(/\s+/g, '') === incoming.replace(/\s+/g, '')) return current
    return current + incoming
  }

  /** Attach envelope tool_use blocks to a generation, deduped by tool id. */
  private ingestToolBlocks(gen: NormalizedGeneration, content: unknown[], at: string): void {
    for (const raw of content) {
      const block = asRecord(raw)
      if (!block || block.type !== 'tool_use') continue
      if (typeof block.id === 'string' && block.id && this.toolByBlockId.has(block.id)) {
        // The streamed block may have captured no argument deltas while the
        // aggregate envelope carries the full input (dsh's fallback path) —
        // enrich the existing tool instead of skipping it.
        const existing = this.toolByBlockId.get(block.id)!
        if (existing.input === undefined && block.input !== undefined) existing.input = block.input
        continue
      }
      const tool: NormalizedToolCall = {
        id: this.nextId('tool'),
        traceId: this.traceId,
        generationId: gen.id,
        name: typeof block.name === 'string' && block.name ? block.name : 'unknown',
        startedAt: at,
        endedAt: at,
        ...(block.input !== undefined && { input: block.input }),
      }
      this.toolCalls.push(tool)
      if (typeof block.id === 'string' && block.id) this.toolByBlockId.set(block.id, tool)
    }
  }

  private onResult(frame: AnyRecord): void {
    this.resultEndedAt = new Date().toISOString()
    if (typeof frame.session_id === 'string' && frame.session_id) this.sessionId ??= frame.session_id
    // The shared parser treats all-zero usage as absent, so the adoption
    // branches below stay reachable for engines that emit emptyUsage frames.
    const usage = convertUsage(extractStreamDeltaUsage({ usage: frame.usage } as never))
    if (this.generations.length === 0 && usage) {
      // Whole-turn usage with no per-call split anywhere: synthesize exactly one
      // generation covering the turn (the spec's no-rounding rule — this is a
      // faithful representation, not a fallback bug).
      const gen = this.newGeneration(undefined, this.model ?? this.ctx.displayModel, this.turnStart())
      gen.endedAt = this.resultEndedAt
      gen.usage = usage
    } else if (this.generations.length === 1 && usage && !this.generations[0].usage) {
      // Whole-output engines deliver one aggregated message and put usage only
      // on the result frame: adopt it for that single generation, which then
      // provably spans the turn. With 2+ generations the total cannot be
      // attributed per call, so it stays unattributed rather than wrong.
      const lone = this.generations[0]
      lone.usage = usage
      // Stretch to the turn only when the interval stays consistent.
      const turnStart = this.turnStart()
      if (lone.endedAt === undefined || Date.parse(lone.endedAt) >= Date.parse(turnStart)) {
        lone.startedAt = turnStart
        lone.endedAt ??= this.resultEndedAt
      }
    }
  }

  onTurnEnd(info: TurnEndInfo): void {
    const endedAt = this.resultEndedAt ?? new Date().toISOString()
    this.finishBlock()
    if (this.openGen) {
      this.closeGen(this.openGen, endedAt)
      this.openGen = null
    }
    // For the single-synthesized-generation case the generation spans the turn.
    if (this.generations.length === 1 && this.generations[0].startedAt === this.turnStart()) {
      this.generations[0].endedAt ??= endedAt
    }

    const input = this.inputParts.join('\n').trim() || undefined
    let output = info.finalContent?.trim() || undefined
    // Output fallback for engines whose reply only exists as accumulated text.
    if (!output) {
      const texts = this.generations.map(g => g.output).filter((t): t is string => Boolean(t))
      output = texts.length > 0 ? texts.join('\n') : undefined
    }
    const name = firstLine(output) ?? firstLine(input) ?? 'agent-turn'

    // A turn that wrote nothing and answered nobody has no observability value;
    // exporting empty traces would pollute every dashboard.
    if (!input && !output && this.toolCalls.length === 0 && this.generations.every(g => !g.output && !g.usage)) {
      this.releaseTurnEpoch()
      return
    }

    // Export attribution uses the export-only scope derivation (team keys
    // included); existing analytics use deriveAnalyticsSource separately.
    const exportScope = deriveObservabilityScope(this.ctx.conversationId)
    const derivedSource = this.appId ? 'app-chat' : 'agent'
    const traceChannel = this.ctx.channel ?? exportScope.channel ?? (derivedSource === 'app-chat' ? 'native' : undefined)
    const failed = info.isInterrupted || info.hasErrorThought === true
    const status = info.endedQuietly ? 'quiet' : info.wasAborted ? 'aborted' : failed ? 'interrupted' : 'ok'
    const trace: NormalizedTrace = {
      id: this.traceId,
      name,
      startedAt: this.turnStart(),
      endedAt,
      ...(input && { input }),
      ...(output && { output }),
      ...(this.sessionId && { sessionId: this.sessionId }),
      metadata: {
        engine: this.ctx.engineId ?? 'unknown',
        status,
        ...(this.appId && { appId: this.appId }),
        spaceId: this.ctx.spaceId,
        ...(traceChannel && { channel: traceChannel }),
      },
      generations: this.generations,
      toolCalls: this.toolCalls,
    }

    // Re-check scope enablement at turn end: a turn that started before a
    // disable (finishing out of order) must not send after its scope went off,
    // and must not touch an independently enabled scope's queued retries.
    if (!resolveObservability(this.appId).enabled || getScopeEpoch(this.scopeKey) !== this.epochAtStart) {
      // Retire ONLY this obsolete turn's export — do NOT wipe scope retries
      // that other conversations may have queued in the new period.
      this.releaseTurnEpoch()
      return
    }
    // engineVersion: known version or omitted — a fresh external probe per
    // turn just to enrich a trace is not worth it. Memoized per engine.
    // Every branch ends in .catch: reporting must never surface as an
    // unhandled rejection. The exporter is looked up AT send time (not held
    // across the async enrichment), so a destination switch between turn end
    // and send cannot route this turn to a stale exporter.
    const engine = this.ctx.engineId
    const safeExport = (): Promise<void> => {
      try {
        if (!resolveObservability(this.appId).enabled || getScopeEpoch(this.scopeKey) !== this.epochAtStart) {
          this.releaseTurnEpoch()
          return Promise.resolve()
        }
        const currentResolved = resolveObservability(this.appId)
        // Delivery boundary: a turn bound to destination A at its start is
        // retired (not exported) if destination changed to B before its
        // asynchronous export — only new turns may use the new destination.
        if (destinationFingerprint(currentResolved) !== destinationFingerprint(this.resolved)) {
          this.releaseTurnEpoch()
          return Promise.resolve()
        }
        const currentExporter = getExporter(currentResolved)
        if (!currentExporter) { this.releaseTurnEpoch(); return Promise.resolve() }
        const enqueued = currentExporter.export(trace, this.scopeKey) // may throw synchronously on serialization
        this.releaseTurnEpoch() // entry now holds its own scope ref if still pending
        // Independent module-level function taking ONLY (promise, traceId):
        // never captures `trace` on the shared drain promise.
        return settleExportWithoutSourceTrace(enqueued, trace.id)
      } catch (error) {
        // Synchronous handoff/enqueue throw must NOT escape into the enrichment
        // chain (which has no catch on its success callback's return) and must
        // ALWAYS release the turn's acquired scope reference.
        this.releaseTurnEpoch()
        console.warn('[Observability] export handoff failed', { stage: 'handoff', category: transportErrorCategory(error) })
        return Promise.resolve()
      }
    }
    const memoized = engine ? engineVersionMemo.get(engine) : undefined
    if (memoized !== undefined) {
      // Common case after the first turn: version already memoized (or known
      // absent) — export synchronously so turn end owns the enqueue.
      if (memoized) trace.metadata.engineVersion = memoized
      void safeExport()
    } else if (engine) {
      void enrichEngineVersion(trace, engine).then(() => {
        // Fire delivery WITHOUT returning/adopting its promise into the
        // enrichment chain: adopting it chained the final catch closure (and
        // its captured observer/trace context) onto the shared stalled drain
        // promise for the first turn of an engine.
        void safeExport()
      }, (error: unknown) => {
        console.warn('[Observability] engine-version enrichment failed', { category: transportErrorCategory(error) })
        this.releaseTurnEpoch()
      })
    } else {
      void safeExport()
    }
  }

  private releaseTurnEpoch(): void {
    if (this.epochReleased) return
    this.epochReleased = true
    releaseScopeEpoch(this.scopeKey)
  }
}
