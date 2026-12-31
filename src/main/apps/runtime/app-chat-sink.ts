/**
 * apps/runtime -- App Chat Turn Sink
 *
 * The {@link TurnSink} for digital-human chat: turns are persisted to the
 * session JSONL and, when the turn answers a user message, handed back to the
 * caller that sent it (native UI, IM channel, HTTP API).
 *
 * ## Why a round queue
 *
 * The session consumer reads the CC REPL continuously, so a session produces
 * two kinds of turn:
 *
 *   - **solicited** — the answer to a message somebody sent and is awaiting;
 *   - **autonomous** — output CC produces on its own (a background task
 *     finishing, a team agent reporting), with nobody waiting.
 *
 * The SDK stream carries no correlation between a `send()` and the turn it
 * causes, so ownership is decided by order: a round enqueued before a turn
 * starts is claimed by that turn; a turn that starts with an empty queue is
 * autonomous. Enqueueing happens immediately before `send()`, and a round
 * enqueued while a turn is already running cannot be claimed by it (the claim
 * happens once, at turn start), so the queue mirrors CC's own FIFO processing.
 *
 * Autonomous turns are not dropped: they are persisted like any other turn and,
 * for IM sessions, pushed to the originating chat — the user asked for the work,
 * so its completion belongs in the conversation.
 */

import { TEAM_TURN_TIMEOUT_ERROR } from '../../../shared/apps/team-turn-timeout'
import type { StreamResult } from '../../services/agent/stream-processor'
import type { TurnSink } from '../../services/agent/turn-sink'
import type { ImageAttachment } from '../../services/agent/types'
import type { EngineId } from '../../../shared/types/engine'
import type { ProgressEvent, WorkProgressEvent } from '../../../shared/types/inbound-message'
import type { TranscriptMessage, TranscriptProvenance } from '../../../shared/types/transcript'
import { CONTINUITY_NOTICE_TEXT, roleForTranscriptSource } from '../../../shared/transcript'
import { randomUUID } from 'crypto'
import { emitAgentEvent } from '../../services/agent/events'
import type { ContentReference } from '../../../shared/types/content-reference'
import { parseAppChatKey, parseNativeChatKey } from '../../../shared/apps/im-keys'
import { classifySessionSource, LOCAL_SESSION_CHANNEL } from '../../../shared/types/im-channel'
import { getImSessionRegistry } from './im-session-registry'
import { getActiveImChannelManager } from './im-channels'
import { ReplyTextAccumulator } from './reply-accumulator'
import { ProgressEventParser, readWorkProgress } from './progress-formatter'
import { TurnCutPoint } from './escalation-cut'
import { openSessionWriter, saveChatSessionId, saveChatEngineBinding, type ChatEngineBinding, type ChatEngineState, type RecordedPush, type SessionWriter } from './session-store'
import { AppChatTurnInterrupted, turnEndingOf, type AppChatTurnEnding } from './turn-ending'
import { imTurnReply } from './im-error-reply'
import { stopGeneration } from '../../services/agent/control'
import { replyEndingOf } from '../../services/agent/reply-ending'
import { listResidentSessions, hasPendingSessionInput, type SdkReplyUsage } from '../../services/agent'
import { trackUsageReply } from './usage-reply'

// ============================================
// Types
// ============================================

export interface PreparedAppChatInput {
  engineId?: EngineId
  attachmentLength?: number
  text: string
  images?: ImageAttachment[]
}

export type PrepareAppChatInput = (text: string, images?: ImageAttachment[]) => PreparedAppChatInput | false

/** Per-round callbacks supplied by whoever sent the message. */
export interface AppChatRoundHooks {
  /** The opening input written for the person, never a later live addition. */
  personalInputId?: string
  /** An inbound chat still needs to close its stream when the model finishes without text. */
  replyOnEmpty?: boolean
  readTeamTurnTimeoutMs?: () => number | undefined
  onProgress?(event: ProgressEvent): void
  onWorkProgress?(event: WorkProgressEvent): void
  /**
   * The turn's answer. `ending` says it stopped short (the step limit, or cut
   * off) — then `finalContent` is what was written, possibly nothing.
   * Return false only when this caller no longer owns delivery of the reply.
   */
  onReply?(finalContent: string, ending?: AppChatTurnEnding, deliveryKey?: SdkReplyUsage['deliveryKey']): boolean | void
  /**
   * The same answer, for a caller that only needs to know it. Fires for every
   * message the reply answers, including those whose `onReply` is withheld
   * because another message's caller already delivers that one reply.
   */
  onResult?(finalContent: string, ending?: AppChatTurnEnding): void
  onMessageAccepted?(): void
}

/**
 * Handle for one awaited answer, returned by {@link AppChatSink.beginRound} and
 * {@link AppChatSink.observeLiveTurn}.
 */
export interface AppChatRoundHandle {
  readonly settled: boolean
  /** Whether the turn that answered this round asked the user a question. */
  readonly askedUser: boolean
  /** Only the owning round can attest to an uninterrupted engine result. */
  readonly succeeded?: boolean
  /** Settles when the claimed turn finishes; rejects when it fails. */
  readonly done: Promise<void>
  /**
   * Drop the wait and settle it with no answer — when the send itself fails, or
   * a person's stop took the message back unread — so no turn's reply is
   * attributed to a message the engine never read.
   */
  cancel(): void
}

interface Round {
  hooks: AppChatRoundHooks
  resolve: () => void
  reject: (err: Error) => void
  settled: boolean
  succeeded?: boolean
  askedUser: boolean
}

/**
 * How long the engine may leave a dispatched message unclaimed while nothing
 * else is running.
 *
 * Only idle time counts, and idle means the engine is producing nothing at all
 * — not merely that it is producing something nobody claimed. A message queued
 * behind a turn working for minutes is not late, whether that turn answers an
 * earlier message or the digital human started it on its own.
 *
 * What this catches is a session that will never produce a turn at all — a
 * resume against a transcript a crashed process left broken, an engine that
 * failed to launch — which reports nothing, so the caller would otherwise wait
 * forever on a reply that can no longer arrive. Silence is the one outcome a
 * user cannot act on.
 */
const TURN_START_TIMEOUT_MS = 90_000

/**
 * Says only what the sink can actually establish: nothing came back and it
 * stopped waiting. Whether the engine took the message in is not observable
 * from here, so the wording claims neither delivery nor failure — and it does
 * not invite a resend, which would risk the work being done twice. A turn
 * arriving late is still persisted and delivered as an unsolicited one, so the
 * answer does reach the user if it ever comes.
 */
const NO_RESPONSE_MESSAGE =
  'No response to this message yet, so Halo stopped waiting on it. If it is picked up later, the reply still appears in this conversation.'

/** State rebuilt for every turn, solicited or not. */
interface TurnState {
  deliveryKey?: SdkReplyUsage['deliveryKey']
  accumulator: ReplyTextAccumulator
  progressParser: ProgressEventParser
  accepted: boolean
  cutPoint: TurnCutPoint
  /** Set when this turn asked the user a question (see escalation-cut.ts). */
  askedUser: boolean
  cutIssued: boolean
}

function newTurnState(): TurnState {
  return {
    accumulator: new ReplyTextAccumulator(),
    progressParser: new ProgressEventParser(),
    accepted: false,
    cutPoint: new TurnCutPoint(),
    askedUser: false,
    cutIssued: false,
  }
}

// ============================================
// Sink
// ============================================

class AppChatSink implements TurnSink {
  /** Input ids of the records this sink wrote, so a later stop can mark them. */
  private readonly inputIds = new WeakMap<TranscriptMessage, string>()
  private permissionIdentity: string | undefined
  private hasCurrentConfiguration: (() => boolean) | undefined
  private prepareInput: PrepareAppChatInput | undefined
  private readonly queue: Round[] = []
  private readonly liveRounds: Round[] = []
  private liveProgressObservers = 0
  private current: Round | null = null
  private turn: TurnState = newTurnState()
  private writer: SessionWriter | undefined
  private writerOpened = false
  private disposed = false

  get isDisposed(): boolean { return this.disposed }
  private turnStartTimer: ReturnType<typeof setTimeout> | null = null
  /**
   * Whether the engine is mid-turn — including a turn it started on its own,
   * which claims no round. Liveness is the question the deadline below asks,
   * and an unclaimed turn is proof of liveness just the same.
   */
  private turnRunning = false
  private readonly usageReply = trackUsageReply()

  constructor(
    private readonly appId: string,
    private readonly conversationId: string,
    private readonly runId: string,
    private readonly spacePath: string,
    private spaceId?: string,
  ) {}

  setSpaceId(spaceId: string): void { this.spaceId = spaceId }

  /** One detail event for the accepted batch; original records keep their source and arrival order. */
  announceLiveInputs(messages: TranscriptMessage[], live = true): void {
    if (this.disposed) return
    if (!messages.length) return
    if (!this.spaceId) {
      console.warn(`[AppChat][${this.appId}] Live inputs could not be announced: conversation=${this.conversationId} has no space identity`)
      return
    }
    emitAgentEvent('agent:input-arrived', this.spaceId, this.conversationId, { messages, live })
  }

  // ── Round lifecycle (caller side) ──────────────────────

  setTurnIdentity(identity: string, hasCurrentConfiguration?: () => boolean, prepareInput?: PrepareAppChatInput): void {
    this.permissionIdentity = identity
    this.hasCurrentConfiguration = hasCurrentConfiguration
    this.prepareInput = prepareInput
  }

  /** Preparation uses the active turn's captured model and restrictions, never current global selection. */
  prepareLiveInput(text: string, images?: ImageAttachment[]): PreparedAppChatInput | false {
    if (!this.getTurnIdentity() || !this.prepareInput) return false
    return this.prepareInput(text, images)
  }

  getTurnIdentity(): string | undefined {
    return this.hasCurrentConfiguration && !this.hasCurrentConfiguration() ? undefined : this.permissionIdentity
  }

  /** A person's stop ended the work these additions waited on and nothing more will answer them. */
  releaseLiveObservers(): void {
    const observers = this.takeLiveRounds()
    if (observers.length === 0) return
    for (const observer of observers) {
      observer.settled = true
      observer.resolve()
    }
    this.armTurnStartDeadline()
    emitRoundChange(this.conversationId)
  }

  canObserveLiveTurn(count: number): boolean {
    return this.liveRounds.length + count <= 128
  }

  /** A live addition awaits the result that consumes it without claiming a new native turn. */
  observeLiveTurn(hooks: AppChatRoundHooks): AppChatRoundHandle {
    if (this.disposed) throw new Error('The conversation writer was retired')
    let observer!: Round
    const done = new Promise<void>((resolve, reject) => {
      observer = { hooks, resolve, reject, settled: false, askedUser: false }
      this.liveRounds.push(observer)
      if (hooks.onProgress) this.liveProgressObservers += 1
    })
    void done.catch(() => {})
    this.armTurnStartDeadline()
    emitRoundChange(this.conversationId)
    return {
      done,
      get settled() { return observer.settled },
      get askedUser() { return observer.askedUser },
      cancel: () => {
        if (observer.settled) return
        observer.settled = true
        const index = this.liveRounds.indexOf(observer)
        if (index !== -1) {
          this.liveRounds.splice(index, 1)
          if (hooks.onProgress) this.liveProgressObservers -= 1
        }
        observer.resolve()
        this.armTurnStartDeadline()
        emitRoundChange(this.conversationId)
      },
    }
  }

  beginRound(hooks: AppChatRoundHooks): AppChatRoundHandle {
    if (this.disposed) throw new Error('The conversation writer was retired')
    let resolve!: () => void
    let reject!: (err: Error) => void
    const done = new Promise<void>((res, rej) => {
      resolve = res
      reject = rej
    })

    // Unlike every other settlement, the deadline below fires on its own clock
    // rather than in response to something the caller did, so it can reject
    // before a handler is attached. Claim the rejection here so that never
    // surfaces as an unhandled one; the caller's own await still sees it.
    void done.catch(() => {})

    const round: Round = { hooks, resolve, reject, settled: false, askedUser: false }
    this.queue.push(round)
    this.armTurnStartDeadline()

    return {
      done,
      get settled() { return round.settled },
      get askedUser() { return round.askedUser },
      get succeeded() { return round.succeeded },
      cancel: () => {
        if (round.settled) return
        round.settled = true
        const queued = this.queue.indexOf(round)
        if (queued !== -1) this.queue.splice(queued, 1)
        if (this.current === round) this.current = null
        resolve()
        this.armTurnStartDeadline()
        emitRoundChange(this.conversationId)
      },
    }
  }

  /**
   * Whether a message is awaiting its answer, or its turn is running.
   *
   * Abandoned slots do not count: nobody is waiting on them, and treating one
   * as live would leave the conversation looking permanently busy — which would
   * buffer every later message as a supplement instead of answering it.
   */
  hasActiveRound(): boolean {
    return this.current !== null || this.queue.some(round => !round.settled) || this.liveRounds.some(round => !round.settled)
  }

  /** Append original input and return its transient display record with the stored timestamp. */
  writeUserMessage(
    text: string,
    images?: ImageAttachment[],
    teamOrigin?: import('../../../shared/types/transcript').TeamInputOrigin,
    provenance?: TranscriptProvenance,
    references?: ContentReference[]
  ): TranscriptMessage {
    const written = this.getWriter()?.writeTrigger(text, images, teamOrigin, provenance, references)
    const metadata = {
      ...(teamOrigin ? { teamTriggerKind: teamOrigin.kind ?? 'human_message', correlationId: teamOrigin.correlationId } : {}),
      ...(teamOrigin?.author ? { teamInputAuthor: teamOrigin.author } : {}),
      ...(teamOrigin?.remote ? { remoteTeamInput: true as const } : {}),
      ...provenance?.metadata,
      ...(references?.length ? { references } : {}),
    }
    const record: TranscriptMessage = {
      id: `pending-live-${randomUUID()}`, role: roleForTranscriptSource(provenance?.source), content: text,
      timestamp: written ? written.timestamp : new Date().toISOString(),
      ...(provenance ? { source: provenance.source } : {}),
      ...(Object.keys(metadata).length ? { metadata } : {}),
      ...(images?.length ? { images } : {}),
    }
    if (written) this.inputIds.set(record, written.inputId)
    return record
  }

  /** Preserves record order, including a failed write whose stable identity is unavailable. */
  getRecordedInputIds(records: readonly TranscriptMessage[]): Array<string | undefined> {
    return records.map(record => this.inputIds.get(record))
  }

  /** A person's additions a stop left unread: marked in the record, and told to whoever shows this chat. */
  markInputsStopped(records: readonly TranscriptMessage[]): void {
    const stopped = records.map((record) => {
      const inputId = this.inputIds.get(record)
      if (inputId) this.getWriter()?.writeInputOutcome(inputId, 'stopped')
      else console.warn(`[AppChat][${this.appId}] Stopped input has no stored record to mark: conversation=${this.conversationId}`)
      return { ...record, metadata: { ...record.metadata, inputOutcome: 'stopped' as const } }
    })
    if (!stopped.length) return
    if (!this.spaceId) {
      console.warn(`[AppChat][${this.appId}] Stopped inputs could not be announced: conversation=${this.conversationId} has no space identity`)
      return
    }
    emitAgentEvent('agent:input-stopped', this.spaceId, this.conversationId, { messages: stopped })
  }

  /** A person's message a stop voided before it reached the engine stays in the record, marked. */
  writeStoppedInput(
    text: string,
    images?: ImageAttachment[],
    provenance?: TranscriptProvenance,
    references?: ContentReference[],
    teamOrigin?: import('../../../shared/types/transcript').TeamInputOrigin
  ): void {
    this.markInputsStopped([this.writeUserMessage(text, images, teamOrigin, provenance, references)])
  }

  /** Record a message the digital human pushed to this chat outside its turns (chat-record). */
  writePush(push: RecordedPush): void {
    const at = push.at ?? new Date().toISOString()
    this.getWriter()?.writePush({ ...push, at })
    this.announceLiveInputs([{
      id: `pending-live-${randomUUID()}`, role: 'assistant', source: 'push', content: push.text, timestamp: at,
      metadata: { pushVia: push.via, ...(push.by ? { pushedByAppId: push.by.appId, pushedByName: push.by.name } : {}) },
    }], this.turnRunning || hasPendingSessionInput(this.conversationId))
  }

  onContinuedFromRecord(): void {
    this.announceLiveInputs([this.writeUserMessage(CONTINUITY_NOTICE_TEXT, undefined, undefined, { source: 'continuity-notice' })], false)
  }

  /** A message failed before the engine created a turn to checkpoint. */
  writePreInitFailure(error: Error, teamTurnTimeoutMs?: number): void {
    this.getWriter()?.writeEvent({ type: 'turn_snapshot', content: '', thoughts: [], error: error.message, ...(teamTurnTimeoutMs ? { teamTurnTimeoutMs } : {}) })
  }

  /**
   * This turn asked the user a decision, so it ends as soon as the transcript
   * allows it. Called from the report tool while the turn is still running; the
   * cut itself happens in {@link onRawMessage}, which is the only place that can
   * see when the question's tool call is complete.
   */
  noteAskedUser(): void {
    this.turn.askedUser = true
  }

  // ── TurnSink ───────────────────────────────────────────

  onTurnStart(usage?: SdkReplyUsage): void {
    if (this.disposed) return
    this.turn = newTurnState()
    this.turn.deliveryKey = usage?.deliveryKey
    this.current = this.queue.shift() ?? null
    this.usageReply.reset(usage, parseNativeChatKey(this.conversationId) ? this.current?.hooks.personalInputId ?? null : undefined)
    this.turnRunning = true
    // The engine is producing again; whatever is still queued is waiting on
    // this turn rather than on a session that will never answer.
    this.clearTurnStartDeadline()
    emitRoundChange(this.conversationId)
  }

  onRawMessage(sdkMessage: unknown, resultContext?: StreamResult['tokenUsage']): void {
    if (this.disposed) return
    const message = sdkMessage as { type?: string }

    // The first message of the turn is the earliest proof the engine took our
    // input: before it, nothing entered the engine's history. An abandoned slot
    // has no caller left to tell.
    if (this.current && !this.current.settled && !this.turn.accepted) {
      this.turn.accepted = true
      try {
        this.current.hooks.onMessageAccepted?.()
      } catch (err) {
        console.error(`[AppChat][${this.appId}] onMessageAccepted callback error:`, err)
      }
    }

    // Persist SDK messages to JSONL for "View process" / reload recovery.
    //
    // We skip `stream_event` for both engines: token-level deltas are too
    // granular for JSONL (hundreds per response) and the engine adapters are
    // required to ALSO emit aggregate top-level `assistant`/`user` envelopes
    // (see services/agent/codex/event-normalizer.ts → aggregateBlock). The
    // aggregates are what session-transcript.convertEventsToMessages reconstructs
    // the chat history from. Engine-specific persistence gates here are a
    // protocol-conformance smell; if a future engine needs them, fix the engine
    // adapter, not this consumer.
    if (message?.type !== 'stream_event') {
      const writer = this.getWriter()
      if (writer) this.usageReply.record(writer, resultContext !== undefined && message.type === 'result'
        ? { ...message, _contextUsage: resultContext } : message as Record<string, unknown>)
    }

    // Accumulate assistant text for the reply. SDK assistant messages carry
    // complete text blocks in order, so the accumulator can track the last
    // contiguous run across a multi-step (text/tool_use) flow.
    this.turn.accumulator.feed(sdkMessage)

    const onProgress = this.current?.hooks.onProgress
    if (onProgress || this.liveProgressObservers > 0) {
      const progressEvent = this.turn.progressParser.feed(sdkMessage)
      if (progressEvent) {
        const notify = (handler: (event: ProgressEvent) => void) => {
          try {
            handler(progressEvent)
          } catch (err) {
            console.error(`[AppChat][${this.appId}] onProgress callback error:`, err)
          }
        }
        if (onProgress) notify(onProgress)
        if (this.liveProgressObservers > 0) {
          for (const observer of this.liveRounds) if (observer.hooks.onProgress) notify(observer.hooks.onProgress)
        }
      }
    }

    const onWork = this.current?.hooks.onWorkProgress
      ?? (this.liveRounds.length ? this.liveRounds.find(round => round.hooks.onWorkProgress)?.hooks.onWorkProgress : undefined)
    if (onWork) {
      try {
        for (const event of readWorkProgress(sdkMessage)) onWork(event)
      } catch (error) {
        console.error(`[AppChat][${this.appId}] Work progress callback failed: conversation=${this.conversationId}`, error)
      }
    }
    this.cutTurnIfItAskedUser(sdkMessage)
  }

  turnTermination(reason?: StreamResult['stopReason']) {
    if (this.current?.hooks.readTeamTurnTimeoutMs?.()) return 'deadline'
    if (this.turn.cutIssued && reason === 'internal') return 'question_delivered'
  }

  onTurnComplete(result: StreamResult): void {
    if (this.disposed) return
    try {
      this.completeTurn(result)
    } finally {
      this.turnRunning = false
        // Anything still queued is owed a turn of its own from here.
      this.armTurnStartDeadline()
      emitRoundChange(this.conversationId)
    }
  }

  onTurnError(error: Error, _turnStarted?: boolean, partial?: StreamResult): void {
    if (this.disposed) return
    try {
      if (partial) this.persistPartial(partial, error.message)
    } finally {
      const round = this.takeCurrentRound()
      round?.reject(error)
      for (const observer of this.takeLiveRounds()) observer.reject(error)
      this.turnRunning = false
        this.armTurnStartDeadline()
      emitRoundChange(this.conversationId)
    }
  }

  private completeTurn(reported: StreamResult): void {
    this.persistSessionId(reported)
    const result = this.treatOwnCutAsFinished(reported)
    const timeoutMs = this.current?.hooks.readTeamTurnTimeoutMs?.()
    const replyEnding = replyEndingOf(result)
    // Text streamed but cut off reaches no complete block line; the ending keeps what the reply had shown.
    if (timeoutMs || replyEnding) {
      const writer = this.getWriter()
      if (writer) this.usageReply.record(writer, { type: 'reply_ending', ...(timeoutMs ? { teamTurnTimeoutMs: timeoutMs } : { ending: replyEnding }), ...(result.hasMeaningfulContent ? { content: result.finalContent } : {}), ...(result.tokenUsage ? { _contextUsage: result.tokenUsage } : {}) })
    }

    // Raw aggregates define delivery independently of the live UI's streaming state.
    const accumulated = this.turn.accumulator.getReply()
    const replyContent = accumulated || result.finalContent
    const ending = turnEndingOf(result)

    const round = this.takeCurrentRound()
    if (round) {
      round.askedUser = this.turn.askedUser
      round.succeeded = !ending && !timeoutMs && !reported.wasAborted && !reported.hasErrorThought && !this.turn.askedUser
    }
    const observers = hasPendingSessionInput(this.conversationId) ? [] : this.takeLiveRounds()
    console.log(
      `[AppChat][${this.appId}] Turn complete (${round ? 'solicited' : 'autonomous'}): ` +
      `content=${replyContent.length} chars` +
      `${accumulated ? ' (from SDK message)' : ' (from streamResult)'}, ` +
      `thoughts=${result.thoughts.length}, tokens=${result.tokenUsage ? 'yes' : 'no'}` +
      `${ending ? `, ended=${ending.kind}` : ''}`
    )

    if (!round && !observers.some(observer => observer.hooks.onReply)) {
      this.deliverAutonomous(replyContent, ending)
    }

    // One turn, one chat, one reply: whoever asked first (the round) delivers
    // it; a message that joined the turn is answered by that same reply, so its
    // own onReply fires only when nothing else delivers it.
    let delivered = round ? this.settleReply(round, replyContent, ending, result) : false
    for (const observer of observers) {
      if (delivered && observer.hooks.onReply) {
        this.settleReply({ ...observer, hooks: { ...observer.hooks, onReply: undefined } }, replyContent, ending, result)
        observer.settled = true
        continue
      }
      delivered = this.settleReply(observer, replyContent, ending, result) || delivered
    }
  }

  private settleReply(round: Round, replyContent: string, ending: AppChatTurnEnding | undefined, result: StreamResult): boolean {
    round.settled = true

    if (replyContent.trim() || (replyContent && !round.hooks.replyOnEmpty)) {
      return this.reply(round, replyContent, ending)
    }

    // No content and the turn did not end cleanly: surface it as a failed round
    // so the caller can close out its transport. A user-initiated stop is not a
    // failure — the caller already tore its transport down. A cut-off turn says
    // so in a way its caller can tell from a model error.
    if (result.hasErrorThought || (!result.wasAborted && result.isInterrupted)) {
      round.reject(ending?.kind === 'failed' ? new Error(ending.error) : new AppChatTurnInterrupted())
      return false
    }

    // The step limit came before any text: the reply is that it stopped.
    if (ending) {
      return this.reply(round, '', ending)
    }
    if (round.hooks.replyOnEmpty && !result.wasAborted && !result.endedQuietly && !this.turn.askedUser) {
      return this.reply(round, '', undefined)
    }
    round.resolve()
    return false
  }

  private reply(round: Round, content: string, ending: AppChatTurnEnding | undefined): boolean {
    try {
      if (ending) round.hooks.onResult?.(content, ending)
      else round.hooks.onResult?.(content)
    } catch (err) {
      console.error(`[AppChat][${this.appId}] onResult callback error:`, err)
    }
    let delivered = false
    try {
      const onReply = round.hooks.onReply
      if (onReply) {
        const key = this.turn.deliveryKey
        delivered = (key ? onReply(content, ending, key) : ending ? onReply(content, ending) : onReply(content)) !== false
      }
    } catch (err) {
      console.error(`[AppChat][${this.appId}] onReply callback error:`, err)
      delivered = true
    }
    round.resolve()
    return delivered
  }

  onConsumerStopped(partial?: StreamResult): void {
    if (this.disposed) return
    try {
      if (partial) this.persistPartial(partial, 'Chat session ended before the reply completed.')
      else {
        const timeoutMs = (this.current ?? this.queue[0])?.hooks.readTeamTurnTimeoutMs?.()
        if (timeoutMs) this.writePreInitFailure(new Error(TEAM_TURN_TIMEOUT_ERROR), timeoutMs)
      }
    } finally {
      this.permissionIdentity = undefined
      this.hasCurrentConfiguration = undefined
      this.prepareInput = undefined
      this.turnRunning = false
        this.clearTurnStartDeadline()
      const pending = this.takeCurrentRound()
      pending?.reject(new Error('Chat session ended before the reply completed.'))
      for (const observer of this.takeLiveRounds()) observer.reject(new Error('Chat session ended before the added message was processed.'))
      while (this.queue.length > 0) {
        const round = this.queue.shift()!
        if (round.settled) continue
        round.settled = true
        round.reject(new Error('Chat session ended before the message was processed.'))
      }
      emitRoundChange(this.conversationId)
    }
  }

  /** Drop the sink's timer and held pushes so a discarded sink cannot outlive its conversation. */
  dispose(): void {
    if (this.disposed) return
    this.onConsumerStopped()
    this.disposed = true
    this.writer = undefined
    this.permissionIdentity = undefined
    this.hasCurrentConfiguration = undefined
    this.prepareInput = undefined
    this.clearTurnStartDeadline()
    for (const observer of this.takeLiveRounds()) observer.reject(new Error('Conversation was cleared before the added message was processed.'))
  }

  // ── Internals ──────────────────────────────────────────

  /**
   * Start the clock on a message the engine has not claimed, if one is waiting
   * and nothing is running. Idempotent — safe to call on every state change.
   */
  private armTurnStartDeadline(): void {
    this.clearTurnStartDeadline()
    if (this.disposed) return
    if (this.turnRunning || (this.queue.length === 0 && this.liveRounds.length === 0)) return

    this.turnStartTimer = setTimeout(() => {
      this.turnStartTimer = null
      const round = this.queue.find(r => !r.settled) ?? this.liveRounds.find(r => !r.settled)
      if (!round) return
      // Settled but deliberately LEFT IN THE QUEUE. Ownership here is decided by
      // order, and the turn this message was dispatched for may still arrive —
      // removing its place would hand its answer to whatever was sent next.
      // The slot stays as a marker nobody is waiting on; when the turn lands it
      // claims this slot and is delivered as an unsolicited reply.
      round.settled = true
      console.error(
        `[AppChat][${this.appId}] No turn started within ${TURN_START_TIMEOUT_MS / 1000}s ` +
        `of dispatch and no turn is running (conversation=${this.conversationId}) — ` +
        `giving up the wait; acceptance by the engine is unknown`
      )
      round.reject(new Error(NO_RESPONSE_MESSAGE))
      const observerIndex = this.liveRounds.indexOf(round)
      if (observerIndex !== -1) {
        this.liveRounds.splice(observerIndex, 1)
        if (round.hooks.onProgress) this.liveProgressObservers -= 1
      }
      // Whatever is behind it is owed a turn on the same terms.
      this.armTurnStartDeadline()
      emitRoundChange(this.conversationId)
    }, TURN_START_TIMEOUT_MS)

    // Never a reason to hold the process open.
    this.turnStartTimer.unref?.()
  }

  private clearTurnStartDeadline(): void {
    if (!this.turnStartTimer) return
    clearTimeout(this.turnStartTimer)
    this.turnStartTimer = null
  }

  /**
   * A turn this sink stopped once its question had gone out ended as intended,
   * so an error the engine reports while that stop lands is not its outcome.
   */
  private treatOwnCutAsFinished(result: StreamResult): StreamResult {
    if (this.turnTermination(result.stopReason) !== 'question_delivered' || !result.hasErrorThought) return result
    console.log(
      `[AppChat][${this.appId}] Turn ended after its question; engine report while stopping is not a failure: ` +
      `conversation=${this.conversationId} report="${String(result.errorThought?.content ?? '').slice(0, 200)}"`
    )
    return { ...result, hasErrorThought: false, errorThought: undefined }
  }

  /**
   * End a turn that raised an escalation, once its tool call is complete.
   *
   * Interrupting is what actually stops the engine; the round below settles on
   * its own when the stream ends, and the escalation has already been recorded
   * out of band, so no result is lost by cutting the turn short here.
   */
  private cutTurnIfItAskedUser(sdkMessage: unknown): void {
    const settled = this.turn.cutPoint.observe(sdkMessage)
    if (!settled || !this.turn.askedUser || this.turn.cutIssued) return

    this.turn.cutIssued = true
    console.log(
      `[AppChat][${this.appId}] Escalation raised — ending this turn ` +
      `(conversation=${this.conversationId}); the answer arrives as its own wake`
    )
    // The system ends this turn, not a person: unread input runs after it.
    void stopGeneration(this.conversationId, { reason: 'internal' }).catch((err) => {
      console.error(`[AppChat][${this.appId}] Could not end the turn after an escalation:`, err)
    })
  }

  private takeCurrentRound(): Round | null {
    const round = this.current
    this.current = null
    if (!round || round.settled) return null
    round.settled = true
    return round
  }

  private takeLiveRounds(): Round[] {
    this.liveProgressObservers = 0
    return this.liveRounds.splice(0)
  }

  private getWriter(): SessionWriter | undefined {
    if (this.disposed) {
      console.warn(`[AppChat][${this.appId}] Transcript write rejected after sink disposal: conversation=${this.conversationId}`)
      return undefined
    }
    if (!this.writerOpened) {
      this.writerOpened = true
      this.writer = this.spacePath
        ? openSessionWriter(this.spacePath, this.appId, this.runId)
        : undefined
    }
    return this.writer
  }

  private persistPartial(partial: StreamResult, error: string): void {
    this.persistSessionId(partial)
    const writer = this.getWriter()
    if (writer) this.usageReply.record(writer, {
      type: 'turn_snapshot',
      content: partial.hasMeaningfulContent ? partial.finalContent : '',
      thoughts: partial.thoughts,
      tokenUsage: partial.tokenUsage,
      error,
      teamTurnTimeoutMs: this.current?.hooks.readTeamTurnTimeoutMs?.(),
    })
  }

  private persistSessionId(result: StreamResult): void {
    if (this.disposed) return
    if (!result.capturedSessionId || !this.spacePath) return
    if (!result.engineId) saveChatSessionId(this.spacePath, this.appId, this.runId, result.capturedSessionId)

    // A local session created via "continue in client" carries a pending
    // resume-and-fork marker. The captured id is the NEW forked session, so the
    // marker has done its job; later messages resume normally. No-op elsewhere.
    const parsed = parseAppChatKey(this.conversationId)
    if (parsed?.channel === LOCAL_SESSION_CHANNEL) {
      getImSessionRegistry()?.clearPendingResume(this.appId, parsed.channel, parsed.chatId)
    }
  }

  /**
   * Deliver a turn nobody is waiting for. Native and HTTP sessions need nothing:
   * the transcript plus the agent:* events already reached the client. An IM
   * chat has no live listener, so the text is pushed to it — noting a stop
   * short, since nobody asked and nothing else would tell.
   */
  private deliverAutonomous(replyContent: string, ending: AppChatTurnEnding | undefined): void {
    const written = replyContent.trim()
    if (!written) return
    const text = ending ? imTurnReply(written, ending) : written

    const parsed = parseAppChatKey(this.conversationId)
    if (!parsed || classifySessionSource(parsed.channel) !== 'im') return

    const session = getImSessionRegistry()?.findSession(this.appId, parsed.channel, parsed.chatId)
    const instance = session?.instanceId
      ? getActiveImChannelManager()?.getInstance(session.instanceId)
      : undefined
    if (!instance) {
      console.warn(
        `[AppChat][${this.appId}] Autonomous turn not delivered — no live channel ` +
        `instance for ${this.conversationId}`
      )
      return
    }

    try {
      instance.pushToChat(parsed.chatId, text, parsed.chatType)
      console.log(`[AppChat][${this.appId}] Autonomous turn pushed to ${this.conversationId}`)
    } catch (err) {
      console.error(`[AppChat][${this.appId}] Autonomous turn push failed:`, err)
    }
  }
}

// ============================================
// Registry
// ============================================

/**
 * One sink per conversation, outliving the V2 sessions beneath it: a session
 * rebuild (credential change, idle timeout, crash) must not orphan the rounds
 * queued against that conversation.
 */
const sinks = new Map<string, AppChatSink>()
const lastUsedAt = new Map<string, number>()

/** A sink idle this long, with no round and no resident session, is released. */
export const SINK_IDLE_RELEASE_MS = 60 * 60 * 1000
const SINK_SWEEP_INTERVAL_MS = 10 * 60 * 1000
let lastSweepAt = 0

/**
 * Release sinks of conversations nobody has touched for an hour. A sink is only
 * released when it has no round in flight and its conversation holds no
 * resident session (whose consumer writes into it); the next message builds a
 * fresh one, as after a history wipe.
 */
export function sweepIdleAppChatSinks(
  hasResidentSession: (conversationId: string) => boolean,
  now = Date.now(),
): number {
  let released = 0
  for (const [conversationId, sink] of sinks) {
    if (now - (lastUsedAt.get(conversationId) ?? 0) < SINK_IDLE_RELEASE_MS) continue
    if (sink.hasActiveRound() || hasResidentSession(conversationId)) continue
    disposeAppChatSink(conversationId)
    released += 1
  }
  return released
}

function maybeSweep(now: number): void {
  if (now - lastSweepAt < SINK_SWEEP_INTERVAL_MS) return
  lastSweepAt = now
  const resident = new Set(listResidentSessions().map(s => s.conversationId))
  const released = sweepIdleAppChatSinks(id => resident.has(id), now)
  if (released > 0) console.log(`[AppChat] Released ${released} idle chat sink(s); ${sinks.size} remain`)
}

export function getAppChatSink(params: {
  appId: string
  conversationId: string
  runId: string
  spacePath: string
  spaceId?: string
}): AppChatSink {
  const now = Date.now()
  maybeSweep(now)
  lastUsedAt.set(params.conversationId, now)
  const existing = sinks.get(params.conversationId)
  if (existing) {
    if (params.spaceId) existing.setSpaceId(params.spaceId)
    return existing
  }

  const sink = new AppChatSink(params.appId, params.conversationId, params.runId, params.spacePath, params.spaceId)
  sinks.set(params.conversationId, sink)
  return sink
}

/**
 * The sink of a conversation that already has one, without creating it. For a
 * caller that is adding to a turn in flight rather than starting one, and so
 * has none of the identity a new sink would need.
 */
export function peekAppChatSink(conversationId: string): AppChatSink | undefined {
  return sinks.get(conversationId)
}

/** Binding writes belong to the consumer being created, not the longer-lived chat sink. */
export function bindAppChatEngine(sink: TurnSink & { readonly isDisposed?: boolean }, options: {
  spacePath: string
  appId: string
  runId: string
  engineId: EngineId
  expected: ChatEngineState
}): TurnSink {
  let expected = options.expected
  const persist = (result: StreamResult): StreamResult => {
    const owned = { ...result, engineId: result.engineId ?? options.engineId }
    if (sink.isDisposed || !owned.capturedSessionId || !options.spacePath) return owned
    if (owned.engineId !== options.engineId) {
      console.warn('[AppChat] Session binding rejected a different consumer engine', { appId: options.appId, runId: options.runId, engineId: owned.engineId })
      return { ...owned, capturedSessionId: undefined }
    }
    if (expected.binding?.engineId === owned.engineId && expected.binding.sessionId === owned.capturedSessionId) return owned
    const useCurrentInstructions = owned.engineId === 'anthropic' && !!expected.sessionId && expected.useCurrentInstructions
    const binding: ChatEngineBinding = { version: 1, engineId: owned.engineId, sessionId: owned.capturedSessionId,
      ...(useCurrentInstructions ? { useCurrentInstructions: true } : {}) }
    if (!saveChatEngineBinding(options.spacePath, options.appId, options.runId, binding, expected)) {
      return { ...owned, capturedSessionId: undefined }
    }
    expected = { sessionId: binding.sessionId, binding, ...(useCurrentInstructions ? { useCurrentInstructions: true } : {}) }
    return owned
  }
  return {
    onTurnStart: usage => sink.onTurnStart?.(usage),
    turnTermination: reason => sink.turnTermination?.(reason),
    onRawMessage: (message, resultContext) => sink.onRawMessage?.(message, resultContext),
    onTurnComplete: result => sink.onTurnComplete(persist(result)),
    onTurnError: (error, started, partial) => sink.onTurnError?.(error, started, partial ? persist(partial) : undefined),
    onConsumerStopped: partial => sink.onConsumerStopped?.(partial ? persist(partial) : undefined),
    onContinuedFromRecord: () => sink.onContinuedFromRecord?.(),
  }
}

/** Whether a conversation has a message awaiting its answer. */
export function hasActiveAppChatRound(conversationId: string): boolean {
  return sinks.get(conversationId)?.hasActiveRound() ?? false
}

const roundChangeListeners = new Set<(conversationId: string) => void>()

/**
 * Be told whenever a conversation's turn starts, or one of its rounds settles or
 * is dropped — the moments its "awaiting an answer" state can change.
 *
 * @returns unsubscribe
 */
export function onAppChatRoundChange(listener: (conversationId: string) => void): () => void {
  roundChangeListeners.add(listener)
  return () => {
    roundChangeListeners.delete(listener)
  }
}

function emitRoundChange(conversationId: string): void {
  for (const listener of Array.from(roundChangeListeners)) {
    try {
      listener(conversationId)
    } catch (err) {
      console.error(`[AppChat] Round change listener failed for ${conversationId}:`, err)
    }
  }
}

/** Conversations that currently have a round in flight. */
/** Includes idle and push-only writers that relocation must retire as well. */
export function getAppChatSinkConversationIds(): string[] {
  return [...sinks.keys()]
}

export function getConversationsWithActiveRound(): string[] {
  const ids: string[] = []
  for (const [conversationId, sink] of sinks) {
    if (sink.hasActiveRound()) ids.push(conversationId)
  }
  return ids
}

/**
 * Drop a conversation's sink. Called when its history is wiped or the session
 * is deleted — the next message builds a fresh one.
 */
export function disposeAppChatSink(conversationId: string): void {
  sinks.get(conversationId)?.dispose()
  sinks.delete(conversationId)
  lastUsedAt.delete(conversationId)
}

export type { AppChatSink }
