import { api } from '../../api'
import type { Message } from '../../types'
import { readReplyEnding, readTeamTurnTimeoutMs } from '../../../shared/reply-ending'
import { readTeamInputAuthor } from '../../../shared/transcript'
import { readTeamTimeoutNotice, type SerializedTeamTimeoutNotice } from '../../../shared/apps/team-turn-timeout'

type HistoryResult = Awaited<ReturnType<typeof api.teamChatMessages>>
type HistorySource = { readers: number; messages: Message[] | null; cursor: number; dirty: boolean; pending?: Promise<HistoryResult> }
const sources = new Map<string, HistorySource>()
/**
 * Transcripts whose last reader left, newest last. Kept so returning to a member
 * repaints from what was last on screen instead of blanking to a spinner — and
 * so the refetch that follows is an incremental tail pull rather than a full
 * re-read. Bounded by count: a transcript carries every tool result of a run, so
 * this is a small convenience cache, never a store.
 */
const retired = new Map<string, HistorySource>()
const RETIRED_LIMIT = 5
const keyFor = (appId: string, spaceId: string, teamId: string, epochId: string) => JSON.stringify([appId, spaceId, teamId, epochId])
function sourceFor(key: string) {
  let source = sources.get(key)
  if (!source) {
    source = retired.get(key) ?? { readers: 0, messages: null, cursor: 0, dirty: false }
    retired.delete(key)
    sources.set(key, source)
  }
  return source
}

/** Move a reader-less source to the bounded keep-warm set, evicting the oldest. */
function retire(key: string, source: HistorySource) {
  if (source.readers > 0 || sources.get(key) !== source) return
  sources.delete(key)
  if (!source.messages) return
  retired.set(key, source)
  for (const oldest of retired.keys()) {
    if (retired.size <= RETIRED_LIMIT) break
    retired.delete(oldest)
  }
}

/** A transcript is observed by at least one team surface until the release runs. */
export function retainTeamSessionHistory(appId: string, spaceId: string, teamId: string, epochId: string) {
  const key = keyFor(appId, spaceId, teamId, epochId)
  const source = sourceFor(key)
  source.readers++
  return () => {
    source.readers--
    retire(key, source)
  }
}

/**
 * The transcript last shown for this session, if still held — the first paint a
 * surface can render synchronously while its refetch is in flight.
 */
export function peekTeamSessionHistory(appId: string, spaceId: string, teamId: string, epochId: string): Message[] | null {
  const key = keyFor(appId, spaceId, teamId, epochId)
  return (sources.get(key) ?? retired.get(key))?.messages ?? null
}

type HistoryRow = Message & { seq?: number; ts?: number }

const REMOTE_ROW_ID = 'remote-seq-'
/** Wide enough for any seq, so these ids compare as text in seq order. */
const SEQ_WIDTH = String(Number.MAX_SAFE_INTEGER).length

/**
 * Rows of a member on another computer come as its owner serialized them, with
 * `seq` but no `id`. Every team surface keys and matches messages by id, so such
 * a row takes one derived from its seq: the same on every read, and never an id
 * the owner itself assigns, padded so ids compare as text in seq order. Their
 * time comes as epoch-ms `ts`; surfaces that interleave them with team records
 * read `timestamp`. Reconstruct metadata only from the dedicated wire fields.
 */
function withRowId(row: HistoryRow & { ending?: unknown; teamTurnTimeoutMs?: unknown; teamTurnNotice?: SerializedTeamTimeoutNotice; teamInputAuthor?: unknown }, teamId: string, epochId: string): HistoryRow {
  if (row.id) return row
  const { ending: sent, teamTurnTimeoutMs: limit, teamTurnNotice, teamInputAuthor: sentAuthor, metadata: _metadata, ...rest } = row
  const id = `${REMOTE_ROW_ID}${String(row.seq).padStart(SEQ_WIDTH, '0')}`
  const timestamp = !row.timestamp && typeof row.ts === 'number' && Number.isFinite(row.ts) ? new Date(row.ts).toISOString() : row.timestamp
  if (row.role === 'system' && teamTurnNotice) {
    const facts = readTeamTimeoutNotice(teamTurnNotice.source, teamTurnNotice)
    if (facts) return { ...rest, id, ...(timestamp ? { timestamp } : {}), source: 'team-message', metadata: { teamId, epochId, teamTriggerKind: 'member_stopped', fromMemberName: null, ...facts } }
  }
  const ending = readReplyEnding(sent)
  const teamTurnTimeoutMs = row.role === 'assistant' ? readTeamTurnTimeoutMs(limit) : undefined
  const author = row.role === 'user' ? readTeamInputAuthor(sentAuthor) : undefined
  return {
    ...rest, id, ...(timestamp ? { timestamp } : {}),
    ...(ending || teamTurnTimeoutMs || author ? { metadata: {
      ...(ending ? { ending } : {}),
      ...(teamTurnTimeoutMs ? { teamTurnTimeoutMs } : {}),
      ...(author ? { teamInputAuthor: author } : {}),
    } } : {}),
  }
}

const seqOf = (message: Message) => (message as HistoryRow).seq
const textKey = (message: Message) => `${message.role}\u0000${message.content}`

/**
 * A remote row taking the place of what the screen showed for the same record.
 * Its owner's copy carries no client key and no input outcome, so it keeps the
 * screen's: the key the live overlay and a stop find the record by, and what a
 * stop made of it. A local member's stored copy carries both and is used as is.
 */
function keepScreenState(stored: Message, shown: Message, clientKey = shown.clientKey): Message {
  if (!stored.id.startsWith(REMOTE_ROW_ID)) return stored
  const outcome = stored.metadata?.inputOutcome ?? shown.metadata?.inputOutcome
  if (clientKey === stored.clientKey && outcome === stored.metadata?.inputOutcome) return stored
  return {
    ...stored,
    ...(clientKey ? { clientKey } : {}),
    ...(outcome ? { metadata: { ...stored.metadata, inputOutcome: outcome } } : {}),
  }
}

/**
 * What a session shows after a tail read: rows on screen are replaced by their
 * stored copy (matched by seq) and new rows are appended. A record shown before
 * it was stored — a sender's bubble, an announced arrival — gives way to its
 * stored copy, matched by role and content.
 */
export function mergeTeamSessionHistory(shown: readonly Message[], batch: readonly Message[]): Message[] {
  const bySeq = new Map<number, Message>()
  for (const message of batch) {
    const seq = seqOf(message)
    if (seq !== undefined) bySeq.set(seq, message)
  }
  const appendSeqs = new Set(bySeq.keys())
  const replaced: Message[] = []
  for (const message of shown) {
    const seq = seqOf(message)
    if (seq === undefined) replaced.push(message)
    else if (bySeq.has(seq)) {
      appendSeqs.delete(seq)
      replaced.push(keepScreenState(bySeq.get(seq)!, message))
    }
  }
  const unstored = replaced.filter(message => seqOf(message) === undefined)
  const fresh = batch
    .filter((message) => { const seq = seqOf(message); return seq !== undefined && appendSeqs.has(seq) })
    .map((message) => {
      const at = message.id.startsWith(REMOTE_ROW_ID) ? unstored.findIndex(record => textKey(record) === textKey(message)) : -1
      if (at < 0) return message
      const [record] = unstored.splice(at, 1)
      return keepScreenState(message, record, record.clientKey ?? record.id)
    })
  const superseded = new Set(fresh.map(textKey))
  return [...replaced.filter(message => seqOf(message) !== undefined || !superseded.has(textKey(message))), ...fresh]
}

/** Chat, reports and the inspector share one incremental transcript source. */
export function loadTeamSessionHistory(...args: Parameters<typeof api.teamChatMessages>): Promise<HistoryResult> {
  const [appId, spaceId, teamId, epochId] = args
  // A conversation not created yet has no history, and no other one stands in for it.
  if (!epochId) return Promise.resolve({ success: true, data: [] })
  const key = keyFor(appId, spaceId, teamId, epochId)
  const source = sourceFor(key)
  if (source.pending) return source.pending
  const request = Promise.resolve().then(async () => {
    let result: HistoryResult
    do {
      source.dirty = false
      // Older hosts and remote replicas lack a pending marker. Re-read the last
      // reply behind later arrivals unless its final usage has already arrived.
      const lastReply = source.messages?.findLast(message => message.role === 'assistant')
      const from = lastReply && !lastReply.tokenUsage ? Math.min(source.cursor, seqOf(lastReply) ?? source.cursor) : source.cursor
      let since = source.messages && from > 1 ? from - 1 : undefined
      result = await api.teamChatMessages(appId, spaceId, teamId, epochId, since)
      if (!result.success) return result
      // A remote owner can retract even the overlap row. Only a full read can tell how far back.
      if (since && !result.stale && Array.isArray(result.data) && !result.data.length && source.messages?.[0]?.id.startsWith(REMOTE_ROW_ID)) {
        since = undefined
        result = await api.teamChatMessages(appId, spaceId, teamId, epochId, since)
        if (!result.success) return result
      }
      const batch = ((result.data ?? []) as HistoryRow[]).map(row => withRowId(row, teamId, epochId))
      if (since !== undefined && source.messages) {
        const firstSeq = batch.length ? seqOf(batch[0]) : undefined
        const boundary = result.stale ? Infinity : firstSeq === undefined ? since : firstSeq - 1
        const rows = new Map<number | string, Message>()
        for (const message of source.messages) {
          const seq = seqOf(message)
          if (seq === undefined || seq <= boundary) rows.set(seq ?? message.id, message)
        }
        for (const message of batch) rows.set(seqOf(message) ?? message.id, message)
        source.messages = [...rows.values()]
      } else source.messages = batch
      // A reply can settle in place behind messages delivered while it was running.
      let lastSeq = 0
      let firstPending = Infinity
      for (const message of batch) {
        const seq = seqOf(message) ?? 0
        lastSeq = Math.max(lastSeq, seq)
        if (message.teamReplyPending) firstPending = Math.min(firstPending, seq)
      }
      if (batch.length || since === undefined) source.cursor = Math.min(lastSeq, firstPending)
    } while (source.dirty && source.readers > 0)
    return { ...result, data: source.messages }
  })
  source.pending = request
  const release = () => {
    if (source.pending === request) source.pending = undefined
    retire(key, source)
  }
  void request.then(release, release)
  return request
}

export function matchesTeamHistory(event: { teamId?: string; epochId?: string; appId?: string }, teamId: string, epochId: string, appId?: string) {
  return event.teamId === teamId && event.epochId === epochId && (!appId || event.appId === appId)
}

export function invalidateTeamSessionHistory(appId: string, spaceId: string, teamId: string, epochId: string) {
  const source = sources.get(keyFor(appId, spaceId, teamId, epochId))
  if (source) source.dirty = true
}
