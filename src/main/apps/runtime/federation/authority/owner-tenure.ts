/**
 * The office's first host taking the office back.
 *
 * While the first host is away its members may elect a successor, which then
 * holds the office and, for a relayed office, its gateway room. The first host
 * never follows such a tenure. Whenever it learns one exists — its room claim is
 * refused, a node it admits holds a higher term, or a frame carries one — it
 * pulls that tenure's log from the node that holds it, merges it into its own,
 * takes a term above it and announces that term. Members on any build follow an
 * announced higher term: the successor closes its room claim, which frees the
 * room for this node, and everyone re-enrolls here and catches up.
 *
 * A probe is an ordinary `catchup-request`, which every node answers from its
 * durable log, so no member needs a newer build. A refused room claim is kept
 * open by the gateway attachment as a pending member, which the gateway routes
 * to whoever holds the room; that is how the holder is reached before this node
 * has the room back.
 *
 * Every admitted node is probed too, because what it holds is read from its log,
 * never from its current term: a node may already follow this node and still
 * hold records an earlier successor wrote. Two logs that hold the same entry at
 * a seq hold the same entries below it (each term has one writer, and a log only
 * ever grows by appending), so a probe compares one entry: the last one the node
 * acknowledged from this log, or this node's committed one when it has heard no
 * acknowledgement since it started, and it reads only what the node holds above
 * it. A node whose log ends before that point is compared at the last entry it
 * reports committed. Only when the entries differ does the probe step back, one
 * term of this log at a time, until the two logs meet. Above that point
 * (replication.ts):
 *   - the node holds a higher term: its log is adopted at its own seqs, and this
 *     node's uncommitted entries are appended again above it;
 *   - otherwise its entries this log lacks are appended, and if its entries
 *     differ at some seq it gets a snapshot on its next catch-up.
 */

import { randomUUID } from 'crypto'
import type { NodeId } from '../types'
import type {
  AuthorityAnnounceFrame,
  CatchupEntry,
  CatchupRequestFrame,
  CatchupResponseFrame,
  Fid,
  M2Frame,
} from '../protocol-m2'
import type { AuthorityStore } from '../../../federation'
import type { TermState } from './term-state'
import { REPLICATION_CATCHUP_BATCH, type Replication } from './replication'

const LOG_TAG = '[OwnerTenure]'

/** How long a probe waits for each page before it is given up. */
export const OWNER_PROBE_TIMEOUT_MS = 15_000
/**
 * How long the room's holder has to answer before it is taken to be gone. A
 * holder that is attached answers within one relay round trip; a room whose
 * holder left answers nothing, and the gateway hands it to a higher term.
 */
export const ROOM_HOLDER_ANSWER_MS = 3_000
/** Minimum gap between two probes of the room's holder; every refused attach asks for one. */
export const ROOM_PROBE_INTERVAL_MS = 5_000
/** Pages one probe may collect; beyond it the probe is abandoned rather than held in memory. */
export const OWNER_PROBE_MAX_PAGES = 200
/**
 * After taking the office back, how often and for how long the term is repeated
 * while some node has not joined this node again. On the local network a member
 * that followed the other tenure hears this node only on the session it first
 * joined over, which reconnects on its own backoff schedule and is not addressed
 * by this node until then.
 */
export const REANNOUNCE_INTERVAL_MS = 10_000
export const REANNOUNCE_WINDOW_MS = 30 * 60_000
/** Steps back to an earlier term one probe may take; each is one more round trip. */
const OWNER_PROBE_MAX_ROUNDS = 16

/** Where a probe goes: a node, or whoever holds the office's relay room. */
type ProbeTarget = NodeId | null

export interface OwnerTenureDeps {
  officeId: string
  selfNodeId: NodeId
  termState: TermState
  replication: Replication
  authorityStore: AuthorityStore
  /**
   * Send a frame to `to`, or with `to` null to whoever holds the office's relay
   * room (reachable only while this node's own claim is refused). False when it
   * could not be sent.
   */
  sendTo: (to: ProbeTarget, frame: M2Frame) => boolean
  broadcast: (frame: M2Frame) => void
  /** Every other node in the office ledger. */
  listOtherNodes: () => NodeId[]
  /** This node's term rose: the room claim has to carry it. */
  onTermRaised: (term: number) => void
  /**
   * Claim the relay room with at least `term`, without taking that term for the
   * office: the room's holder left, and the gateway hands a room whose holder is
   * gone to any term above the pinned one. The office's own term rises only once
   * a node of that tenure has been merged.
   */
  claimRoom: (term: number) => void
  now?: () => number
  schedule?: (ms: number, fn: () => void) => () => void
}

export interface OwnerTenure {
  /** The relay room refused this node's claim; `pinnedTerm` when the gateway reports it. */
  onRoomRefused(pinnedTerm: number | null): void
  /** This node holds the relay room. */
  onRoomClaimed(): void
  /** A node was admitted: tell it who holds the office and merge what its log holds. */
  verifyNode(node: NodeId): void
  /** A frame from `from` carried a term above this node's. */
  onHigherTenure(from: NodeId, term: number): void
  /** Consumes the catch-up responses that answer this module's probes. */
  handleResponse(from: NodeId, frame: CatchupResponseFrame): boolean
  /**
   * A replicated write of another tenure reached this node, which never applies
   * one: it is dropped, and counted for the health line.
   */
  noteForeignReplicate(from: NodeId, seq: number, term: number): void
  /**
   * Hold `node`'s catch-up request while its probe is out, and answer it once
   * the probe settles: a node told which log to keep must not be served pages
   * of this log before the comparison has decided whether it needs a snapshot.
   * False when nothing is held and the request is answered now.
   */
  deferCatchup(node: NodeId, answer: () => void): boolean
  /** Short state for the office health line. */
  describe(): string
  stop(): void
}

interface Probe {
  target: ProbeTarget
  /** The seq whose entry both logs must share; the probe reads from just below it. */
  anchor: number
  round: number
  entries: CatchupEntry[]
  pages: number
  cancelTimer: () => void
}

export function createOwnerTenure(deps: OwnerTenureDeps): OwnerTenure {
  const { officeId, selfNodeId, termState, replication, authorityStore } = deps
  const now = deps.now ?? (() => Date.now())
  const schedule =
    deps.schedule ??
    ((ms: number, fn: () => void) => {
      const t = setTimeout(fn, ms)
      if (typeof t.unref === 'function') t.unref()
      return () => clearTimeout(t)
    })

  // Outstanding probe requests by request fid, and the targets being probed.
  const pending = new Map<Fid, Probe>()
  const probing = new Set<string>()
  // A probed node's latest catch-up request, answered when its probe settles.
  const heldCatchups = new Map<string, () => void>()
  let lastRoomProbeAt = Number.NEGATIVE_INFINITY
  let lastRoomAnnounceAt = Number.NEGATIVE_INFINITY
  let pinnedTerm: number | null = null
  let takenBack = 0
  let merged = 0
  let unanswered = 0
  let foreignDropped = 0
  // The tenure last reported per sender, so a busy one is logged once, not per write.
  const foreignLogged = new Map<NodeId, number>()
  // Nodes that have not joined this node again since it took the office back.
  const awaitingRejoin = new Set<NodeId>()
  let reannounceUntil = 0
  let cancelReannounce: (() => void) | null = null

  const targetKey = (target: ProbeTarget): string => target ?? '<room-holder>'
  const describeTarget = (target: ProbeTarget): string => target ?? 'room-holder'

  function announceFrame(): AuthorityAnnounceFrame {
    return { kind: 'authority-announce', officeId, fromNode: selfNodeId, term: termState.getTerm(), fid: randomUUID() }
  }

  /** Every node that hears the announce and holds a lower term follows this node. */
  function announce(): void {
    if (termState.getTerm() === 0) return
    deps.sendTo(null, announceFrame())
    deps.broadcast(announceFrame())
  }

  function startReannouncing(): void {
    awaitingRejoin.clear()
    for (const node of deps.listOtherNodes()) awaitingRejoin.add(node)
    reannounceUntil = now() + REANNOUNCE_WINDOW_MS
    if (!cancelReannounce && awaitingRejoin.size > 0) cancelReannounce = schedule(REANNOUNCE_INTERVAL_MS, reannounceStep)
  }

  function reannounceStep(): void {
    cancelReannounce = null
    const known = new Set(deps.listOtherNodes())
    for (const node of awaitingRejoin) if (!known.has(node)) awaitingRejoin.delete(node)
    if (awaitingRejoin.size === 0) return
    if (now() >= reannounceUntil) {
      console.warn(`${LOG_TAG} stopped repeating the term office=${officeId} term=${termState.getTerm()} notRejoined=${[...awaitingRejoin].join(',')}`)
      awaitingRejoin.clear()
      return
    }
    announce()
    cancelReannounce = schedule(REANNOUNCE_INTERVAL_MS, reannounceStep)
  }

  function ownEntryAt(seq: number): { term: number; fid: Fid } | null {
    if (seq <= 0) return null
    const [entry] = authorityStore.listLogAfter(officeId, seq - 1, 1)
    return entry?.seq === seq ? { term: entry.term, fid: entry.fid } : null
  }

  /** Where a node's log is first compared: the last entry it acknowledged from this log, if any. */
  function anchorFor(node: NodeId): number {
    return replication.getPeerAckedSeq(node) ?? termState.getCommittedSeq()
  }

  function startProbe(target: ProbeTarget, anchor: number, round = 0): void {
    const key = targetKey(target)
    if (round === 0 && probing.has(key)) return
    probing.add(key)
    requestPage({ target, anchor, round, entries: [], pages: 0, cancelTimer: () => {} }, Math.max(anchor - 1, 0))
  }

  /** The probe is over: stop its timer and answer the catch-up its target asked meanwhile. */
  function release(probe: Probe): void {
    probe.cancelTimer()
    const key = targetKey(probe.target)
    probing.delete(key)
    const answer = heldCatchups.get(key)
    heldCatchups.delete(key)
    answer?.()
  }

  function requestPage(probe: Probe, after: number): void {
    const frame: CatchupRequestFrame = {
      kind: 'catchup-request',
      officeId,
      fromNode: selfNodeId,
      lastAckedSeq: after,
      fid: randomUUID(),
    }
    // Registered before sending: a link may deliver the answer within the send.
    pending.set(frame.fid, probe)
    const roomHolder = probe.target === null
    probe.cancelTimer = schedule(roomHolder ? ROOM_HOLDER_ANSWER_MS : OWNER_PROBE_TIMEOUT_MS, () => {
      if (!pending.delete(frame.fid)) return
      release(probe)
      unanswered++
      if (roomHolder && pinnedTerm !== null && pinnedTerm >= termState.getTerm()) {
        // Nobody holds the room any more, only its pin: claim it above the pin.
        // Members of the tenure that held it are merged as they come back.
        console.log(`${LOG_TAG} room holder gone office=${officeId} pinnedTerm=${pinnedTerm}; claiming the room above it`)
        deps.claimRoom(pinnedTerm + 1)
        return
      }
      // A room whose holder left answers nothing until the gateway frees it;
      // say so once, and count the rest on the health line.
      if (unanswered === 1) {
        console.warn(`${LOG_TAG} probe unanswered office=${officeId} target=${describeTarget(probe.target)} anchor=${probe.anchor}`)
      }
    })
    if (!deps.sendTo(probe.target, frame) && pending.delete(frame.fid)) {
      release(probe)
      console.warn(`${LOG_TAG} probe not sent office=${officeId} target=${describeTarget(probe.target)} reason=no-path`)
    }
  }

  function handleResponse(from: NodeId, frame: CatchupResponseFrame): boolean {
    const probe = pending.get(frame.reFid)
    if (!probe) return false
    pending.delete(frame.reFid)
    probe.cancelTimer()
    if (frame.officeId !== officeId) {
      release(probe)
      console.warn(`${LOG_TAG} probe answer dropped office=${officeId} peer=${from} reason=office-mismatch got=${frame.officeId}`)
      return true
    }
    unanswered = 0
    if (frame.mode === 'incremental') {
      const page = frame.entries ?? []
      probe.entries.push(...page)
      probe.pages++
      if (page.length >= REPLICATION_CATCHUP_BATCH) {
        if (probe.pages < OWNER_PROBE_MAX_PAGES) {
          requestPage(probe, page[page.length - 1].seq)
          return true
        }
        release(probe)
        console.warn(`${LOG_TAG} probe abandoned office=${officeId} peer=${from} reason=log-too-long pages=${probe.pages}`)
        return true
      }
    }
    let continued = false
    try {
      continued = settle(probe, from, frame)
    } catch (err) {
      console.error(`${LOG_TAG} merge failed office=${officeId} peer=${from} term=${frame.term}:`, err)
    } finally {
      if (!continued) release(probe)
    }
    return true
  }

  /** Compare and merge one finished probe; true when it went on to an earlier anchor. */
  function settle(probe: Probe, from: NodeId, last: CatchupResponseFrame): boolean {
    const higher = last.term > termState.getTerm()
    if (last.mode === 'snapshot') {
      if (higher) takeBack(probe, from, last, [])
      else {
        // Its log does not reach back this far; add the rows it holds that this
        // node lacks. This node's own rows stand: they are the office's.
        if (last.snapshot) replication.mergeSnapshotRows(last.snapshot)
        replication.requireSnapshotFor(from, probe.anchor)
      }
      return false
    }
    const own = ownEntryAt(probe.anchor)
    const theirs = probe.entries.find((e) => e.seq === probe.anchor)
    if (probe.anchor > 0 && (!theirs || !own || theirs.term !== own.term || theirs.fid !== own.fid)) {
      // Its log ends before the anchor: compare at the last entry it reports
      // committed. Otherwise the two logs part at or below the anchor: retry at
      // the end of the term before the anchor's, where an older tenure's log can
      // still match.
      const before = !theirs && last.committedSeq < probe.anchor
        ? last.committedSeq
        : own ? (authorityStore.getFirstSeqAboveTerm(officeId, own.term - 1) ?? probe.anchor) - 1 : probe.anchor - 1
      if (probe.round < OWNER_PROBE_MAX_ROUNDS && before < probe.anchor) {
        startProbe(probe.target, Math.max(before, 0), probe.round + 1)
        return true
      }
      console.warn(`${LOG_TAG} no common log office=${officeId} peer=${from} anchor=${probe.anchor} rounds=${probe.round}`)
      return false
    }
    const above = probe.entries.filter((e) => e.seq > probe.anchor)
    replication.notePeerLogHead(from, above.length > 0 ? above[above.length - 1].seq : probe.anchor)
    if (higher) takeBack(probe, from, last, above)
    else mergeFrom(probe, from, last, above)
    return false
  }

  /** `from` holds a tenure above this node's: merge its log and take a term above it. */
  function takeBack(probe: Probe, from: NodeId, last: CatchupResponseFrame, above: CatchupEntry[]): void {
    const previousTerm = termState.getTerm()
    const term = Math.max(previousTerm, last.term, pinnedTerm ?? 0) + 1
    termState.setAuthority(selfNodeId, term)
    let outcome: string
    if (last.mode === 'snapshot') {
      // Its log does not reach back to the anchor: keep every row either side
      // holds, a task both hold taking whichever side moved it last (that tenure
      // ran the office meanwhile), and bring every node to this board with a
      // snapshot.
      const added = last.snapshot ? replication.mergeSnapshotRows(last.snapshot, { keepLaterTaskChange: true }) : 0
      repairEveryNodeAbove(probe.anchor)
      outcome = `merge=snapshot added=${added}`
    } else {
      const merge = replication.adoptTenureLog({ floor: probe.anchor, entries: above, committedSeq: last.committedSeq })
      if (merge) {
        outcome = `adopted=${merge.adopted} applied=${merge.applied} rebased=${merge.rebased} head=${merge.head}`
      } else {
        const appended = replication.appendMissingEntries(above)
        repairEveryNodeAbove(probe.anchor)
        outcome = `merge=union appended=${appended} reason=logs-disagree`
      }
    }
    takenBack++
    console.log(
      `${LOG_TAG} took the office back office=${officeId} from=${from} term=${previousTerm}->${term} anchor=${probe.anchor} ${outcome}`
    )
    announce()
    startReannouncing()
    deps.onTermRaised(term)
  }

  /** Without a common log, any node may hold different entries above `floor`. */
  function repairEveryNodeAbove(floor: number): void {
    for (const node of deps.listOtherNodes()) replication.requireSnapshotFor(node, floor)
  }

  /** `from` holds no tenure above this node's: take what it holds that this log lacks. */
  function mergeFrom(probe: Probe, from: NodeId, last: CatchupResponseFrame, above: CatchupEntry[]): void {
    if (probe.target === null) announceToRoomHolder()
    if (above.length === 0) return
    const ours = new Map<number, Fid>()
    for (const entry of authorityStore.listLogAfter(officeId, probe.anchor, above.length)) ours.set(entry.seq, entry.fid)
    const differs = above.some((e) => ours.get(e.seq) !== e.fid)
    if (!differs) return
    const appended = replication.appendMissingEntries(above.filter((e) => !authorityStore.hasFid(officeId, e.fid)))
    replication.requireSnapshotFor(from, probe.anchor)
    merged++
    console.log(
      `${LOG_TAG} merged a node's log office=${officeId} from=${from} peerTerm=${last.term} term=${termState.getTerm()} ` +
        `above=${probe.anchor} appended=${appended} repair=snapshot`
    )
  }

  function announceToRoomHolder(): void {
    const t = now()
    if (t - lastRoomAnnounceAt < ROOM_PROBE_INTERVAL_MS) return
    lastRoomAnnounceAt = t
    deps.sendTo(null, announceFrame())
  }

  function onRoomRefused(pinned: number | null): void {
    pinnedTerm = pinned
    const term = termState.getTerm()
    if (pinned !== null && pinned < term) {
      // This node already outranks the holder, which has yet to step down.
      announceToRoomHolder()
      return
    }
    const t = now()
    if (probing.has(targetKey(null)) || t - lastRoomProbeAt < ROOM_PROBE_INTERVAL_MS) return
    lastRoomProbeAt = t
    if (takenBack === 0 && unanswered === 0) {
      console.log(`${LOG_TAG} another node holds the room office=${officeId} pinnedTerm=${pinned ?? 'unreported'} term=${term}; asking it for its log`)
    }
    startProbe(null, termState.getCommittedSeq())
  }

  function verifyNode(node: NodeId): void {
    if (node === selfNodeId) return
    awaitingRejoin.delete(node)
    startProbe(node, anchorFor(node))
    if (termState.getTerm() > 0) deps.sendTo(node, announceFrame())
  }

  function onHigherTenure(from: NodeId, term: number): void {
    if (term <= termState.getTerm() || probing.has(targetKey(from))) return
    console.log(`${LOG_TAG} higher tenure seen office=${officeId} from=${from} peerTerm=${term} term=${termState.getTerm()}; asking it for its log`)
    startProbe(from, anchorFor(from))
  }

  function noteForeignReplicate(from: NodeId, seq: number, term: number): void {
    foreignDropped++
    if (foreignLogged.get(from) === term) return
    foreignLogged.set(from, term)
    console.warn(
      `${LOG_TAG} replicated writes of another tenure dropped office=${officeId} from=${from} term=${term} firstSeq=${seq}; ` +
        `this node keeps its own log, further drops are counted on the health line`
    )
  }

  return {
    onRoomRefused,
    onRoomClaimed: () => {
      pinnedTerm = null
      announce()
    },
    verifyNode,
    onHigherTenure,
    handleResponse,
    noteForeignReplicate,
    deferCatchup: (node, answer) => {
      const key = targetKey(node)
      if (!probing.has(key)) return false
      heldCatchups.set(key, answer)
      return true
    },
    describe: () =>
      `owner(term=${termState.getTerm()} probing=${probing.size} tookBack=${takenBack} merged=${merged}` +
      (unanswered > 0 ? ` unanswered=${unanswered}` : '') +
      (foreignDropped > 0 ? ` foreignDropped=${foreignDropped}` : '') +
      (awaitingRejoin.size > 0 ? ` awaitingRejoin=${awaitingRejoin.size}` : '') +
      (pinnedTerm !== null ? ` roomPinned=${pinnedTerm}` : '') +
      ')',
    stop: () => {
      for (const probe of pending.values()) probe.cancelTimer()
      pending.clear()
      probing.clear()
      heldCatchups.clear()
      foreignLogged.clear()
      cancelReannounce?.()
      cancelReannounce = null
      awaitingRejoin.clear()
    },
  }
}
