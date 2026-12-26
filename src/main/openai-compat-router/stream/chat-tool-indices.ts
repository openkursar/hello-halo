import { toolInputObject } from '../converters/tool-input'
import type { OpenAIChatToolCallDelta, StreamToolCallState } from '../types'

type IndexedCall = OpenAIChatToolCallDelta & { index: number }
type KnownCall = Pick<StreamToolCallState, 'id' | 'arguments'>

function unfinished(call: KnownCall): boolean {
  const args = call.arguments
  return !args || !args.trimEnd().endsWith('}') || !toolInputObject(args)
}

/** Position is meaningful only for an entire row in header order, not after a swap or a repeated ID. */
function matchRemaining(indices: (number | undefined)[], claimed: Set<number>, known: ReadonlyMap<number, KnownCall>, calls: OpenAIChatToolCallDelta[]): boolean {
  const position = indices.indexOf(undefined)
  const single = indices.lastIndexOf(undefined) === position
  const row = Array.from(known.keys())
  const match = (slots: number[]) => {
    if (single) {
      const free = slots.filter(index => !claimed.has(index))
      if (free.length !== 1) return false
      indices[position] = free[0]
    } else {
      if (slots.length !== indices.length || indices.some((index, i) => index != null && index !== slots[i])) return false
      for (const [i, index] of slots.entries()) indices[i] ??= index
    }
    return true
  }
  if (match(row)) return true
  // Completed neighbors may omit argument deltas, but their signatures can still arrive late.
  if (calls.some((call, i) => indices[i] == null && call.extra_content?.google?.thought_signature && !call.function?.arguments)) return false
  return match(row.filter(index => claimed.has(index) || unfinished(known.get(index)!)))
}

export function indexChatCalls(calls: OpenAIChatToolCallDelta[], known: ReadonlyMap<number, KnownCall>): IndexedCall[] | undefined {
  if (calls.every(call => call?.index != null)) return calls as IndexedCall[]
  if (calls.length === 1 && known.size === 1) {
    const call = calls[0]
    if (!call || typeof call !== 'object' || Array.isArray(call)) return
    if (!call.id) return [{ ...call, index: known.keys().next().value! }]
  }

  const byId = new Map<string, number>()
  const claimed = new Set<number>()
  for (const [index, call] of known) {
    if (call.id) byId.set(call.id, index)
  }
  // An explicit index can identify an earlier fragment of the same ID in this event.
  for (const call of calls) {
    if (!call || typeof call !== 'object' || Array.isArray(call)) return
    if (call.index == null) continue
    claimed.add(call.index)
    if (call.id) {
      if (byId.has(call.id) && byId.get(call.id) !== call.index) return
      byId.set(call.id, call.index)
    }
  }

  const awaitingId: number[] = []
  for (const [index, call] of known) {
    if (!call.id && !claimed.has(index)) awaitingId.push(index)
  }
  if (awaitingId.length === 1) {
    let lateId: string | undefined
    for (const { id } of calls) {
      if (!id || byId.has(id)) continue
      if (lateId && lateId !== id) return
      lateId = id
    }
    if (lateId) byId.set(lateId, awaitingId[0])
  }

  let next = 0
  const indices = calls.map(call => {
    let index = call.index ?? (call.id ? byId.get(call.id) : undefined)
    if (index == null && (!known.size || (call.id && !awaitingId.length))) {
      while (known.has(next) || claimed.has(next)) next++
      index = next++
      if (call.id) byId.set(call.id, index)
    }
    if (index != null) claimed.add(index)
    return index
  })
  if (indices.includes(undefined) && !matchRemaining(indices, claimed, known, calls)) return
  return calls.map((call, position) => ({ ...call, index: indices[position]! }))
}
