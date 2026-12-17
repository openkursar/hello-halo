/**
 * Agent Module - Turn Sink
 *
 * Where a consumed turn's output goes.
 *
 * The session consumer owns turn *consumption*: one persistent loop per V2
 * session that keeps re-entering `stream()`, so CC output is never left unread
 * between turns. What a finished turn *means* is surface-specific — a space
 * conversation persists through conversation.service and renders in the chat
 * UI; a digital human persists to JSONL and may owe a reply to an IM channel.
 * A TurnSink is that second half.
 *
 * Keeping the split here is what allows every chat entry point to share one
 * consumption model: a new entry point supplies a sink, never its own loop.
 */

import type { EngineId } from '../../../shared/types/engine'
import type { StreamResult } from './stream-processor'
import type { SdkReplyUsage } from './sdk-frame-observer'

export interface TurnSink {
  /**
   * CC acknowledged a turn (`system:init`). Always precedes that turn's
   * `onRawMessage` calls; a stream that never inits never reaches the other
   * hooks either.
   */
  onTurnStart?(usage?: SdkReplyUsage): void

  /** A termination the owner of this round confirmed, not an inference from the engine's error. */
  turnTermination?(stopReason?: StreamResult['stopReason']): 'deadline' | 'question_delivered' | undefined

  /** Every raw frame in order; a result also carries the same context reading as turn completion. */
  onRawMessage?(sdkMessage: unknown, resultContext?: StreamResult['tokenUsage']): void

  /**
   * The turn's stream ended. Also reached for aborted and error-carrying
   * streams — inspect the result flags rather than assuming success.
   */
  onTurnComplete(result: StreamResult): void

  /**
   * Whether a turn that ended normally without writing anything may simply end
   * instead of being reported as an empty response: true when no person's
   * message awaits this turn's answer. Asked only for such a turn, before
   * `onTurnComplete`; a sink without it keeps the report.
   */
  acceptsQuietEnd?(): boolean

  /**
   * The turn threw instead of completing.
   *
   * @param turnStarted whether `onTurnStart` had fired for this turn — false
   *   means the failure happened before CC acknowledged anything, so no
   *   turn-scoped state exists to update.
   * @param partial received output from that acknowledged turn, before the failure.
   */
  onTurnError?(error: Error, turnStarted: boolean, partial?: StreamResult): void

  /**
   * Called once on synchronous retirement or natural loop exit. No turn from
   * this consumer can reach the sink afterward, including delayed stream output.
   * Persist the acknowledged partial turn and settle outstanding promises before
   * a successor can enqueue new rounds.
   */
  onConsumerStopped?(partial?: StreamResult): void

  /**
   * The engine could not restore its own record of the earlier turns, and the
   * input about to be sent carries this conversation's transcript instead.
   * Record a notice for whoever reads the conversation in Halo; never deliver
   * it to a remote party. Called before that input is sent.
   */
  onContinuedFromRecord?(): void
}

/** Bind completion identity when the consumer is created, including its retirement paths. */
export function bindSinkToEngine(sink: TurnSink, engineId: EngineId): TurnSink {
  const stamp = (result: StreamResult): StreamResult => ({ ...result, engineId })
  return {
    onTurnStart: usage => sink.onTurnStart?.(usage),
    turnTermination: reason => sink.turnTermination?.(reason),
    onRawMessage: (message, resultContext) => sink.onRawMessage?.(message, resultContext),
    onTurnComplete: result => sink.onTurnComplete(stamp(result)),
    acceptsQuietEnd: () => sink.acceptsQuietEnd?.() === true,
    onTurnError: (error, started, partial) => sink.onTurnError?.(error, started, partial && stamp(partial)),
    onConsumerStopped: partial => sink.onConsumerStopped?.(partial && stamp(partial)),
    onContinuedFromRecord: () => sink.onContinuedFromRecord?.(),
  }
}
