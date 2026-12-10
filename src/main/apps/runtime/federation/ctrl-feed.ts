/**
 * apps/runtime/federation -- Reliable control-plane messaging over the feed log
 *
 * Turns the fire-and-forget wake / turn-complete path into an effectively-once
 * channel by routing those control messages through the unified feed substrate
 * (runtime/federation/log): a persistent per-author outbox with ack-windowed
 * delivery, nack/backstop retransmit, and seq-ordered apply. A dropped frame is
 * redelivered, never lost; a duplicate (retransmit / gateway double-path) is
 * applied at most once — so a lost turn-complete no longer strands the sender on
 * the completion backstop (MB-2) and the reliable completion closes the reassign
 * double-execution window (H9) at its source.
 *
 * Model: a node authors one feed per peer it addresses, `ctrl:<target>`, which
 * only that target reads. The AUTHORITY appends `wake` entries; the OWNER
 * appends `turn-complete` entries. Each target therefore receives only what is
 * addressed to it (with one shared feed every node received every wake of the
 * office), and a feed's retention floor is its one reader's ack. The feed's
 * ordered-once apply is what makes the acting idempotent.
 *
 * Transport- and domain-agnostic seam: `sendToPeer` (link routing) and the two
 * domain handlers (`onWake` / `onTurnComplete`) are injected, so the manager
 * wires this to the federation link and the kernel wake/turn-complete paths
 * without this module importing either — the same additive discipline the rest of
 * runtime/federation follows. Holds no quorum / term / election state.
 */

import type { FeedStore } from '../../federation'
import type { NodeId, SerializedWakeRequest } from './types'
import type { TurnCompletion } from '../team/message-bus'
import { createFeedService, type FeedService } from './log/feed-service'
import { feedIdKey, parseFeedIdKey, type FeedEntry, type FeedKind, type FeedSyncFrame } from './log/types'

/** The feed of control entries a node addresses to one target only. */
export function ctrlTargetKind(target: NodeId): FeedKind {
  return `ctrl:${target}` as FeedKind
}
const ENTRY_WAKE = 'wake'
const ENTRY_TURN_COMPLETE = 'turn-complete'

/** A directed wake carried as a ctrl-feed entry (authority → owner). */
interface CtrlWakePayload {
  target: NodeId
  from: NodeId
  correlationId: string
  request: SerializedWakeRequest
}

/** A directed turn-complete carried as a ctrl-feed entry (owner → authority). */
interface CtrlTurnCompletePayload {
  target: NodeId
  correlationId: string
  outcome: TurnCompletion
}

export interface CtrlFeedDeps {
  officeId: string
  /** This node's portable identity — the author of its own ctrl feed. */
  selfNodeId: NodeId
  /** Durable feed persistence (apps/federation FeedStore). */
  feedStore: FeedStore
  /** Deliver a feed-sync frame to one peer; the caller owns transport routing. */
  sendToPeer: (peer: NodeId, frame: FeedSyncFrame) => void
  /** A wake addressed to THIS node arrived (drive the local turn). */
  onWake: (msg: { correlationId: string; request: SerializedWakeRequest; from: NodeId }) => void
  /** A turn-complete addressed to THIS node arrived (resolve the authority waiter). */
  onTurnComplete: (msg: { correlationId: string; outcome: TurnCompletion; from: NodeId }) => void
  onReceiptWait?: (id: string, ms: number, from: NodeId) => void
  /**
   * A published wake could not be delivered: the target never acked before the
   * give-up deadline. The authority resolves the sender's completion waiter as
   * `undelivered` from this, so "the message never arrived" is known in bounded
   * time instead of hanging on the long completion backstop. Only fired for
   * wakes that were NOT delivered — a delivered wake is dropped from tracking
   * silently (its completion is awaited separately). The deadline is the SOLE
   * undeliverable arbiter: a transient presence-offline (WAN tunnel flap) must
   * not fail a wake the outbox will deliver on reconnect.
   */
  onUndeliverable?: (msg: { correlationId: string; target: NodeId; reason: string }) => void
  /** Retransmit backstop interval (ms); forwarded to the feed service. */
  retransmitIntervalMs?: number
  /** Ms after publish that an un-acked wake is declared undeliverable (backstop). */
  giveUpMs?: number
  now?: () => number
  genFid?: () => string
}

/** Default give-up backstop: long enough to ride out a WAN tunnel outage (the
 *  durable outbox redelivers on reconnect, so a temporarily-unreachable target
 *  is `pending`, not failed), short enough that a truly gone target is known
 *  well before the caller's own sync-wait ceiling. */
const DEFAULT_GIVE_UP_MS = 180_000

export interface CtrlFeed {
  /** Author a wake to a target owner; returns the assigned feed seq. */
  publishWake(target: NodeId, correlationId: string, request: SerializedWakeRequest): { seq: number }
  /** Author a turn-complete back to the authority; returns the assigned feed seq. */
  publishTurnComplete(target: NodeId, correlationId: string, outcome: TurnCompletion): { seq: number }
  publishReceiptWait(target: NodeId, correlationId: string, waitMs: number): void
  /**
   * Start (or restart) consuming a peer's ctrl feed, subscribing from our
   * persisted watermark. For a (re)join; routine inbound traffic uses
   * `ensureSubscribedToPeer`.
   */
  subscribePeer(author: NodeId): void
  /**
   * Consume a peer's ctrl feed if this node has not subscribed to it yet. Cheap
   * enough for every inbound frame: an established subscription sends nothing.
   */
  ensureSubscribedToPeer(author: NodeId): void
  /**
   * Register `peer` as a subscriber of THIS node's ctrl feed without an explicit
   * subscribe from it — the producer-side self-heal for a lost subscription,
   * driven by any inbound frame from an admitted peer (a heartbeat suffices). This
   * closes the window where a wake sits undelivered forever because the target's
   * one-shot subscribe never registered while the transport otherwise looked
   * healthy. Idempotent.
   */
  ensurePeerSubscribed(peer: NodeId): void
  /** Route one inbound feed-sync frame from a peer. */
  handleFrame(from: NodeId, frame: FeedSyncFrame): void
  /**
   * Stop all ctrl-feed traffic with `peer`, both ways, without telling it: a node
   * refused admission is not in the office, and what is addressed to it goes
   * nowhere (a relay has already dropped it). A later admission subscribes afresh.
   */
  forgetPeer(peer: NodeId): void
  /**
   * Highest seq of THIS node's ctrl feed the peer has acked — i.e. the delivery
   * watermark. A publishWake/publishTurnComplete result is `delivered` once this
   * reaches its seq; below it the message is still `pending`.
   */
  deliveredUpTo(peer: NodeId): number
  /**
   * What `peer` still owes this node, for the office health line. A watermark
   * stuck at 0 while `behind` grows is a channel that never came up.
   */
  peerDelivery(peer: NodeId): { deliveredUpTo: number; behind: number; pendingWakes: number }
  /** Resend to any subscribed peer still behind (called by the timer, or manually). */
  retransmitTick(): void
  /** Begin the retransmit-backstop timer. Idempotent. */
  start(): void
  /** Stop the timer and release resources. Idempotent. */
  stop(): void
}

export function createCtrlFeed(deps: CtrlFeedDeps): CtrlFeed {
  const { officeId, selfNodeId, feedStore, onWake, onTurnComplete } = deps
  const now = deps.now ?? Date.now
  const giveUpMs = deps.giveUpMs ?? DEFAULT_GIVE_UP_MS

  // Wakes this node authored that are awaiting delivery to their target, keyed by
  // feed seq. A wake is removed once its target acks past its seq (delivered) or
  // once the give-up deadline passes (undeliverable). Turn-complete entries are
  // NOT tracked: their author does not wait on delivery — the substrate prunes
  // them once acked, and a lost one is the authority's backstop concern.
  const outstandingWakes = new Map<
    string,
    { feedKey: string; seq: number; target: NodeId; correlationId: string; deadlineAt: number }
  >()

  const wakeId = (feedKey: string, seq: number): string => `${feedKey}\u0000${seq}`

  function kindFor(target: NodeId): FeedKind {
    return ctrlTargetKind(target)
  }

  function feedKeyFor(kind: FeedKind): string {
    return feedIdKey({ officeId, author: selfNodeId, kind })
  }

  // Highest seq authored on each of this node's own ctrl feeds, so the health
  // line can compute "how far behind" without a store query per peer.
  const lastAuthoredSeq = new Map<string, number>()

  /** A wake at `seq` of `feedKey` has reached `target` once its ack cursor over that feed covers it. */
  function isDelivered(feedKey: string, target: NodeId, seq: number): boolean {
    return feedStore.getPeerCursor(officeId, feedKey, target) >= seq
  }

  function markUndeliverable(id: string, target: NodeId, correlationId: string, reason: string): void {
    outstandingWakes.delete(id)
    deps.onUndeliverable?.({ correlationId, target, reason })
  }

  /** Run on every feed tick: retire delivered wakes, fail ones past their deadline. */
  function sweepOutstanding(): void {
    const t = now()
    for (const [id, o] of outstandingWakes) {
      if (isDelivered(o.feedKey, o.target, o.seq)) {
        outstandingWakes.delete(id)
        continue
      }
      if (t >= o.deadlineAt) markUndeliverable(id, o.target, o.correlationId, 'timeout')
    }
  }

  function noteAuthored(feedKey: string, seq: number): void {
    lastAuthoredSeq.set(feedKey, Math.max(lastAuthoredSeq.get(feedKey) ?? 0, seq))
  }

  /** Domain apply: an inbound ctrl entry from a remote author, in seq order. */
  function applyCtrl(feedKey: string, entry: FeedEntry): void {
    if (entry.type === ENTRY_WAKE) {
      const p = entry.payload as CtrlWakePayload
      // Only the addressed owner acts; other subscribers consumed-but-ignore.
      if (p.target !== selfNodeId) return
      onWake({ correlationId: p.correlationId, request: p.request, from: parseFeedIdKey(officeId, feedKey).author })
      return
    }
    if (entry.type === 'turn-wait') {
      const p = entry.payload as { target: NodeId; correlationId: string; waitMs: number }
      if (p.target === selfNodeId) deps.onReceiptWait?.(p.correlationId, p.waitMs, parseFeedIdKey(officeId, feedKey).author)
      return
    }
    if (entry.type === ENTRY_TURN_COMPLETE) {
      const p = entry.payload as CtrlTurnCompletePayload
      if (p.target !== selfNodeId) return
      onTurnComplete({ correlationId: p.correlationId, outcome: p.outcome, from: parseFeedIdKey(officeId, feedKey).author })
      return
    }
    // Unknown entries must not strand later wakes behind an unsupported operation.
    console.warn(`[CtrlFeed] control entry not executed office=${officeId} feed=${feedKey} seq=${entry.seq} type=${entry.type} reason=unsupported-entry`)
  }

  const feed: FeedService = createFeedService({
    store: feedStore,
    officeId,
    selfNodeId,
    sendToPeer: deps.sendToPeer,
    apply: applyCtrl,
    // A feed is read by its target alone, so only that peer holds its floor —
    // connected or not, it is never treated as caught up before it acks.
    knownPeers: (feedKey) => [parseFeedIdKey(officeId, feedKey).kind.slice('ctrl:'.length)],
    onTick: sweepOutstanding,
    ...(deps.retransmitIntervalMs !== undefined ? { retransmitIntervalMs: deps.retransmitIntervalMs } : {}),
    ...(deps.now ? { now: deps.now } : {}),
    ...(deps.genFid ? { genFid: deps.genFid } : {}),
  })

  /**
   * The addressee of an entry we are about to author must, by definition, be
   * reachable from this feed — so register it here rather than waiting for a
   * frame to arrive from it.
   *
   * Otherwise the two self-heals deadlock: the writer's heal is driven by INBOUND
   * traffic from that peer, which never comes because the peer is idle waiting
   * for the very message sitting in this outbox.
   */
  function ensureTargetSubscribed(target: NodeId, kind: FeedKind): void {
    if (target === selfNodeId) return
    if (feed.ensurePeerSubscribed(kind, target)) {
      console.warn(
        `[CtrlFeed] addressee was not subscribed to our outbox; registered it office=${officeId} ` +
          `target=${target} deliveredUpTo=${deliveredUpTo(target)}`
      )
    }
  }

  function publishWake(target: NodeId, correlationId: string, request: SerializedWakeRequest): { seq: number } {
    const payload: CtrlWakePayload = { target, from: selfNodeId, correlationId, request }
    const kind = kindFor(target)
    const feedKey = feedKeyFor(kind)
    const entry = feed.appendLocal(kind, ENTRY_WAKE, payload)
    outstandingWakes.set(wakeId(feedKey, entry.seq), {
      feedKey,
      seq: entry.seq,
      target,
      correlationId,
      deadlineAt: now() + giveUpMs,
    })
    noteAuthored(feedKey, entry.seq)
    ensureTargetSubscribed(target, kind)
    console.log(
      `[CtrlFeed] publish wake office=${officeId} seq=${entry.seq} target=${target} corr=${correlationId} deliveredUpTo=${deliveredUpTo(target)}`
    )
    return { seq: entry.seq }
  }

  function publishTurnComplete(
    target: NodeId,
    correlationId: string,
    outcome: TurnCompletion
  ): { seq: number } {
    const payload: CtrlTurnCompletePayload = { target, correlationId, outcome }
    const kind = kindFor(target)
    const entry = feed.appendLocal(kind, ENTRY_TURN_COMPLETE, payload)
    noteAuthored(feedKeyFor(kind), entry.seq)
    ensureTargetSubscribed(target, kind)
    console.log(
      `[CtrlFeed] publish turn-complete office=${officeId} seq=${entry.seq} target=${target} corr=${correlationId} deliveredUpTo=${deliveredUpTo(target)}`
    )
    return { seq: entry.seq }
  }

  // Log a peer's subscription once per process (re-subscribes fire on every
  // heartbeat frame — logging each would flood the file at 2s cadence).
  const loggedSubscribes = new Set<NodeId>()

  function subscribePeer(author: NodeId): void {
    if (!loggedSubscribes.has(author)) {
      loggedSubscribes.add(author)
      console.log(
        `[CtrlFeed] subscribe peer office=${officeId} author=${author} fromCursor=${feedStore.getLocalCursor(officeId, inboundKey(author))}`
      )
    }
    feed.subscribeRemote(author, kindFor(selfNodeId))
  }

  function ensureSubscribedToPeer(author: NodeId): void {
    if (feed.ensureSubscribedRemote(author, kindFor(selfNodeId))) {
      console.log(
        `[CtrlFeed] subscribe peer office=${officeId} author=${author} fromCursor=${feedStore.getLocalCursor(officeId, inboundKey(author))}`
      )
    }
  }

  /** The feed `author` addresses to this node. */
  function inboundKey(author: NodeId): string {
    return feedIdKey({ officeId, author, kind: kindFor(selfNodeId) })
  }

  /** The feed this node addresses `peer` on. */
  function peerFeedKey(peer: NodeId): string {
    return feedKeyFor(kindFor(peer))
  }

  function deliveredUpTo(peer: NodeId): number {
    return feedStore.getPeerCursor(officeId, peerFeedKey(peer), peer)
  }

  function peerDelivery(peer: NodeId): { deliveredUpTo: number; behind: number; pendingWakes: number } {
    const feedKey = peerFeedKey(peer)
    const acked = feedStore.getPeerCursor(officeId, feedKey, peer)
    // Counted against the peer's ack cursor, not against the sweep: a wake stays
    // in `outstandingWakes` until the next tick retires it, and a health line that
    // called a delivered wake "pending" for up to one tick would read as a fault.
    let pendingWakes = 0
    for (const o of outstandingWakes.values()) {
      if (o.target === peer && !isDelivered(o.feedKey, peer, o.seq)) pendingWakes += 1
    }
    return { deliveredUpTo: acked, behind: Math.max(0, (lastAuthoredSeq.get(feedKey) ?? 0) - acked), pendingWakes }
  }

  // Peers whose producer-side self-heal has already been logged (once per peer).
  const loggedEnsured = new Set<NodeId>()

  function ensurePeerSubscribed(peer: NodeId): void {
    const added = feed.ensurePeerSubscribed(kindFor(peer), peer)
    if (added && !loggedEnsured.has(peer)) {
      loggedEnsured.add(peer)
      console.log(
        `[CtrlFeed] healed subscription office=${officeId} peer=${peer} deliveredUpTo=${deliveredUpTo(peer)}`
      )
    }
  }

  return {
    publishWake,
    publishTurnComplete,
    publishReceiptWait(target, correlationId, waitMs) {
      const kind = kindFor(target)
      const entry = feed.appendLocal(kind, 'turn-wait', { target, correlationId, waitMs })
      noteAuthored(feedKeyFor(kind), entry.seq)
      ensureTargetSubscribed(target, kind)
    },
    subscribePeer,
    ensureSubscribedToPeer,
    ensurePeerSubscribed,
    handleFrame: (from, frame) => {
      if (!('feedKey' in frame)) return
      const id = parseFeedIdKey(officeId, frame.feedKey)
      const incoming = frame.kind === 'feed-entries'
      const valid = frame.officeId === officeId && (incoming
        ? id.author === from && id.kind === kindFor(selfNodeId)
        : id.author === selfNodeId && id.kind === kindFor(from))
      if (!valid) {
        console.warn(`[CtrlFeed] frame refused office=${officeId} peer=${from} kind=${frame.kind} reason=feed ownership mismatch`)
        return
      }
      feed.handleInbound(from, frame)
    },
    forgetPeer: (peer) => {
      feed.dropPeer(peer)
      feed.forgetRemote(peer, kindFor(selfNodeId))
    },
    deliveredUpTo,
    peerDelivery,
    retransmitTick: () => feed.retransmitTick(),
    start: () => feed.start(),
    stop: () => feed.stop(),
  }
}
