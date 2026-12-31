import type { InputSegment } from '@hello-halo/agent-sdk'
import type { EngineId } from '../../../shared/types/engine'
import type { TranscriptProvenance } from '../../../shared/types/transcript'
import { USAGE_HOST_SOURCES as sources } from '../../../shared/types/usage'
import { isInputProfileEnabled, onInputProfileChange } from '../../foundation/usage-config'

export type { InputSegment }

type Source = keyof typeof sources
const MAX_SEGMENTS = 64

/** Local delivery metadata describes the input, not who may act on it. */
export function teamInputSource(kind: string | undefined, humanAnswer = false): Source {
  if (humanAnswer) return 'decision'
  switch (kind) {
    case 'member_stopped': return 'report'
    case 'periodic_check': return 'check'
    case 'run_start': return 'task'
    case 'human_message': return 'user'
    case 'message': return 'collaboration'
    default: return 'context'
  }
}

/** Use the producer's provenance alongside the framed model input, never the raw transcript length. */
export function deliveredInputSource(provenance: TranscriptProvenance): Source {
  if (provenance.source === 'cross-conversation') return 'collaboration'
  if (provenance.source !== 'team-message') return 'context'
  return teamInputSource(provenance.metadata?.teamTriggerKind, provenance.metadata?.teamHumanAnswer)
}

/** Both conversation sources join the same authorized messages with a blank line. */
export function describeDeliveredInputs(text: string, messages: readonly { turnInput: string; record: TranscriptProvenance }[]): InputSegment[] | undefined {
  if (!isInputProfileEnabled()) return
  const profile = new InputProfile()
  if (messages.length > MAX_SEGMENTS) profile.add('context', text)
  else messages.forEach(({ turnInput, record }, index) => {
    if (index) profile.add('context', '\n\n')
    profile.add(deliveredInputSource(record), turnInput)
  })
  return profile.result(text)
}

/** Public prompt-builder contract. Positions refer to the original text, never a second rendering. */
export function inputProfile(engine: EngineId | undefined): InputProfile | undefined {
  if (engine === 'halo' && isInputProfileEnabled()) return new InputProfile()
}

export class InputProfile {
  private readonly segments: InputSegment[] = []
  private offset = 0

  add(source: Source, text: string): void {
    this.advance(source, text.length)
  }

  advance(source: Source, length: number): void {
    if (length <= 0) return
    const start = this.offset
    this.offset += length
    const [category, ref] = sources[source]
    const last = this.segments.at(-1)
    if (last?.ref === ref) last.end = this.offset
    else if (this.segments.length < MAX_SEGMENTS) this.segments.push({ start, end: this.offset, category, ref })
    else {
      // Keep the suffix measurable without falsely attributing it to the last retained source.
      this.segments[MAX_SEGMENTS - 1] = { start: last!.start, end: this.offset, category: 'host' }
    }
  }

  section(source: Source, text: string, separator = '\n\n---\n\n'): void {
    if (!text) return
    if (this.offset) this.add(source, separator)
    this.add(source, text)
  }

  append(text: string, ranges?: readonly InputSegment[], fallback: Source = 'context'): void {
    if (!ranges?.length || ranges.length + this.segments.length > MAX_SEGMENTS) return this.add(fallback, text)
    for (const range of ranges) this.segments.push({ ...range, start: range.start + this.offset, end: range.end + this.offset })
    this.offset += text.length
  }

  result(text: string): InputSegment[] | undefined {
    if (!isInputProfileEnabled() || !text.length) return
    if (this.offset !== text.length) {
      console.warn('[Agent] Input composition ranges discarded: assembled length changed')
      return [{ start: 0, end: text.length, category: 'host' }]
    }
    return this.segments
  }
}

export function handoffSegments(ranges: InputSegment[] | undefined, length: number, separateBlock: boolean): InputSegment[] | undefined {
  if (!ranges || !isInputProfileEnabled()) return
  const [category, ref] = sources.history
  const tail = ranges.length < MAX_SEGMENTS ? ranges : [{ start: 0, end: ranges.at(-1)!.end, category: 'host' as const }]
  return [{ start: 0, end: length, category, ref }, ...tail.map(range => separateBlock
    ? { ...range, block: (range.block ?? 0) + 1 }
    : { ...range, start: range.start + length, end: range.end + length })]
}

/** The SDK applies the observation control at the request boundary, not the next user turn. */
export function watchInputProfile(session: { setInputProfile?(enabled: boolean): Promise<void> }, initial: boolean): () => void {
  const update = (enabled: boolean) => {
    const failed = () => console.warn('[Agent] Could not change input composition on a live session')
    try { void session.setInputProfile?.(enabled).catch(failed) } catch { failed() }
  }
  const current = isInputProfileEnabled()
  if (initial !== current) update(current)
  return onInputProfileChange(update)
}
