import { randomUUID } from 'node:crypto'
import { isInputProfileEnabled } from '../../foundation/usage-config'
import type { EngineId } from '../../../shared/types/engine'
import type { ActivityOutcome, UsageEndedBy } from '../../../shared/types/usage'
import type { StreamResult } from './stream-processor'
import type { TurnSink } from './turn-sink'

export interface SdkUsageSession {
  key: string
  engine: EngineId
  kind: 'session' | 'query'
  context?: unknown
  mcpOwnership?: ReadonlyMap<string, 'halo_builtin' | 'user_configured'>
  routed: boolean
}

export interface SdkReplyUsage {
  linkReply(messageId: string): void
  readonly deliveryKey: object
}

export interface DelegationUsage {
  parentActivityId: string
  parentActivityIsRun?: boolean
  parentExecutionId: string
  rootActivityId: string
  rootActivityIsRun?: boolean
  team?: { key: string; name?: string; formal?: boolean }
  epochId?: string
  teamTaskId?: string
}

type SessionEnd = 'closed' | 'error'
export interface SdkFrameObserver {
  generation?(): number
  captureDelegation?(conversationId: string): DelegationUsage | undefined
  opened(info: SdkUsageSession): void
  frame(key: string, frame: unknown): void
  ended(key: string, reason: SessionEnd): void
  attached?(key: string, input: unknown): (() => void) | void
  finished?(key: string, result: unknown): void
  claimTurn?(key: string): ((outcome: ActivityOutcome, endedBy: UsageEndedBy) => void) | undefined
  captureReply?(key: string): SdkReplyUsage | undefined
  waited?(conversationId: string, id: string, kind: 'ask_user' | 'elicitation', from: number, to: number): void
  mcpStatus?(name: string, status: 'connected' | 'failed' | 'disconnected', connectMs?: number): void
}

export function observeSdkMcpStatus(name: string, status: 'connected' | 'failed' | 'disconnected', connectMs?: number) {
  if (observer?.mcpStatus) observe('mcp', () => observer?.mcpStatus?.(name, status, connectMs))
}

export function observeSdkWait(conversationId: string, id: string, kind: 'ask_user' | 'elicitation', from: number) {
  observe('wait', () => observer?.waited?.(conversationId, id, kind, from, Date.now()))
}

let observer: SdkFrameObserver | undefined
let lastWarning = Number.NEGATIVE_INFINITY

export function setSdkFrameObserver(next?: SdkFrameObserver): void { observer = next }

function observe(stage: string, callback: () => void) {
  try { callback() } catch {
    const now = Date.now()
    if (now - lastWarning >= 60_000) {
      lastWarning = now
      console.warn('[SDK] Usage observation failed; execution continued', { stage })
    }
  }
}

export function prepareSdkObservation<T extends Record<string, any>>(
  options: T, engine: EngineId, kind: SdkUsageSession['kind'], trustedOrigin?: string,
): { options: T; observation?: ReturnType<typeof makeObservation> } {
  const receiver = observer
  const { usageContext: context, ...prepared } = options
  if (!receiver) return { options: context === undefined ? options : prepared as T }
  const key = `s_${randomUUID()}`
  const url = options.env?.ANTHROPIC_BASE_URL
  let routed = false
  if (trustedOrigin && typeof url === 'string') {
    try { routed = new URL(url).origin === trustedOrigin } catch { /* The adapter owns endpoint validation. */ }
  }
  if (engine === 'codex' || engine === 'dsh') {
    routed = true
    Object.assign(prepared, { usageRouterSessionKey: key })
  }
  const mcpOwnership = new Map<string, 'halo_builtin' | 'user_configured'>()
  for (const [name, server] of Object.entries(options.mcpServers ?? {}).slice(0, 256)) {
    if (!server || typeof server !== 'object') continue
    mcpOwnership.set(name, (server as { type?: string }).type === 'sdk' ? 'halo_builtin' : 'user_configured')
  }
  const observation = makeObservation(receiver, { key, engine, kind, routed, context, mcpOwnership })
  if (engine === 'halo') {
    if (isInputProfileEnabled()) Object.assign(prepared, { inputProfile: true })
    else {
      delete prepared.inputProfile
      delete prepared.systemPromptSegments
    }
    // A warm session can start profiling later, after the host fragments have been joined.
    const append = prepared.systemPrompt?.append
    if (typeof append === 'string' && append.length && !prepared.systemPromptSegments?.length) {
      Object.assign(prepared, { systemPromptSegments: [{ start: 0, end: append.length, category: 'host' }] })
    }
    Object.assign(prepared, { usageEvents: true, onBackgroundTask: (frame: unknown) => observe('background', () => receiver.frame(key, frame)) },
      routed ? { usageCorrelation: { sessionKey: key, trustedOrigin, includeSource: true } } : {})
  } else if (engine === 'anthropic') {
    Object.assign(prepared, { observeEngineUsage: (frame: unknown) => observe('engine', () => receiver.frame(key, frame)) })
    if (routed) {
      const headers = String(options.env?.ANTHROPIC_CUSTOM_HEADERS ?? '')
      Object.assign(prepared, { env: { ...options.env, ANTHROPIC_CUSTOM_HEADERS: [headers, `x-halo-usage-session: ${key}`].filter(Boolean).join('\n') } })
    }
  }
  return { options: prepared as T, observation }
}

function makeObservation(receiver: SdkFrameObserver, info: SdkUsageSession) {
  observe('open', () => receiver.opened(info))
  let ended = false
  return {
    key: info.key,
    async *stream<T>(frames: AsyncIterable<T>): AsyncIterable<T> {
      for await (const frame of frames) {
        const candidate = frame as { type?: string; subtype?: string; event?: { type?: string } } | null
        if (candidate?.type !== 'stream_event' || candidate.event?.type !== 'content_block_delta') {
          observe('frame', () => receiver.frame(info.key, frame))
        }
        if (candidate?.type === 'system' && (candidate.subtype === 'file_change' || candidate.subtype === 'file_change_identity' || candidate.subtype === 'request_attempt' ||
          candidate.subtype === 'tool_outcome' || candidate.subtype === 'skill_load' || candidate.subtype === 'background_task' || candidate.subtype === 'usage_gap')) continue
        yield frame
      }
    },
    end(reason: SessionEnd) {
      if (ended) return
      ended = true
      observe('close', () => receiver.ended(info.key, reason))
    },
  }
}

type TurnResult = Pick<StreamResult, 'hasErrorThought' | 'drainTimedOut' | 'reachedMaxTurns' | 'wasAborted' | 'stopReason' | 'isInterrupted'>

/** The turn owner can distinguish a requested stop from a failure that raced with it. */
export function claimSdkUsageTurn(session: object) {
  const key = (session as { usageKey?: string }).usageKey
  const receiver = observer
  if (!key || !receiver?.claimTurn) return
  let settle: ReturnType<NonNullable<SdkFrameObserver['claimTurn']>>
  observe('claim-turn', () => { settle = receiver.claimTurn?.(key) })
  if (!settle) return
  return (result: TurnResult | 'error' | 'retired', termination?: ReturnType<NonNullable<TurnSink['turnTermination']>>) => {
    if (observer !== receiver) return
    observe('settle-turn', () => {
      if (termination === 'deadline') settle?.('failed', 'timeout')
      else if (termination === 'question_delivered') settle?.('succeeded', 'internal_stop')
      else if (result === 'error' || (result !== 'retired' && result.hasErrorThought)) settle?.('failed', 'error')
      else if (result === 'retired') settle?.('unknown', 'internal_stop')
      else if (result.reachedMaxTurns) settle?.('succeeded', 'max_turns')
      else if (result.wasAborted && result.stopReason === 'user') settle?.('cancelled', 'user_stop')
      else if (result.wasAborted && result.stopReason === 'controller') settle?.('cancelled', 'controller_stop')
      else if (result.drainTimedOut) settle?.('unknown', 'internal_stop')
      else if (result.wasAborted && result.stopReason === 'internal') settle?.('succeeded', 'internal_stop')
      else if (result.wasAborted || result.isInterrupted) settle?.('unknown', 'internal_stop')
      else settle?.('succeeded', 'completed')
    })
  }
}

/** Only an active local parent can issue a receipt. Clearing the ledger also invalidates in-flight spawns. */
export function captureDelegationUsage(conversationId: string): (() => DelegationUsage | undefined) | undefined {
  const receiver = observer
  if (!receiver?.captureDelegation || !receiver.generation) return
  let receipt: (() => DelegationUsage | undefined) | undefined
  observe('capture-delegation', () => {
    const generation = receiver.generation?.()
    const captured = receiver.captureDelegation?.(conversationId)
    if (!captured) return
    const team = captured.team
    const bounded = team && team.name && team.name.length > 256
      ? { ...captured, team: { key: team.key } } : captured
    receipt = () => {
      let value: DelegationUsage | undefined
      observe('read-delegation', () => {
        if (observer === receiver && generation === receiver.generation?.()) value = bounded
      })
      return value
    }
  })
  return receipt
}

export function attachSdkUsage(session: object | undefined, input: unknown) {
  const key = (session as { usageKey?: string } | undefined)?.usageKey
  const receiver = observer
  if (!key || !receiver?.attached) return
  let discard: (() => void) | void
  observe('attach', () => { discard = receiver.attached?.(key, input) })
  return () => {
    if (observer === receiver && discard) observe('discard-input', discard)
    discard = undefined
  }
}

export function finishSdkUsage(session: object | undefined, result: unknown) {
  const key = (session as { usageKey?: string } | undefined)?.usageKey
  if (key && observer?.finished) observe('finish', () => observer?.finished?.(key, result))
}

export function captureSdkUsageReply(session: object) {
  const key = (session as { usageKey?: string }).usageKey
  const receiver = observer
  if (!key || !receiver?.captureReply) return
  let reply: SdkReplyUsage | undefined
  observe('capture-reply', () => { reply = receiver.captureReply?.(key) })
  if (!reply) return
  const captured = reply
  return {
    deliveryKey: captured.deliveryKey,
    linkReply(messageId: string) {
      if (observer === receiver) observe('link', () => captured.linkReply(messageId))
    },
  }
}
