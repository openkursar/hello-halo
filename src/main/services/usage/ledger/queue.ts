import { randomUUID } from 'node:crypto'
import { materializeFact, type UsageFact } from '../facts'

export const BATCH_COUNT = 200
export const BATCH_BYTES = 256 * 1024
const LIMIT_COUNT = 5_000
const LIMIT_BYTES = 8 * 1024 * 1024
const PROFILE_COUNT = LIMIT_COUNT * .6
const DETAIL_COUNT = LIMIT_COUNT * .8
const RESERVED_GAPS = 16
const RESERVED_BYTES = 16 * 1024
const CORE = new Set<UsageFact['kind']>(['activity_started', 'activity_resumed', 'activity_ended', 'segment_started', 'segment_ended',
  'activity_linked', 'model_attempt', 'model_dispatch', 'recording_gap', 'decision_opened', 'decision_closed'])
interface Entry { fact: UsageFact; bytes: number; liveDispatch?: string }
type Gap = Pick<UsageFact<'recording_gap'>, 'payload' | 'telemetry'>

// Charge the wire shape before IPC. Reject oversized or malformed trees without serializing them.
export function estimatedBytes(value: unknown, depth = 0): number {
  if (value === null || value === undefined) return 5
  if (typeof value === 'boolean') return 5
  if (typeof value === 'number') return Number.isFinite(value) ? 24 : Infinity
  if (typeof value === 'string') {
    if (value.length > 1024) return Infinity
    return 4 + (/[^\x20-\x7e]|["\\]/.test(value) ? value.length * 6 : value.length)
  }
  if (typeof value !== 'object' || depth > 8) return Infinity
  const array = Array.isArray(value)
  if (array && value.length > 64) return Infinity
  let bytes = 8
  let count = 0
  for (const key in value) {
    if (++count > 64 || key.length > 128) return Infinity
    bytes += (array ? 1 : 4 + key.length) + estimatedBytes((value as Record<string, unknown>)[key], depth + 1)
    if (bytes > BATCH_BYTES) return Infinity
  }
  return bytes
}

export function createFactQueue() {
  let bytes = 0
  let inFlight = 0
  const entries: Entry[] = []
  const gaps = new Map<string, Gap>()

  const warned = new Set<string>()
  function lose(reason: string, at: number, telemetry?: Gap['telemetry'], count: number | null = 1) {
    if (gaps.size >= RESERVED_GAPS - 1 && !gaps.has(reason)) reason = 'write_failed'
    const gap = gaps.get(reason)
    if (gap) {
      const payload = gap.payload
      payload.from = Math.min(payload.from, at)
      payload.to = Math.max(payload.to, at)
      payload.knownLost = payload.knownLost === null || count === null ? null : payload.knownLost + count
      if (gap.telemetry !== telemetry) gap.telemetry = undefined
    } else {
      if (!warned.has(reason)) console.warn('[Usage] Dropped usage evidence', { reason })
      if (warned.size < RESERVED_GAPS) warned.add(reason)
      gaps.set(reason, { payload: { reason, from: at, to: at, knownLost: count }, telemetry })
    }
  }
  function admit(fact: UsageFact, liveDispatch?: string) {
    if (fact.kind === 'model_attempt' && fact.payload.inputProfile && (entries.length >= PROFILE_COUNT || bytes >= LIMIT_BYTES * .6)) {
      const profile = fact.payload.inputProfile
      const inputProfile = entries.length >= DETAIL_COUNT || bytes >= LIMIT_BYTES * .8 ? undefined
        : { ...profile, sources: [], coverage: 'partial' as const, flags: [...profile.flags, 'overflow'] }
      if (!inputProfile || profile.sources.length) {
        lose(inputProfile ? 'sources_overflow' : 'profile_overflow', fact.occurredAt, fact.telemetry)
        fact = { ...fact, payload: { ...fact.payload, inputProfile } }
      }
    }
    if (!CORE.has(fact.kind) && (entries.length >= DETAIL_COUNT || bytes >= LIMIT_BYTES * .8)) {
      lose('detail_overflow', fact.occurredAt, fact.telemetry)
      return
    }
    const size = estimatedBytes(fact) + 8 + (liveDispatch ? estimatedBytes(liveDispatch) : 0)
    if (size > BATCH_BYTES - 1024) { lose('invalid_fact', fact.observedAt, fact.telemetry); return }
    if (entries.length >= LIMIT_COUNT - RESERVED_GAPS || bytes + size > LIMIT_BYTES - RESERVED_BYTES) {
      lose('queue_overflow', fact.occurredAt, fact.telemetry)
      return
    }
    entries.push({ fact, bytes: size, liveDispatch })
    bytes += size
  }
  function batch() {
    if (!inFlight) {
      for (const [reason, gap] of gaps) {
        const fact = materializeFact({ kind: 'recording_gap', eventId: `gap:${randomUUID()}`, ...gap })
        const size = estimatedBytes(fact) + 8
        if (entries.length >= LIMIT_COUNT || bytes + size > LIMIT_BYTES) break
        entries.push({ fact, bytes: size })
        bytes += size
        gaps.delete(reason)
      }
      let size = 1024
      for (const entry of entries) {
        if (inFlight === BATCH_COUNT || size + entry.bytes > BATCH_BYTES) break
        size += entry.bytes
        inFlight++
      }
    }
    // Keep admission separate from replayable facts, including across a lost writer ACK.
    let liveDispatches: (string | undefined)[] | undefined
    const facts = entries.slice(0, inFlight).map((entry, index) => {
      if (entry.liveDispatch) (liveDispatches ??= [])[index] = entry.liveDispatch
      return entry.fact
    })
    return { facts, liveDispatches }
  }
  function settle(failure?: string) {
    for (const entry of entries.splice(0, inFlight)) {
      bytes -= entry.bytes
      if (failure) {
        const { fact } = entry
        if (fact.kind === 'recording_gap') {
          const { reason, from, to, knownLost } = fact.payload
          lose(reason, from, fact.telemetry, knownLost)
          lose(reason, to, fact.telemetry, 0)
        } else lose(failure, fact.occurredAt, fact.telemetry)
      }
    }
    inFlight = 0
    if (!entries.length && !gaps.size) warned.clear()
  }
  function reset() { entries.length = 0; bytes = 0; inFlight = 0; gaps.clear(); warned.clear() }
  return { admit, batch, settle, reset, lose, get bytes() { return bytes }, get count() { return entries.length },
    get pending() { return entries.length > 0 || gaps.size > 0 }, get fullBatch() { return entries.length >= BATCH_COUNT || bytes >= BATCH_BYTES } }
}
