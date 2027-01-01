/**
 * Observability — normalized trace model.
 *
 * The single source of truth between the engine-agnostic turn observer
 * (observer.ts) and the exporters (langfuse-exporter.ts / otlp-exporter.ts).
 * Everything here is engine-independent: every engine adapter already
 * normalizes its native protocol into the CC frame shape before the stream
 * processor runs, so the observer never needs to know which engine produced
 * a frame.
 *
 * Missing-information contract (do NOT "fix" these in exporters — the shapes
 * below are deliberate, and the code comments are the spec):
 * - No token usage observed -> `usage` is absent. Langfuse then shows nothing
 *   for usage; never synthesize zeros.
 * - No tool input captured -> `input` is absent; only name/status ship.
 * - Engine reports whole-output only (no per-call split) -> the observer
 *   synthesizes exactly ONE generation for the whole turn. That is a faithful
 *   representation, not a bug.
 */

/** Token accounting for one model call. All counts are tokens. */
export interface NormalizedUsage {
  input: number
  output: number
  total: number
  cacheRead?: number
  cacheCreation?: number
}

/** One model call (a "generation" in Langfuse terms). */
export interface NormalizedGeneration {
  /**
   * Globally unique id, embeds the trace id (`${traceId}-gen-${n}`). Required
   * because observation-create with an existing id is IGNORED rather than
   * updated — retries must reuse the same id and never collide across traces.
   */
  id: string
  traceId: string
  /** Model identifier as reported by the engine; absent when never seen. */
  model?: string
  startedAt: string
  endedAt?: string
  /**
   * Prompt material when known. Kept unstructured: the shapes differ per
   * engine and surface, and fabricating a chat schema would be worse than
   * omitting it.
   */
  input?: unknown
  /** The call's answer text (accumulated text blocks). */
  output?: string
  /** Reasoning text, stored only when the engine exposed it. */
  thinking?: string
  /** Absent when the engine reported no usage — see contract above. */
  usage?: NormalizedUsage
}

/** One tool execution. Parented to the generation whose block requested it. */
export interface NormalizedToolCall {
  /** Globally unique id; embeds trace and generation ids. */
  id: string
  traceId: string
  /** Owning generation; absent only for orphaned results. */
  generationId?: string
  name: string
  startedAt: string
  endedAt?: string
  /** Absent when no input JSON was captured (see contract above). */
  input?: unknown
  output?: string
  isError?: boolean
}

/** One user turn — the trace root. */
export interface NormalizedTrace {
  /** Langfuse trace id; generated fresh per turn. */
  id: string
  /**
   * Trace name: first line of the answer when there is one, else the first
   * line of the question, else a neutral fallback.
   */
  name: string
  startedAt: string
  endedAt?: string
  /** The user's prompt text when the stream carried it (may be absent for consumer-sent turns). */
  input?: string
  /** Final reply text. */
  output?: string
  /** Engine session id when captured (init/result frames). */
  sessionId?: string
  /**
   * Deliberately unused for now: Halo turns can run for a guest over IM/HTTP
   * and no stable end-user identifier crosses the engine boundary. Absent,
   * not fabricated.
   */
  userId?: string
  tags?: string[]
  /**
   * Fixed metadata, written on every trace — `engine` is the key filter/
   * debugging field and is always set (falls back to 'unknown' only when a
   * caller truly never told us the engine). `status` records how the turn
   * ended for triage.
   */
  metadata: {
    engine: string
    status?: 'ok' | 'aborted' | 'interrupted' | 'quiet'
    engineVersion?: string
    appId?: string
    spaceId: string
    channel?: string
  }
  generations: NormalizedGeneration[]
  toolCalls: NormalizedToolCall[]
}
