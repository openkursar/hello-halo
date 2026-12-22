/**
 * apps/runtime/federation -- Per-office FederationManager
 *
 * One node can simultaneously HOST offices it created and JOIN offices hosted
 * elsewhere. The manager holds a per-office Federation (the M1a coordinator) and
 * wires each one's transport to the correct pipe:
 *
 *   HOST role   — inbound 'federation' frames arrive on the host's WS server and
 *                 are routed here by http/websocket.ts via handleHostInbound.
 *                 Outbound frames to a joiner go through the injected hostSend,
 *                 resolved nodeId → clientId from a per-office map learned when a
 *                 join-request first arrives on a clientId.
 *   JOINER role — an outbound WsFederationClient connects to the host's server,
 *                 authenticates with the office credential, and exchanges frames;
 *                 the coordinator's link is backed by that client.
 *
 * Dependency direction: this module imports no http/*. Host
 * send + office-client listing + local node id + credential verification are all
 * INJECTED by bootstrap (which lives in the transport tier above apps). The
 * joiner leg uses the `ws` library directly, which is a library, not http/*.
 */

import { performance } from 'perf_hooks'
import { randomUUID } from 'crypto'
import { createTaskEndRequests } from './task-end'
import { createFederation, type Federation } from './index'
import type { FederationLink } from './link'
import { LanMeshLink, type WsSender } from './lan-mesh-provider'
import { WsFederationClient, type FederationAuthProof } from './ws-federation-client'
import { createStreamReplay, type StreamReplay } from './relay'
import { createStreamRecipients, createStreamWatch, fanOutStream, type StreamRecipients, type StreamRoute, type StreamWatch } from './stream-subscriptions'
import type { NodeBoundMember, WakeReceiptSink } from './coordinator'
import { createTurnReceipts, RELAY_WAKE_TIMEOUT_MS, type ReceiptSubscription } from './turn-receipts'
import { GatewayAttachClient } from './gateway-attach'
import { createRemoteBusyOverlay } from './remote-busy-overlay'
import type { FederationStore, OfficeCredentialLike } from './deps'
import type { TeamStore, BlackboardTask, ModelCheck } from '../../team'
import { createModelCheckLink } from './model-check'
import { createOfficeAuthority, type OfficeAuthority, type OfficeAuthorityDeps } from './authority/office-authority'
import { createScopeGate } from './authority/scope-gate'
import { payloadForPeer } from './authority/activity-wire'
import type { ReadMemberHistory } from './authority/history-fetch'
import { STOP_ERR_CONDITIONS_UNSUPPORTED, STOP_ERR_OWNER_UNREACHABLE, type StopMemberTurn } from './authority/stop-turn'
import type { OwnerStatus } from './authority/reconcile'
import type { MemberWriteRecord, ReplicaAppliedBatch } from './authority/replication'
import type { OutboundBlackboardWrite } from './authority/location-aware-blackboard'
import type { BlackboardWriteRecord } from '../team/blackboard'
import {
  FEDERATION_PROTOCOL_VERSION,
  isSameProtocol,
  type ArtifactRef,
  type BlackboardWriteFrame,
  type M2Frame,
  type StreamSubscribeFrame,
  type OfficeStateOp,
  type SerializedHistoryMessage,
} from './protocol-m2'
import { createCtrlFeed, type CtrlFeed } from './ctrl-feed'
import {
  createSessionFeed,
  historyCacheKey,
  historyRowFingerprint,
  isSessionFeedFrame,
  type SessionFeed,
} from './session-feed'
import { isFeedSyncFrame, parseFeedIdKey, type FeedSyncFrame } from './log/types'
import { getFeedStore, type AuthorityStore, type FeedStore } from '../../federation'
import { REMOTE_WAIT_ABANDONED_REASON, SELF_NODE_ID, type TeamMemberRuntimeStatus, type TeamStatus, type TeamVersionMismatch } from '../../../../shared/apps/team-types'
import { parseTeamSessionKey } from '../../../../shared/apps/im-keys'
import type {
  FederationMessage,
  JoinMember,
  JoinReject,
  JoinRequest,
  NodeId,
  OfficeContext,
  OfficePresenceSnapshot,
  PresenceSnapshot,
  SerializedWakeRequest,
  StreamFramesFrame,
  MemberStatusFrame,
} from './types'
import type { TurnCompletion } from '../team/message-bus'

const LOG_TAG = '[FedManager]'

/** How long joinOffice waits for a grant/reject before resolving failed. */
const JOIN_TIMEOUT_MS = 15_000

/**
 * Wait before asking again an office that refused this node's join, doubling
 * with each further refusal up to `max`. A relay ends every refused session, and
 * the 1–30 s reconnect backoff — reset by each re-authentication — made that a
 * refusal a second, all day.
 *
 * A version gap closes only when one side updates and restarts, so it starts
 * where a proven-bad address is next tried (UNREACHABLE_DIRECT_TTL_MS). A
 * refused credential can clear on the far side with no restart — an elected
 * authority learns this node's admission from the replicated roster — so other
 * reasons start at the slowest pace an ordinary drop is retried (the client's
 * 30 s backoff cap). `max` bounds how long a fixed office waits; whatever says
 * the answer may have changed asks sooner (see retryRefusedJoin).
 */
const REFUSED_JOIN_RETRY_MS = { version: 5 * 60_000, other: 30_000, max: 10 * 60_000 }

/** However often something prompts it, a refused join is asked again early at most this often. */
const REFUSED_JOIN_EARLY_RETRY_GAP_MS = 60_000

/**
 * Coalescing window for the throttled run-state roster refresh. A run flips
 * member status rapidly; this caps re-projections to one per window per office so
 * a busy team never floods the wire while still feeling live (sub-second).
 */
const ROSTER_REFRESH_COALESCE_MS = 750

/**
 * Cadence for the self-healing status re-projection. Member runtime status is a
 * live PROJECTION (working/idle derived from the local session ledger + the
 * remote-busy overlay), propagated to viewers on a best-effort roster broadcast.
 * A single dropped 'idle' edge would otherwise latch a stale working pulse on a
 * viewer forever (no periodic re-baseline, unlike presence heartbeat). While a
 * hosted office has any non-idle member, re-project on this cadence so a lost
 * edge self-corrects within one interval. Bounded to live work and coalesced
 * through scheduleRosterRefresh, so it is a floor — never a flood.
 */
const LIVENESS_REPROJECT_MS = 2500

/** Cadence of the per-office link health line: readable across a day of logs. */
const LINK_HEALTH_INTERVAL_MS = 60_000

/**
 * How long an advertised address stays marked unroutable. Long enough that a
 * wrong address is not re-dialed every election sweep, short enough that a peer
 * which was merely offline is reachable again without a restart.
 */
const UNREACHABLE_DIRECT_TTL_MS = 5 * 60_000

/**
 * After an office's members all read idle, keep re-projecting for this many extra
 * ticks. The stuck-'working' failure is a TERMINAL-edge loss (the last member
 * finishes, the one event-driven idle projection is dropped, and the now-quiet
 * office never re-projects). These grace ticks guarantee the terminal idle still
 * reaches viewers; the counter self-terminates to zero and the office goes quiet.
 */
const LIVENESS_IDLE_GRACE_TICKS = 3

/**
 * A dialed peer connection: the outbound sender plus an optional disposer that
 * tears the underlying socket down when the link is re-pointed again or the
 * office exits. A rig may return a bare {@link WsSender} (nothing to dispose).
 */
export interface DialedPeer {
  sender: WsSender
  dispose?: () => void
}

/**
 * Resolves an outbound connection aimed at a freshly-elected authority. Given
 * the office and the new authority's node id, it returns a sender pointed at
 * that node (or null when it cannot be reached). This is the single seam the
 * transport uses to re-form after a host loss: production injects a dialer that
 * opens a WsFederationClient against the peer's ADVERTISED URL (learned via the
 * roster address book); a test rig injects one backed by its in-memory hub.
 */
export type PeerDialer = (officeId: string, authorityNodeId: NodeId) => WsSender | DialedPeer | null

/** Default dialer: cannot reach any peer (see {@link PeerDialer}). */
const NO_PEER_DIALER: PeerDialer = () => null

export interface FederationManagerDeps {
  /** Host → joiner send; bootstrap passes websocket.ts sendFederationFrameToClient. */
  hostSend: (clientId: string, frame: FederationMessage) => boolean
  /** Authenticated office-member client ids for an office (host broadcast set). */
  hostListOfficeClients: (officeId: string) => string[]
  /**
   * Host → many joiners, serialized once (bootstrap passes websocket.ts
   * sendFederationFrameToClients). A `droppable` frame is skipped for a client
   * whose socket is backed up; returns the clients that skipped it. Absent →
   * one `hostSend` per client.
   */
  hostSendMany?: (
    clientIds: readonly string[],
    frame: FederationMessage,
    opts: { droppable: boolean; degrade?: () => FederationMessage | null }
  ) => string[]
  federationStore: FederationStore
  teamStore: TeamStore
  /** Office-credential verifier (injected so the manager never imports http/auth). */
  verifyCredential: (token: string) => OfficeCredentialLike | null
  /** Stable local node id; bootstrap passes () => getLocalIdentity().id. */
  getLocalNodeId: () => string
  serveModelCheck?: (item: ModelCheck, localOnly: boolean) => Promise<boolean>
  endHostedTask?: (officeId: string, epochId: string, requester: NodeId, expectedEnd?: number) => Promise<void>
  /**
   * Build the signed device-key proof answering a host's auth challenge (the
   * joiner leg of the node-identity handshake). Injected by bootstrap from
   * http/identity so this module never imports the key store. Absent → this
   * node cannot complete a federation-node handshake against an enforcing host.
   */
  makeAuthProof?: (nonce: string) => FederationAuthProof | null
  /**
   * Base URL of this node's own HTTP/WS server (remote-access lanUrl), advertised
   * at join/host time so peers can dial this node after a transport loss. Null
   * when no server is running — this node can then dial out but not be dialed.
   */
  getLocalAdvertisedUrl?: () => string | null
  /**
   * Human display name this node advertises when joining an office, shown as the
   * owner badge on the members it brings. Bootstrap passes
   * () => getLocalIdentity().displayName. Absent → the host renders a neutral
   * generic label.
   */
  getLocalDisplayName?: () => string | null
  /**
   * A member's live runtime status on this (authority) node, stamped into the
   * roster snapshot so a joiner animates the working pulse in step with the host.
   * Bootstrap passes the team runtime's getMemberStatus. Absent → 'idle' for every
   * member (M1 behaviour preserved).
   */
  getMemberRuntimeStatus?: (appId: string) => TeamMemberRuntimeStatus
  /**
   * The office's status as a viewer observes it (a member working outside the
   * office's own run still counts), stamped into the roster snapshot so joiners
   * do not sit on a stale 'idle'. Absent → the stored run status.
   */
  getObservableOfficeStatus?: (officeId: string) => TeamStatus
  /**
   * Everything a member is serving right now (run + conversations), each with a
   * human label the authority generated (P0-2), stamped into the roster snapshot
   * so a joiner can say "busy with another conversation". Bootstrap passes the
   * team runtime's getMemberBusy. Absent → no busy list projected.
   */
  getMemberBusy?: (appId: string, teamId: string) => import('../../../../shared/apps/team-types').RosterBusyEntry[]
  /**
   * Owner role: run a brought member's turn locally when a wake arrives over a
   * joined office. Bootstrap injects the local createDefaultSessionDeps adapter.
   * Absent → a wake on a joined office logs+drops (node owns no runnable member).
   *
   * May answer `undelivered` instead of running: the owner is the only side that
   * can refuse (its member is paused, its user withheld it), and that refusal
   * has to reach the sender as a non-delivery rather than an empty answer.
   */
  runLocalTurn?: (
    request: SerializedWakeRequest,
    inputAuthor?: import('../../../../shared/types/transcript').TeamInputAuthor
  ) => Promise<{ finalMessage: string | null; undelivered?: { reason: string } }>
  /**
   * Fired once per bound member when its owner node is confirmed-offline.
   * Bootstrap wires this to bus.resolvePendingWaitsForMember so a waiting lead
   * unblocks immediately. Applied to every office (host + joined). Absent →
   * confirmed-offline still fans out presence, but no kernel unblock is signalled.
   */
  onMemberConfirmedOffline?: (appId: string) => void
  /**
   * Presence projection changed for an office. Bootstrap maps this to a UI
   * `team:presence` event. Applied to every office. Absent → no UI signal.
   */
  onPresenceChange?: (officeId: string, snap: PresenceSnapshot) => void
  /**
   * The office roster changed (host: a node joined; joiner: a roster snapshot
   * was materialized). Bootstrap maps this to a `team:updated` UI event so the
   * renderer re-fetches roster + relationship graph. Applied to host + joined
   * offices. Absent → no UI signal.
   */
  onRosterChanged?: (officeId: string) => void
  /** A join actually added members to an office this node hosts. */
  onMembershipChanged?: (officeId: string, appIds: readonly string[]) => void
  /**
   * Joiner role: the host removed a member from this office. Bootstrap maps
   * this to a UI signal so the renderer drops the row immediately. The shadow
   * roster also re-converges via the accompanying roster re-broadcast.
   * `ownMember` is true when the removed member is one THIS node brought — a
   * kick the local user did not initiate, which the renderer surfaces to them.
   * Absent → the roster still converges; no immediate per-member signal.
   */
  onMemberRemovedRemote?: (officeId: string, appId: string, ownMember: boolean) => void
  /**
   * Joiner role: the host dissolved this office. Bootstrap maps this to a
   * neutral UI signal + tears down the joined office locally. Absent → the joiner
   * keeps a stale shadow office until the link drops.
   */
  onOfficeDissolvedRemote?: (officeId: string) => void
  /**
   * Host role: a joiner left the office → remove the members it brought. Bootstrap
   * maps this to teamService.removeMember per app (which re-projects member-removed
   * + re-broadcasts the roster, and reassigns the lead if one departed). The
   * manager has already verified each appId is owned by the leaving node.
   */
  onMemberLeft?: (officeId: string, appIds: string[]) => void
  /**
   * Joiner role: members of this node rejoined a joined office and took back
   * the duty this node kept when they left (see `TeamStore.materializeJoinedOffice`).
   * Only the owner publishes a member's profile, so bootstrap publishes theirs.
   */
  onDutiesRestored?: (officeId: string, appIds: string[]) => void

  // ── M2 authority/replication/resilience (all optional; absent → M1b behaviour) ──
  /** Durable replication log + tenure water marks (app_federation). Enables M2. */
  authorityStore?: AuthorityStore
  /**
   * Per-node feed store backing the ctrl/session feed planes. Injected like its
   * sibling stores; absent → the process-global `getFeedStore()` singleton (the
   * production wiring). A multi-node in-process bench injects one store per node
   * so each node's feed outbox/cursors stay isolated.
   */
  feedStore?: FeedStore
  /** Apply an admitted member write through the authority's kernel blackboard. */
  applyMemberWrite?: (record: MemberWriteRecord) => void
  /**
   * Apply a replicated office-shared row that belongs to the team layer: a
   * member's owner-authored profile, or a periodic check (whose apply also arms
   * or disarms this node's alarm).
   */
  applyOfficeState?: (op: OfficeStateOp, payload: Record<string, unknown>) => void
  /** The office's open run epoch, for post-handover reconciliation. */
  getCurrentRunEpoch?: (officeId: string) => { teamId: string; epochId: string } | null
  /** Owner reachability for a member appId (presence + kernel busy). */
  getOwnerStatus?: (officeId: string, appId: string) => OwnerStatus
  /** Re-drive an orphaned in_progress task after a handover. */
  reassignTask?: (officeId: string, task: BlackboardTask) => void
  /** Owner-side: resolve a published artifact ref to bytes (services/space). */
  resolveArtifactBytes?: (ref: ArtifactRef) => Promise<Uint8Array | null>
  /**
   * Owner-side: read an owned member's run transcript for an epoch. Injected
   * by bootstrap from app-chat (the federation layer never imports app-chat).
   * Absent → this node serves no history.
   */
  readMemberHistory?: ReadMemberHistory
  onMemberSuccess?: (session: { teamId: string; epochId: string; appId: string }, at: number, owner: NodeId) => void
  /**
   * Owner-side: abort an owned member's running turn. Injected by bootstrap from
   * app-chat (the federation layer never imports app-chat). Absent → this node
   * stops nothing.
   */
  stopMemberTurn?: StopMemberTurn
  /**
   * Owner-side: the same transcript read without the request-scoped seam, used
   * by the session-feed plane to proactively replicate an owned member's
   * transcript to every office node. Absent → no proactive replication (the
   * office stays on the pull-only history path).
   */
  readOwnedTranscript?: (
    teamId: string,
    appId: string,
    epochId: string,
    sinceSeq?: number
  ) => SerializedHistoryMessage[] | null
  /**
   * Whether a chat turn is currently running for a session key on THIS node.
   * The session-feed publisher withholds an in-flight turn's provisional trailing
   * message until the turn ends (see session-feed.ts). Absent → treated as idle
   * (the publisher's revision entries still self-heal any snapshot race).
   */
  isSessionActive?: (sessionKey: string) => boolean
  /**
   * A hot-standby applied replicated board rows (one live frame, one catch-up
   * page, or a snapshot). Bootstrap maps the rows to incremental renderer
   * events. Absent → no signal.
   */
  onReplicaApplied?: (officeId: string, applied: ReplicaAppliedBatch) => void
  onBoardCaughtUp?: (officeId: string) => void
  /**
   * A member's local transcript replica grew (session-feed apply or a
   * background tail refresh). Bootstrap maps this to a renderer event so an
   * open member panel silently reloads — the read path serves the local copy
   * instantly, and this signal is what keeps it live. Coalesced per member.
   */
  onMemberHistoryUpdated?: (info: { officeId: string; appId: string; epochId: string }) => void
  /** Ctrl-feed give-up override (ms); test seam, production uses the default. */
  ctrlGiveUpMs?: number
  /** Ctrl-feed retransmit-tick override (ms); test seam, production uses the default. */
  ctrlRetransmitMs?: number
  /** Refused-join retry overrides (ms); test seam, production uses the defaults. */
  refusedJoinRetryMs?: Partial<{ version: number; other: number; max: number; earlyGap: number }>
  /** Authority changed → neutral UI signal + re-point. */
  onAuthorityChange?: (officeId: string, authorityNodeId: NodeId, term: number) => void
  /** Office paused/resumed (partition minority) → neutral UI signal. */
  onOfficePaused?: (officeId: string, paused: boolean) => void
  /**
   * Joiner role: a recovery re-join was rejected AFTER the initial join had
   * settled — this node lost office membership (e.g. the authority no longer
   * recognizes it). Fired once per loss (re-armed by a later grant) so
   * bootstrap can tell the user instead of failing silently. `detail` is set
   * only when `reason` is VERSION_INCOMPATIBLE; a version refusal that first
   * met a still-pending join is told by that join's caller and not again here.
   */
  onOfficeAccessLost?: (officeId: string, reason: string, detail?: TeamVersionMismatch) => void
  /**
   * Joiner role: an office that had refused this node's join admitted it again,
   * so whatever the user was told about the refusal no longer holds. Once per
   * refusal.
   */
  onOfficeAccessRestored?: (officeId: string) => void
  /**
   * Transport-only re-form seam: resolve a sender to a newly-elected authority
   * after a host loss. See {@link PeerDialer}. Absent → {@link NO_PEER_DIALER}.
   */
  peerDialer?: PeerDialer
  /**
   * The authenticated identity bound to a host-side WS client (established by the
   * office-credential handshake in websocket.ts). A joined node authenticates as
   * its portable Identity.id, which is also its node id on the wire, so the host
   * uses this to assert an inbound frame's self-reported `fromNode` matches the
   * session that carried it — closing the same-office node-spoofing hole (a member
   * node cannot forge another node's id). Absent (or returns null for a client) →
   * the binding is not yet available, so the assertion is skipped and M1 behaviour
   * is preserved; injected → a mismatched frame is dropped at the host edge.
   */
  getSessionIdentity?: (clientId: string) => NodeId | null

  // ── Gateway relay (optional; absent → pure-LAN behaviour unchanged) ──
  /**
   * Effective federation gateway base URL, or null when relaying is off. When
   * set, hostOffice additionally attaches to the gateway so off-LAN members can
   * reach this office through the relay.
   */
  getGatewayUrl?: () => string | null
  /**
   * Ed25519 device-key signature (base64) over a gw:announce payload string.
   * Injected from http/identity by bootstrap. Absent → the gateway attachment
   * still relays frames but publishes no discovery announce.
   */
  signGatewayAnnounce?: (payload: string) => string
}

export interface JoinOfficeParams {
  officeId: string
  /** Host server base URL, e.g. http://host:3017 (the WsFederationClient upgrades it). */
  serverUrl: string
  credentialToken: string
  /** This node's own identity/context within the joined office. */
  selfContext: OfficeContext
  bringMembers: JoinMember[]
}

/**
 * Resolves a VERSION_INCOMPATIBLE refusal into which side is behind and, when
 * it is the team's current host, that person's display name — read from this
 * node's last-synced roster, since neither frame carries an identity.
 *
 * An absent `peerPv` still means the far side is behind: only a reject can
 * arrive without it (a grant without `pv` is admitted), every build that has
 * this function also reports its version on reject, and protocol versions only
 * go up — so a refusal without a version came from an older build. Undefined
 * only for an equal version, which the gate never refuses.
 *
 * Takes `teamStore` explicitly so a unit test can call it without a
 * coordinator or socket.
 */
export function resolveVersionMismatchDetail(
  teamStore: TeamStore,
  officeId: string,
  peerPv: number | undefined
): TeamVersionMismatch | undefined {
  if (peerPv === FEDERATION_PROTOCOL_VERSION) return undefined
  if (peerPv !== undefined && peerPv > FEDERATION_PROTOCOL_VERSION) return { direction: 'self' }
  const hostNodeId = teamStore.getTeamById(officeId)?.hostNodeId
  const peerName = hostNodeId
    ? teamStore.listMembersByTeam(officeId).find((m) => m.ownerNodeId === hostNodeId)?.ownerDisplayName ?? null
    : null
  return { direction: 'peer', peerName }
}

/**
 * Result of a member-history fetch. `stale` is true only when the messages are a
 * cached copy served because the owner was unreachable (or went silent mid-fetch)
 * — they may be missing the owner's latest messages, and the UI must say so. A
 * live fetch (even one merged with a cached prefix of finished turns) is not stale.
 */
export interface HistoryFetchResult {
  messages: SerializedHistoryMessage[]
  stale: boolean
}

/**
 * What `withdrawMembers` did. Only `sent` sent anything.
 * - `last-members`: they are all this node still has in the office, so taking
 *   them out is leaving it; the caller leaves instead.
 * - `authority-offline`: the authority is confirmed offline.
 * - `refused`: the office refuses this node's join.
 * - `not-joined`: no joined office here to send it on.
 */
export type WithdrawOutcome =
  | 'sent'
  | 'last-members'
  | 'authority-offline'
  | 'refused'
  | 'not-joined'

export interface FederationManager {
  checkRemoteModel(item: ModelCheck, owner: string): Promise<boolean>
  requestTaskEnd(officeId: string, epochId: string, host: NodeId, expectedEnd?: number): Promise<void>
  /** Create (or return) the host-role coordinator for an office this node authorities. */
  hostOffice(officeId: string): Federation
  /** Route an inbound host-side federation frame to the office's host coordinator. */
  handleHostInbound(ctx: { clientId: string; officeId: string; frame: unknown }): void
  /** Join a remote office over an outbound WS client; resolve on grant/reject/timeout. */
  joinOffice(params: JoinOfficeParams): Promise<{ ok: boolean; reason?: string; detail?: TeamVersionMismatch }>
  /** Stop + tear down a hosted or joined office. */
  leaveOffice(officeId: string): void
  /**
   * Joiner role: tell the host this node is leaving (drop every member it has
   * there) before tearing the joined office down locally, so the host roster
   * converges.
   */
  signalLeave(officeId: string): void
  /**
   * Joiner role: take some of this node's members out of a joined office while
   * staying in it. The authority removes them and the roster converges; neither
   * the re-join record nor a join-request this node re-sends brings them back.
   */
  withdrawMembers(officeId: string, appIds: string[]): WithdrawOutcome
  /** Whether this node serves the office: hosts it, or was elected its authority. */
  servesOffice(officeId: string): boolean
  getOffice(officeId: string): Federation | null
  listHostedOffices(): string[]
  listJoinedOffices(): string[]
  /** Read a remote member's cached spaceId (host role; populated at join). */
  getRemoteMemberSpaceId(appId: string): string | undefined
  /**
   * Authority role: send a wake to the owner node of a remote member over the
   * host office's link. Returns false when the office isn't hosted here or the
   * owner node has no client mapping yet.
   */
  sendWakeToMember(params: {
    officeId: string
    ownerNodeId: NodeId
    request: SerializedWakeRequest
    correlationId: string
  }): boolean
  /**
   * Authority role: register a one-shot callback fired when the matching
   * turn-complete frame arrives. Returns an unsubscribe to drop a stale waiter.
   */
  registerTurnComplete(correlationId: string, cb: (outcome: TurnCompletion) => void): ReceiptSubscription
  forgetLateReceipts(officeId: string, epochId: string, appId: string): void
  /**
   * Authority role: whether a member's turn is currently in flight on a REMOTE
   * owner (wake sent, turn-complete pending). The team runtime folds this into
   * getMemberStatus so boards/rosters pulse remote members too — the local
   * session ledger only knows turns executing on this node.
   */
  isMemberRemoteBusy(appId: string): boolean
  /**
   * Immediate reachability of a member's OWNER from this node's view: true for a
   * locally owned member, or a remote owner currently online + connected; false
   * when a remote owner is offline/unreachable. Drives the async send's honest
   * "not delivered" gate so a send to an offline teammate is reported at once.
   */
  isMemberReachable(appId: string, teamId?: string): boolean
  /**
   * Whether a stop request for this member would be sent at all: the office is
   * present here and the member's owner is neither offline nor suspected-dead,
   * with a live route when this node hosts the office. Mirrors the stop path's
   * own refusal rule, unlike {@link isMemberReachable} (a send gate that only
   * refuses confirmed-offline owners). Dissolution uses this so a peer whose
   * connection silently dropped is treated as unreachable during the window
   * before presence marks it offline.
   */
  isMemberStopReachable(appId: string, teamId: string): boolean
  /**
   * The RelayCapture sink: route a flushed activity batch for an owned member.
   * HOSTED here → re-broadcast to the office's other clients (the producing
   * member's events already fired locally, so do NOT apply again). JOINED →
   * forward to the host over the joined office's link. Bootstrap passes this to
   * createRelayCapture (sink = manager.relaySink).
   */
  relaySink(officeId: string, batch: StreamFramesFrame): void
  /**
   * M2: route an authoritative local blackboard write (from the global
   * onBlackboardWrite) to the hosting office's replication layer. No-op when the
   * office is not hosted here (this node is not its authority) or M2 is off.
   */
  routeAuthorityWrite(record: BlackboardWriteRecord): void
  /**
   * M2: a shadow office's location-aware blackboard routes a member write to its
   * host as a `blackboard-write` frame over the joined office's link.
   */
  sendMemberWrite(write: OutboundBlackboardWrite & { hostNodeId: NodeId }): void
  /**
   * Replicate an epoch lifecycle write (open/seal/reopen/rename/outcome) office-
   * wide so conversations + run history stay consistent on every node (P0-1).
   * Authority → single-writer log; joiner → routed to the host as a member write.
   */
  routeEpochWrite(epoch: { id: string; teamId: string }): void
  /**
   * Share an office-shared team-layer row (a member's owner-authored profile, a
   * periodic check) the same way epochs are shared.
   */
  routeOfficeStateWrite(teamId: string, op: OfficeStateOp, payload: Record<string, unknown>): void
  /** The per-office authority module (M2), or null when absent. */
  getOfficeAuthority(officeId: string): OfficeAuthority | null
  /**
   * Read-only presence + authority view for an office this node hosts or has
   * joined. Combines the coordinator's node presence snapshot with this node's
   * role and (when M2 is on) the authority state. Returns null when the office
   * is neither hosted nor joined here. Pure read — no state is created.
   */
  getOfficePresence(officeId: string): OfficePresenceSnapshot | null
  /**
   * Egress: re-project the full roster to every joiner of a hosted office on a
   * membership mutation. Wired to the team service's onRosterMutated hook.
   * No-op when the office is not hosted here.
   */
  broadcastRosterFor(officeId: string): void
  /**
   * Egress (throttled): coalesce a roster re-projection so the run-state plane —
   * team running status + per-member working/idle churn + the in-progress task
   * title — converges to joiners at a bounded rate during a run, without flooding
   * the wire on every member-status flip. Fired on run start/stop and on every
   * authoritative board write. No-op when this node does not serve the office
   * (it hosts it, or was elected its authority).
   */
  scheduleRosterRefresh(officeId: string): void
  /**
   * Egress: project a `member-removed` frame to every peer of an office this
   * node serves. Wired to the team service's onMemberRemoved hook.
   */
  projectMemberRemoved(officeId: string, appId: string): void
  /**
   * Egress: project an `office-dissolved` frame to every peer of an office this
   * node serves. Wired to the team service's onOfficeDissolved hook. Call BEFORE
   * local teardown so the frame still rides the live link.
   */
  projectOfficeDissolved(officeId: string): void
  /**
   * Viewer: pull a member's run transcript from the node that OWNS it. The
   * owner authorizes the request (serves only members it owns) and replies over
   * the history plane. Used by the http read side (eng-perms) to serve a viewer's
   * history request. Rejects when the office is not present here, has M2 off, or
   * the owner refuses/times out.
   */
  fetchMemberHistory(params: {
    officeId: string
    ownerNodeId: NodeId
    appId: string
    epochId: string
    /** Highest seq the viewer already holds; owner returns only the newer tail. */
    sinceSeq?: number
  }): Promise<HistoryFetchResult>
  /**
   * Abort the turn a remotely-owned member is running, on the node that OWNS it.
   * A turn lives in its owner's process, so this is the only way a stop pressed
   * here reaches one running there. Resolves with whether a turn was actually
   * running; rejects when the office is not present here, has M2 off, or the
   * owner refuses / cannot be reached.
   */
  stopMemberTurn(params: {
    officeId: string
    ownerNodeId: NodeId
    appId: string
    epochId: string
  }): Promise<boolean>
  /**
   * Viewer: pull a published artifact's bytes from the node that OWNS it, on
   * demand. The owner serves only PUBLISHED team artifacts it owns; a fetch for a
   * member owned by another joiner is relayed one hop through the host. Used by the
   * team runtime's `team_read_artifact` tool so a teammate can read a peer's
   * deliverable regardless of which machine produced it. Rejects when the office is
   * not present here / M2 off, or the owner refuses/times out.
   */
  fetchArtifact(params: { officeId: string; ref: ArtifactRef }): Promise<Uint8Array>
  /**
   * Transport-only reconfiguration seam: swap the outbound sender of an office's
   * link in place. The coordinator, authority, and inbound handler are untouched;
   * only where outgoing frames go changes. Lets a survivor's outbound leg be
   * redirected to a new peer target after a host loss (or be driven end-to-end by
   * a test rig) without rebuilding the office. Returns false when no office with
   * that id is hosted or joined here.
   */
  repointLink(officeId: string, newSendTarget: WsSender): boolean
  /**
   * Resolve a sender to `authorityNodeId` via the injected {@link PeerDialer} and
   * repoint the office's link to it. The convenience path a survivor (or the test
   * rig) calls on "new authority elected/received". Returns false when the office
   * is not hosted/joined here OR the dialer cannot reach that node.
   */
  redialToAuthority(officeId: string, authorityNodeId: NodeId): boolean
  /**
   * Abandon a direct leg to `nodeId` that cannot connect, restoring the route the
   * office joined over. Called when the dialed transport reports itself
   * unreachable. Returns false when there was no such leg to abandon.
   */
  abandonDirectLeg(officeId: string, nodeId: NodeId, reason: string): boolean
  /**
   * Re-drive a joined office's join-request to its current authority so a newly
   * elected authority enrolls this survivor (roster re-entry). Called after a
   * redial and on a dialed-leg reconnect. No-op for a host office.
   */
  reenrollWithAuthority(officeId: string): boolean
  /**
   * Someone asked how this office stands (its page, or a status question). If it
   * had refused this node's join and the latest try is over a minute old, it is
   * asked again: they may have come to see whether it works now. Cheap enough
   * for every read of the office.
   */
  noteOfficeViewed(officeId: string): void
  /**
   * The conversations local viewers render in detail (renderer declarations and
   * remote clients). Team sessions of joined offices whose member another node
   * owns are subscribed at the authority, so this node receives only the live
   * streams it shows. Bootstrap feeds it from the visibility registry.
   */
  setWatchedSessions(conversationIds: ReadonlySet<string>): void
  /**
   * A peer node's dialable base URL from the office's address book (joined:
   * in-memory host-projected; hosted: persisted office_nodes). Null when unknown.
   */
  getNodeAddress(officeId: string, nodeId: NodeId): string | null
  /**
   * Inbound entry for frames arriving over a DIALED peer connection (production
   * PeerDialer). `fromNode` is the dialed peer's identity, used to attribute
   * frames that carry no payload source (feed-sync). Drops when the office is gone.
   */
  deliverInbound(officeId: string, frame: FederationMessage, fromNode: NodeId): void
  /**
   * OS resume: grant every hosted and joined office a presence grace window so a
   * machine waking from sleep re-baselines its peers instead of mass-confirming
   * them offline. Wired to powerMonitor 'resume' in bootstrap.
   */
  handleSystemResume(): void
  stopAll(): void
}

interface HostedOffice {
  federation: Federation
  /** The office's outbound link, kept so its sender can be repointed (transport seam). */
  link: LanMeshLink
  /** nodeId ↔ clientId, learned when a join-request arrives on a clientId. */
  nodeToClient: Map<NodeId, string>
  /**
   * The clientId a stream-frames batch is currently being processed for, set just
   * before delivering it into the coordinator so the host re-broadcast can exclude
   * the producing client. Without this the host fan-out echoes a producer's own
   * frames back to it, which (combined with relay re-capture) forms the A→B→A
   * amplification loop. Null when no stream batch is in flight.
   */
  streamOriginClientId: string | null
  /** The node a batch being re-sent arrived from over the relay (never echoed back to it). */
  streamOriginNode: NodeId | null
  /** M2 per-office authority module (election/replication/reconcile/scope/artifact). */
  authority?: OfficeAuthority
  /** Outbound gateway attachment when the office is relayed, else undefined. */
  gateway?: GatewayAttachClient
  /**
   * Nodes reachable via the gateway, learned from relayed inbound frames. Kept
   * exclusive with nodeToClient per node: whichever path a node's frames last
   * arrived on is its return path.
   */
  nodeToGateway: Set<NodeId>
  /** Reliable ctrl-plane transport (wake/turn-complete over the feed outbox); undefined only if the feed store is unavailable. */
  ctrlFeed?: CtrlFeed
  /** Multi-replica session-transcript plane; undefined when the feed store or transcript reader is unavailable. */
  sessionFeed?: SessionFeed
  /** Which viewers asked for which live streams. */
  streamRecipients: StreamRecipients
  /** Droppable frames skipped for a backed-up LAN client since start (health line). */
  lanShed: number
  /** Clients whose first skip has been logged. */
  lanShedLogged: Set<string>
  /** Frames dropped since start because their node had been refused admission (health line). */
  refusedDropped: number
  /**
   * Members are asked to join again on the next room claim: the first one since
   * this node started hosting, or one after another node held the room. A claim
   * after an ordinary reconnect (sleep, a network change) leaves them alone.
   */
  rejoinOnClaim: boolean
}

interface JoinedOffice {
  federation: Federation
  client: WsFederationClient
  /** The office's outbound link, kept so its sender can be repointed (transport seam). */
  link: LanMeshLink
  /**
   * The office's UPSTREAM outbound sender — initially the join client aimed at
   * the host, replaced by repointLink after an authority change. The link's
   * router falls back to it for any target without a more direct path, so the
   * ctrl shim and per-peer routing survive a repoint (a bare link.repoint would
   * discard both). Held as a mutable ref so the router closure follows swaps.
   */
  upstream: { send: WsSender }
  /**
   * The leg this office JOINED over — the relay session, or the LAN host. Kept so
   * an unreachable direct leg can be abandoned back to a route known to work.
   */
  joinUpstream: WsSender
  /**
   * nodeId ↔ clientId for PEERS whose frames arrive on this node's own WS
   * server (peer-dialed sessions during/after a host loss; the re-formed star
   * when this node is elected authority). Replies ride the same socket back.
   */
  peerClients: Map<NodeId, string>
  /**
   * Election-window direct dial legs to survivors, opened when the believed
   * authority is confirmed-offline so claims/votes ride reachable transports
   * instead of the dead upstream. A leg is torn down as soon as a better path
   * exists: the peer's own inbound session (peerClients) or the re-formed star
   * (followers close all legs after redialing the new authority).
   */
  electionLegs: Map<NodeId, DialedPeer>
  /** M2 per-office authority module (this node may be elected to host on handover). */
  authority?: OfficeAuthority
  /** Reliable ctrl-plane transport (wake/turn-complete over the feed outbox); undefined only if the feed store is unavailable. */
  ctrlFeed?: CtrlFeed
  /** Multi-replica session-transcript plane; undefined when the feed store or transcript reader is unavailable. */
  sessionFeed?: SessionFeed
  /** The join-request sent at join, kept so a redial/reconnect can re-drive it to a
   *  newly-elected authority (roster re-entry after a host loss). */
  joinRequest?: JoinRequest
  /**
   * Members that left the office since it was joined here: taken out by this
   * node, or removed by its authority (only this node's own are looked up). In
   * memory only — a join builds a new JoinedOffice, and nothing short of a join
   * brings a member back.
   */
  departed: Set<string>
  /**
   * Set from a refused join until a grant. This node is not in the office
   * meanwhile: its presence FSM judges nobody (silence from an office that
   * refuses us must not start an election), the user is told once, and the log
   * says it once. A refusal for another reason starts a new one.
   */
  refusal?: {
    reason: JoinReject['reason']
    since: number
    /** Refused sessions so far; each doubles the wait before the next try. */
    refusals: number
    /** The latest try, refused or prompted early; early tries are spaced from it. */
    lastTriedAt: number
    /** Who refused, when known: that node seen on our version is reason to ask again. */
    refusedBy: NodeId | null
  }
  /**
   * The authority this office last subscribed to and advertised its own feeds to
   * on a roster. Rosters arrive on every board write, so both happen once per
   * authority and again after a reconnect or re-enroll clears this.
   */
  rosterWiredHost?: NodeId | null
  /** Live streams this node's viewers show, subscribed at the authority. */
  streamWatch: StreamWatch
  /** While this node is the elected authority: which peers asked for which live streams. */
  streamRecipients: StreamRecipients
  /** The peer a live batch being re-sent arrived from (never echoed back to it). */
  streamOriginNode: NodeId | null
  /** Version of the last roster applied (null: from an authority that sends none). */
  rosterVersion: number | null
  /** A full roster has been asked for and not yet received. */
  rosterRequested: boolean
  /**
   * Set when the upstream session proved to be a RELAY (the gateway sent
   * gw:host-lost): the gateway base URL this office rides. An election win
   * then claims the room over it (term-locked gw:host-attach) instead of
   * dialing WAN peers directly; an authority change re-enrolls over the same
   * relay session.
   */
  gatewayServerUrl?: string
  /** The room claim opened when THIS node wins an election on a relay office. */
  gateway?: GatewayAttachClient
}

export function createFederationManager(deps: FederationManagerDeps): FederationManager {
  const hosted = new Map<string, HostedOffice>()
  const joined = new Map<string, JoinedOffice>()
  const taskEnds = createTaskEndRequests()
  const modelChecks = createModelCheckLink({
    self: () => deps.getLocalNodeId(),
    authority: office => servedFederation(office) ? null : believedAuthorityNode(office),
    serves: (office, from) => !!servedFederation(office) && !!getOfficeAuthority(office)?.canWriteForNode(from),
    serve: (item, localOnly) => deps.serveModelCheck?.(item, localOnly) ?? Promise.resolve(false),
    send(office, peer, frame) {
      const room = getOffice(office)
      const join = joined.get(office)
      if (!room || !peer || peer === deps.getLocalNodeId() || !isOnline(office, peer) || getOfficeAuthority(office)?.isPaused() ||
          (join && (join.refusal || !join.client.getHealth().connected))) throw new Error('Office unavailable')
      room.link.send(peer, frame)
    },
  })

  async function requestTaskEnd(officeId: string, epochId: string, host: NodeId, expectedEnd?: number): Promise<void> {
    const join = joined.get(officeId)
    if (!join || join.refusal || !join.client.getHealth().connected || believedAuthorityNode(officeId) !== host || join.authority?.isPaused()) {
      throw new Error('Task host unavailable')
    }
    await taskEnds.request(officeId, epochId, host, deps.getLocalNodeId(), frame => join.federation.link.send(host, frame), expectedEnd)
  }
  // Remote member appId → spaceId, cached at join for later wake addressing.
  const remoteMemberSpaceIds = new Map<string, string>()
  const wakeScope = createScopeGate({ store: deps.teamStore })
  // Viewer-side replay: re-fires received activity frames as local agent events
  // (renderer zero-change). Shared across offices; dedup is keyed per-sessionKey.
  const streamReplay: StreamReplay = createStreamReplay()
  // Feed store: injected per-node (bench) or the process-global singleton (prod).
  const resolveFeedStore = (): FeedStore | null => deps.feedStore ?? getFeedStore()
  // Transport re-form seam: how a survivor reaches a newly-elected authority.
  const peerDialer: PeerDialer = deps.peerDialer ?? NO_PEER_DIALER
  const refusedJoinRetry = {
    ...REFUSED_JOIN_RETRY_MS,
    earlyGap: REFUSED_JOIN_EARLY_RETRY_GAP_MS,
    ...deps.refusedJoinRetryMs,
  }
  // Live dialed-peer connections per office (from redialToAuthority). Disposed
  // when the office re-points again or exits, so an abandoned dial never keeps
  // reconnecting to a peer we no longer target.
  const dialedPeers = new Map<string, () => void>()
  // `${officeId}|${nodeId}` → the advertised address that proved unroutable from
  // here, and when. Held so the leg is not re-dialed straight back at the same
  // address; expires so a transient outage still recovers on its own.
  const unreachableDirect = new Map<string, { address: string; at: number }>()
  // In-memory node address book per JOINED office, learned from the host's
  // roster projection — the fast lookup layer over the persisted office_nodes
  // rows (peer cards are persisted too, presence-untracked, so the book and the
  // election roster survive a restart; see isPresenceTracked on the coordinator).
  const officeAddressBooks = new Map<string, Map<NodeId, string>>()

  // Per-office coalescing timers for throttled roster refresh: a busy run flips
  // member status many times a second, so the run-state plane is rate-limited to
  // at most one re-projection per ROSTER_REFRESH_COALESCE_MS per office.
  const rosterRefreshTimers = new Map<string, ReturnType<typeof setTimeout>>()

  // Resolve a node's bound members for confirmed-offline fan-out via the
  // persistent owner_node_id binding. Per-office so the FSM only fans
  // out members that actually belong to the offline node in that office.
  function membersForNode(officeId: string, nodeId: NodeId): NodeBoundMember[] {
    return deps.teamStore
      .listMembersByTeam(officeId)
      .filter((m) => m.ownerNodeId === nodeId)
      .map((m) => ({ appId: m.appId, memberIdentity: m.memberIdentity ?? null }))
  }

  // Persist (or refresh) the re-join record for a joined office so a restart can
  // reconnect without the user re-entering the invite. The invite token is an
  // at-rest secret; the store envelope-encodes it on write.
  //
  // A join bringing more members adds to the members already there: the office
  // keeps them, so the record must too (only an explicit exit drops one).
  function writeJoinedConnection(
    officeId: string,
    serverUrl: string,
    inviteToken: string,
    bringMembers: JoinMember[]
  ): void {
    const existing = deps.federationStore
      .listJoinedOfficeConnections()
      .find((c) => c.officeId === officeId)
    const bringAppIds = [...new Set([...(existing?.bringAppIds ?? []), ...bringMembers.map((m) => m.appId)])]
    if (bringAppIds.length === 0) return
    const now = Date.now()
    deps.federationStore.upsertJoinedOfficeConnection({
      officeId,
      serverUrl,
      inviteToken,
      bringAppIds,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    })
  }

  // Every exit this node hears of passes here: a member it took out, or any
  // member the authority removed. The join-request this node re-sends — the
  // manager's copy for a reconnect or re-enroll and the coordinator's for its
  // recovery paths — must not bring one back: a host still holding a valid
  // invite admits it again.
  function forgetInJoinRequest(officeId: string, appIds: readonly string[]): void {
    const live = joined.get(officeId)
    if (!live) return
    for (const appId of appIds) live.departed.add(appId)
    if (!live.joinRequest) return
    live.joinRequest = {
      ...live.joinRequest,
      bringMembers: live.joinRequest.bringMembers.filter((m) => !appIds.includes(m.appId)),
    }
    live.federation.coordinator.rememberJoinRequest(live.joinRequest)
  }

  // Remove one brought app from a joined office's re-join record. When that
  // empties the record's bring set, the node no longer keeps any member here →
  // delete the record so the next start does not auto-rejoin. Returns whether
  // the app was in this node's bring set (i.e. one of OUR members was removed).
  function dropBroughtApp(officeId: string, appId: string): boolean {
    forgetInJoinRequest(officeId, [appId])
    const conn = deps.federationStore
      .listJoinedOfficeConnections()
      .find((c) => c.officeId === officeId)
    if (!conn) return false
    const remaining = conn.bringAppIds.filter((id) => id !== appId)
    if (remaining.length === conn.bringAppIds.length) return false
    if (remaining.length === 0) {
      deps.federationStore.removeJoinedOfficeConnection(officeId)
      return true
    }
    deps.federationStore.upsertJoinedOfficeConnection({
      ...conn,
      bringAppIds: remaining,
      updatedAt: Date.now(),
    })
    return true
  }

  /**
   * Compose the per-office M2 authority module over a link. Returns undefined when
   * M2 is off (no authorityStore injected) → the office runs M1b behaviour only.
   * The module's send/broadcast ride the office's own link; its callbacks bridge
   * back to the manager/bootstrap (run epoch, owner status, reassign, member-write
   * apply, authority-change UI). `owner` is passed for an office this node
   * created (hostOffice).
   */
  function buildAuthority(
    officeId: string,
    link: FederationLink,
    owner?: OfficeAuthorityDeps['owner']
  ): OfficeAuthority | undefined {
    const authorityStore = deps.authorityStore
    if (!authorityStore) return undefined
    return createOfficeAuthority({
      ...(owner ? { owner } : {}),
      officeId,
      selfNodeId: deps.getLocalNodeId(),
      federationStore: deps.federationStore,
      authorityStore,
      teamStore: deps.teamStore,
      send: (to, frame) => link.send(to, frame),
      broadcast: (frame) => link.broadcast(frame),
      getCurrentRunEpoch: () => deps.getCurrentRunEpoch?.(officeId) ?? null,
      getOwnerStatus: (appId) => deps.getOwnerStatus?.(officeId, appId) ?? 'idle',
      reassignTask: (task) => deps.reassignTask?.(officeId, task),
      applyMemberWrite: (record) => deps.applyMemberWrite?.(record),
      applyOfficeState: (op, payload) => deps.applyOfficeState?.(op, payload),
      onBecomeAuthority: (term) => {
        // The successor records itself as authority (term-state already did).
        // Mark its own node row online so its replication views include it,
        // then project the roster to the survivors over the direct legs — the
        // star re-forms around this node as peers redial + re-enroll (their
        // inbound sessions replace the legs one by one).
        ensureSelfNode(officeId)
        // Relay office: claim the room with the new term (the gateway's term
        // lock admits a higher tenure immediately and refuses a stale one).
        ensureJoinedGatewayTakeover(officeId)
        const successor = joined.get(officeId) ?? hosted.get(officeId)
        // Winning flips this node to full host-semantics presence tracking
        // (every ledger row). Peer rows may carry stale lastSeen from before
        // the handover — grant one fresh grace window so survivors get the
        // full re-enroll budget before any of them can be confirmed offline.
        successor?.federation.coordinator.notifyResume()
        successor?.federation.coordinator.broadcastRoster()
        console.log(`${LOG_TAG} became office authority office=${officeId} term=${term}`)
      },
      onAuthorityChange: (nodeId, term) => {
        // Transport re-form: when the authority moved to a PEER, point this
        // office's outbound leg at it (best-effort — an unreachable peer leaves
        // the office paused, honestly). A successful redial re-forms the star,
        // so the election-window dial legs are torn down (one route per peer,
        // no steady-state ambiguity). A move to SELF needs no dial; the
        // initial believed-authority alignment never fires this callback.
        if (nodeId !== deps.getLocalNodeId()) {
          const join = joined.get(officeId)
          if (join?.gatewayServerUrl) {
            // Relay office: the upstream gateway session routes member frames
            // to whichever host holds the room — the new authority claims it
            // with its term — so re-enroll over the relay; no WAN dial.
            join.gateway?.close()
            join.gateway = undefined
            reenrollWithAuthority(officeId)
            closeElectionLegs(officeId)
          } else if (redialToAuthority(officeId, nodeId)) {
            closeElectionLegs(officeId)
          }
        }
        deps.onAuthorityChange?.(officeId, nodeId, term)
      },
      onStepdown: () => console.log(`${LOG_TAG} stepped down as authority office=${officeId}`),
      onPausedChange: (paused) => deps.onOfficePaused?.(officeId, paused),
      resolveArtifactBytes: (ref) => deps.resolveArtifactBytes?.(ref) ?? Promise.resolve(null),
      readMemberHistory: deps.readMemberHistory,
      stopMemberTurn: deps.stopMemberTurn,
      onReplicaApplied: deps.onReplicaApplied,
      onBoardCaughtUp: deps.onBoardCaughtUp,
    })
  }

  /** Ensure this node has its own office_nodes row (needed for election views). */
  function ensureSelfNode(officeId: string): void {
    const self = deps.getLocalNodeId()
    const displayName = deps.getLocalDisplayName?.() ?? null
    const advertisedUrl = deps.getLocalAdvertisedUrl?.() ?? null
    const existing = deps.federationStore.getNode(officeId, self)
    // The row also feeds the roster's ownerDisplayName + the address book, so
    // refresh it when the advertised name/URL changed (or was never stamped).
    if (existing && existing.displayName === displayName && existing.advertisedUrl === advertisedUrl) return
    deps.federationStore.upsertNode({
      nodeId: self,
      officeId,
      identity: self,
      displayName,
      // The creator/host is the earliest joiner; a small stamp keeps it front in
      // candidate order while it is alive (and excluded once offline).
      joinedAt: existing?.joinedAt ?? 1,
      lastSeen: Date.now(),
      status: 'online',
      advertisedUrl,
    })
  }

  // Host-role overlay of members currently working on a REMOTE owner. Every
  // mutation schedules a throttled roster refresh so viewers animate the
  // working/idle transition (see remote-busy-overlay.ts).
  const remoteBusy = createRemoteBusyOverlay((officeId) => scheduleRosterRefresh(officeId))
  const receipts = createTurnReceipts(remoteBusy.clear)

  // ── Self-healing status renewal ────────────────────────────────────────────
  //
  // Member runtime status is a best-effort projection with no per-status ack; a
  // dropped 'idle' edge cannot self-correct on its own (unlike presence, which
  // re-baselines every heartbeat). This loop supplies the missing re-baseline:
  // while any member of a hosted office is non-idle it re-projects the roster,
  // and it keeps a bounded grace of extra projections after work ends so the
  // terminal idle is not lost either. Per-office grace counter, remaining ticks.
  const livenessGraceTicks = new Map<string, number>()

  /** Whether any member of a hosted office currently reads non-idle (working /
   *  waiting_user / error) — folds the local session ledger AND the remote-busy
   *  overlay through the injected getMemberRuntimeStatus, so a member working on
   *  a remote owner keeps the office "live" too. */
  function officeHasActiveMember(officeId: string): boolean {
    const getStatus = deps.getMemberRuntimeStatus
    if (!getStatus) return false
    for (const m of deps.teamStore.listMembersByTeam(officeId)) {
      if (getStatus(m.appId) !== 'idle') return true
    }
    return false
  }

  function livenessReprojectTick(): void {
    for (const officeId of [...hosted.keys(), ...joined.keys()]) {
      if (!servedFederation(officeId)) continue
      try {
        if (officeHasActiveMember(officeId)) {
          livenessGraceTicks.set(officeId, LIVENESS_IDLE_GRACE_TICKS)
          scheduleRosterRefresh(officeId)
          continue
        }
        const remaining = livenessGraceTicks.get(officeId) ?? 0
        if (remaining > 0) {
          livenessGraceTicks.set(officeId, remaining - 1)
          scheduleRosterRefresh(officeId)
        } else {
          livenessGraceTicks.delete(officeId)
        }
      } catch (err) {
        // A store closed mid-teardown or a transient projection error must never
        // break the renewal loop for the other offices.
        console.warn(
          `${LOG_TAG} liveness re-projection failed office=${officeId}: ${
            err instanceof Error ? err.message : String(err)
          }`
        )
      }
    }
  }

  /**
   * WS-server clients of this node (the host's joiners, or peers that dialed an
   * elected authority): one frame to many, where a `droppable` one may be reduced
   * with `degrade` for a backed-up client. Returns the clients it was reduced for.
   */
  function sendToClients(
    clientIds: readonly string[],
    frame: FederationMessage,
    opts: { droppable: boolean; degrade?: () => FederationMessage | null }
  ): string[] {
    if (clientIds.length === 0) return []
    if (deps.hostSendMany) return deps.hostSendMany(clientIds, frame, opts)
    for (const clientId of clientIds) deps.hostSend(clientId, frame)
    return []
  }

  /** Relayed nodes confirmed offline are skipped: the relay would only drop the frame. */
  function isOnline(officeId: string, node: NodeId): boolean {
    return deps.federationStore.getNode(officeId, node)?.status !== 'offline'
  }

  /**
   * A live batch arriving at the node that serves the office, from any source (a
   * LAN or dialed-in session, the relay, an election leg): accepted only from the
   * node that owns the streamed member, and re-sent to everyone but that node.
   * `producer` must be the proven sender, never a label the frame carries.
   */
  function acceptServedStream(
    officeId: string,
    link: LanMeshLink,
    producer: NodeId | null,
    frame: StreamFramesFrame,
    setOrigin: (node: NodeId | null) => void
  ): void {
    if (!producer || !ownsStreamSession(officeId, producer, frame.sessionKey)) {
      console.warn(`${LOG_TAG} stream-frames origin mismatch office=${officeId} from=${producer} key=${frame.sessionKey}; dropping`)
      return
    }
    setOrigin(producer)
    try {
      link.deliver(producer, frame)
    } finally {
      setOrigin(null)
    }
  }

  /** The host's route for a live batch: its LAN clients, then its relayed members. */
  function hostedStreamRoute(entry: HostedOffice, officeId: string): StreamRoute {
    const listed = new Set(deps.hostListOfficeClients(officeId))
    const clientOf = new Map<NodeId, string>()
    for (const [node, clientId] of entry.nodeToClient) {
      if (listed.has(clientId) && clientId !== entry.streamOriginClientId) clientOf.set(node, clientId)
    }
    const relayed = entry.gateway
      ? [...entry.nodeToGateway].filter((node) => node !== entry.streamOriginNode && isOnline(officeId, node))
      : []
    return {
      nodes: [...clientOf.keys(), ...relayed],
      send: (nodes, frame, opts) => {
        const lan = nodes.flatMap((node) => clientOf.get(node) ?? [])
        const shed = sendToClients(lan, frame, opts)
        if (shed.length > 0) noteLanShed(officeId, entry, shed, frame.kind)
        for (const node of nodes) if (!clientOf.has(node)) entry.gateway?.send(node, frame)
      },
    }
  }

  /** An elected authority's route for a live batch: peers that dialed it, election legs, a claimed relay room. */
  function joinedStreamRoute(officeId: string, entry: JoinedOffice): StreamRoute {
    const self = deps.getLocalNodeId()
    const nodes = new Set<NodeId>([...entry.peerClients.keys(), ...entry.electionLegs.keys()])
    const room = entry.gateway?.isAttached() ? entry.gateway : null
    if (room) {
      for (const n of deps.federationStore.listNodesByOffice(officeId)) {
        if (n.status !== 'offline') nodes.add(n.nodeId)
      }
    }
    nodes.delete(self)
    if (entry.streamOriginNode) nodes.delete(entry.streamOriginNode)
    return {
      nodes: [...nodes],
      send: (targets, frame, opts) => {
        const direct = targets.flatMap((node) => entry.peerClients.get(node) ?? [])
        sendToClients(direct, frame, opts)
        for (const node of targets) {
          if (entry.peerClients.has(node)) continue
          const leg = entry.electionLegs.get(node)
          if (leg) leg.sender(node, frame)
          else room?.send(node, frame)
        }
      },
    }
  }

  /** Authority: a viewer's stream subscription change (sessions of this office only). */
  function handleStreamSubscription(
    recipients: StreamRecipients,
    officeId: string,
    from: NodeId,
    frame: StreamSubscribeFrame
  ): void {
    if (parseTeamSessionKey(frame.sessionKey)?.teamId !== officeId) {
      console.warn(`${LOG_TAG} stream subscription for a foreign session office=${officeId} from=${from}; ignoring`)
      return
    }
    if (frame.kind === 'stream-subscribe') recipients.subscribe(from, frame.sessionKey)
    else recipients.unsubscribe(from, frame.sessionKey)
  }

  function noteLanShed(officeId: string, entry: HostedOffice, shed: string[], kind: string): void {
    entry.lanShed += shed.length
    for (const clientId of shed) {
      if (entry.lanShedLogged.has(clientId)) continue
      entry.lanShedLogged.add(clientId)
      console.warn(`${LOG_TAG} client backed up; reducing droppable frames office=${officeId} client=${clientId} first=${kind}`)
    }
  }

  /**
   * Per peer: how far it has acknowledged this node's outbox, how far behind that
   * leaves it, and how many wakes are unanswered. A peer stuck at 0 while the
   * backlog grows is a channel that never came up.
   */
  function describeDelivery(officeId: string, ctrlFeed: CtrlFeed | undefined): string {
    if (!ctrlFeed) return 'ctrl-feed unavailable'
    const self = deps.getLocalNodeId()
    const parts = deps.federationStore
      .listNodesByOffice(officeId)
      .filter((n) => n.nodeId !== self)
      .map((n) => {
        const d = ctrlFeed.peerDelivery(n.nodeId)
        const behind = d.behind > 0 ? `(-${d.behind})` : ''
        const wakes = d.pendingWakes > 0 ? `(wakes:${d.pendingWakes})` : ''
        return `${n.displayName ?? n.nodeId}=${d.deliveredUpTo}${behind}${wakes}`
      })
    return parts.length > 0 ? parts.join(' ') : 'no peers'
  }

  // The replication log is retained whole (see DESIGN), so its size rides the
  // health line every LOG_STATS_EVERY_TICKS ticks to keep growth observable.
  const LOG_STATS_EVERY_TICKS = 10
  let healthTicks = 0

  function describeReplicationLog(officeId: string): string {
    if (healthTicks % LOG_STATS_EVERY_TICKS !== 0 || !deps.authorityStore) return ''
    const stats = deps.authorityStore.getLogStats(officeId)
    return ` replicationLog=${stats.rows}rows/${Math.round(stats.bytes / 1024)}KB`
  }

  /** Inbound volume by plane (or kind), as `name:frames/KB` — the per-joiner cost the cluster tier bounds. */
  function describeReceived(received: Record<string, { frames: number; bytes: number }>): string {
    return Object.entries(received)
      .map(([plane, r]) => `${plane}:${r.frames}/${Math.round(r.bytes / 1024)}`)
      .join(',')
  }

  /**
   * One line per office, per minute: the transport, whether it is up, and how far
   * each peer is behind on what this node addressed to it.
   *
   * A pair of members that cannot hear each other is otherwise indistinguishable
   * from a quiet office — the roster is green, the board still updates (it is
   * broadcast), and the sender's own record says "sent". This line separates the
   * states that matter: channel never established, dead direct leg, transport
   * down, peer not acknowledging.
   */
  function linkHealthTick(): void {
    receipts.sweep()
    healthTicks += 1
    for (const [officeId, entry] of joined) {
      try {
        const link = entry.client.getHealth()
        const linkState = link.connected
          ? link.refused ? 'up(refused)' : 'up'
          : link.refused ? `parked(${Math.ceil(link.refused.retryInMs / 1000)}s)` : `down(${link.failedAttempts})`
        console.log(
          `${LOG_TAG} health office=${officeId} role=joined via=${dialedPeers.has(officeId) ? 'direct-leg' : 'join-link'}` +
            ` link=${link.url} ${linkState}` +
            (entry.refusal ? ` refused=${entry.refusal.reason}x${entry.refusal.refusals}` : '') +
            (link.withheld > 0 ? ` withheld=${link.withheld}` : '') +
            ` shed=${link.dropped.control}/${link.dropped.stream}/${link.dropped.feed}/${link.dropped.artifact}` +
            ` acked[${describeDelivery(officeId, entry.ctrlFeed)}] nodePendingReceipts=${receipts.size} lateReceipts=${receipts.detached} pendingAdmission=${entry.federation.coordinator.pendingWakeAdmissions()}` +
            ` rx=${describeReceived(link.received)}` +
            ` rxKinds=${describeReceived(link.receivedByKind)}` +
            describeReplicationLog(officeId)
        )
      } catch (err) {
        console.warn(
          `${LOG_TAG} health line failed office=${officeId}: ${err instanceof Error ? err.message : String(err)}`
        )
      }
    }
    for (const [officeId, entry] of hosted) {
      try {
        const refusal = entry.gateway?.getRefusal()
        const relay = !entry.gateway
          ? 'off'
          : entry.gateway.isAttached()
            ? 'attached'
            : refusal
              ? `refused(${refusal.code}${refusal.pinnedTerm !== null ? ` pinned=${refusal.pinnedTerm}` : ''})`
              : 'detached'
        const tenure = entry.authority?.ownerTenure?.describe()
        console.log(
          `${LOG_TAG} health office=${officeId} role=host relay=${relay}` +
            (tenure ? ` ${tenure}` : '') +
            ` lanClients=${entry.nodeToClient.size} relayed=${entry.nodeToGateway.size} lanShed=${entry.lanShed}` +
            (entry.refusedDropped > 0 ? ` refusedDropped=${entry.refusedDropped}` : '') +
            ` acked[${describeDelivery(officeId, entry.ctrlFeed)}] nodePendingReceipts=${receipts.size} lateReceipts=${receipts.detached} pendingAdmission=${entry.federation.coordinator.pendingWakeAdmissions()}` +
            describeReplicationLog(officeId)
        )
      } catch (err) {
        console.warn(
          `${LOG_TAG} health line failed office=${officeId}: ${err instanceof Error ? err.message : String(err)}`
        )
      }
    }
  }

  const healthTimer: ReturnType<typeof setInterval> = setInterval(linkHealthTick, LINK_HEALTH_INTERVAL_MS)
  if (typeof healthTimer.unref === 'function') healthTimer.unref()

  const livenessTimer: ReturnType<typeof setInterval> = setInterval(
    livenessReprojectTick,
    LIVENESS_REPROJECT_MS
  )
  if (typeof livenessTimer.unref === 'function') livenessTimer.unref()

  function dispatchTurnComplete(correlationId: string, outcome: TurnCompletion, from?: NodeId, officeId?: string): void {
    if (from && remoteBusy.ownerNodeId(correlationId) === from && !receipts.peer(correlationId)) remoteBusy.clear(correlationId)
    receipts.complete(correlationId, outcome, from, officeId)
  }

  /**
   * Relay-office election win: claim the office's gateway room as its new host
   * with a term-locked gw:host-attach. Members keep their existing relay
   * sessions; the gateway routes their frames to this node once attached.
   * No-op for LAN offices (no gatewayServerUrl) or when already claimed.
   */
  function ensureJoinedGatewayTakeover(officeId: string): void {
    const join = joined.get(officeId)
    if (!join?.gatewayServerUrl || join.gateway) return
    if (!deps.makeAuthProof) {
      console.warn(`${LOG_TAG} relay takeover needs an auth proof factory office=${officeId}`)
      return
    }
    join.gateway = new GatewayAttachClient({
      gatewayUrl: join.gatewayServerUrl,
      officeId,
      makeAuthProof: deps.makeAuthProof,
      getTerm: () => join.authority?.getTerm() ?? 0,
      onFrame: (frame, from) => {
        const live = joined.get(officeId)
        if (!live) return
        if ((frame as { officeId?: unknown }).officeId !== officeId) return
        if (frame.kind === 'stream-frames') {
          // The relay-stamped sender is the only proof of origin a batch has.
          acceptServedStream(officeId, live.federation.link as LanMeshLink, from ?? null, frame, (node) => {
            live.streamOriginNode = node
          })
          return
        }
        const src = resolveFromNode(frame) ?? from ?? deps.getLocalNodeId()
        ;(live.federation.link as LanMeshLink).deliver(src, frame)
      },
      onStateChange: (state) => {
        if (state !== 'attached') return
        console.log(`${LOG_TAG} relay room claimed office=${officeId} term=${join.authority?.getTerm() ?? 0}`)
        const live = joined.get(officeId)
        // Re-baseline presence (the takeover gap is not peer silence), then
        // project the roster so survivors converge on the new center.
        live?.federation.coordinator.notifyResume()
        live?.federation.coordinator.broadcastRoster()
      },
      signAnnounce: deps.signGatewayAnnounce,
      getIdentityId: () => deps.getLocalNodeId(),
      getEndpoints: () => {
        const url = deps.getLocalAdvertisedUrl?.() ?? null
        return url ? [url] : []
      },
      getDisplayName: () => deps.getLocalDisplayName?.() ?? undefined,
    })
  }

  /**
   * Idempotently open the host's gateway attachment for an office. Split out of
   * office creation so an office hosted BEFORE the gateway URL was configured
   * picks the gateway up on the next hostOffice() call (invite minting goes
   * through it) instead of staying LAN-only until an app restart. A live client
   * is kept as-is; a URL change while attached applies on restart.
   */
  function ensureGatewayAttach(officeId: string, entry: HostedOffice): void {
    if (entry.gateway) return
    const gatewayUrl = deps.getGatewayUrl?.() ?? null
    if (!gatewayUrl) return
    if (!deps.makeAuthProof) {
      console.warn(
        `${LOG_TAG} gateway configured but no auth proof factory; office=${officeId} stays LAN-only`
      )
      return
    }
    entry.gateway = new GatewayAttachClient({
      gatewayUrl,
      officeId,
      makeAuthProof: deps.makeAuthProof,
      getTerm: () => entry.authority?.getTerm() ?? 0,
      onFrame: (frame, from) => handleGatewayInbound(officeId, frame, from),
      // A relay outage silences every relayed peer at once; when the room is
      // re-claimed, grant presence grace so the outage is not mass-confirmed as
      // peer death the moment frames resume.
      onStateChange: (state) => {
        if (state !== 'attached') return
        entry.federation?.coordinator.notifyResume()
        entry.authority?.ownerTenure?.onRoomClaimed()
        if (entry.rejoinOnClaim) {
          entry.rejoinOnClaim = false
          askMembersToRejoin(officeId, entry)
        }
      },
      // A member elected while this node was away holds the room: keep the
      // refused session, the one path to that member until the office is back.
      onAttachRefused: (refusal) => {
        entry.rejoinOnClaim = true
        const tenure = entry.authority?.ownerTenure
        if (!tenure) return false
        tenure.onRoomRefused(refusal.pinnedTerm)
        return true
      },
      signAnnounce: deps.signGatewayAnnounce,
      getIdentityId: () => deps.getLocalNodeId(),
      getEndpoints: () => {
        const url = deps.getLocalAdvertisedUrl?.() ?? null
        return url ? [url] : []
      },
      getDisplayName: () => deps.getLocalDisplayName?.() ?? undefined,
    })
    console.log(`${LOG_TAG} gateway attach opened office=${officeId} url=${gatewayUrl}`)
  }

  /**
   * The room was just claimed after this node started or after another node held
   * it. A member that reconnected meanwhile sent its join into a room this node
   * did not hold and stays unadmitted, hearing no broadcast, until the gateway
   * times its session out a minute later. The room delivers an addressed frame to
   * such a session, so ask every known member to join again. Each join costs a
   * presence broadcast and a roster, so an ordinary reconnect, after which the
   * relay still holds every member as admitted, does not ask.
   */
  function askMembersToRejoin(officeId: string, entry: HostedOffice): void {
    const self = deps.getLocalNodeId()
    let asked = 0
    for (const node of deps.federationStore.listNodesByOffice(officeId)) {
      if (node.nodeId === self || entry.nodeToClient.has(node.nodeId)) continue
      entry.gateway?.send(node.nodeId, { kind: 'rejoin-request', officeId })
      asked++
    }
    if (asked > 0) console.log(`${LOG_TAG} room claimed; asked members to rejoin office=${officeId} members=${asked}`)
  }

  /**
   * Build the reliable ctrl-plane transport for an office (wake / turn-complete
   * over the feed outbox). This is the SINGLE messaging path — wake/turn-complete
   * always ride the durable, effectively-once feed. Returns undefined only when the
   * feed store is unavailable (a misconfiguration), in which case the shim leaves
   * those frames on the raw transport rather than dropping them. `onWake` re-injects
   * the wake as a normal frame so the coordinator's existing handleWake (dedup /
   * coalescing / run) runs unchanged; `onTurnComplete` resolves the authority
   * waiter; `sendToPeer` routes feed-sync frames over the office link (those frames
   * are never intercepted by the link's ctrl shim).
   */
  function buildCtrlFeed(officeId: string, link: LanMeshLink): CtrlFeed | undefined {
    const feedStore = resolveFeedStore()
    if (!feedStore) return undefined
    const cf = createCtrlFeed({
      officeId,
      selfNodeId: deps.getLocalNodeId(),
      feedStore,
      sendToPeer: (peer, frame) => link.send(peer, frame),
      onWake: ({ correlationId, request, from }) =>
        link.deliver(from, { kind: 'wake', officeId, correlationId, request, fromNode: from }),
      onTurnComplete: ({ correlationId, outcome, from }) => dispatchTurnComplete(correlationId, outcome, from, officeId),
      onReceiptWait: (id, ms, from) => receipts.wait(id, officeId, from, ms),
      // An undelivered wake (target gone before ack) resolves the sender's
      // completion waiter as `undelivered` — the sender learns "never arrived" in
      // bounded time instead of hanging on the long completion backstop.
      onUndeliverable: ({ correlationId, target, reason }) => {
        console.warn(
          `${LOG_TAG} wake undeliverable office=${officeId} target=${target} corr=${correlationId} reason=${reason}`
        )
        dispatchTurnComplete(correlationId, { kind: 'undelivered', reason }, target, officeId)
      },
      ...(deps.ctrlGiveUpMs !== undefined ? { giveUpMs: deps.ctrlGiveUpMs } : {}),
      ...(deps.ctrlRetransmitMs !== undefined ? { retransmitIntervalMs: deps.ctrlRetransmitMs } : {}),
    })
    cf.start()
    return cf
  }

  /**
   * Build the multi-replica session-transcript plane for an office. Every node
   * runs one: owners publish their members' transcripts into per-session feeds,
   * every peer replicates them locally (history opens from the local copy and
   * survives an offline owner), and the office authority additionally serves the
   * mirrored feeds onward so joiner↔joiner replication rides the star topology.
   * Returns undefined when the feed store or transcript reader is unavailable —
   * the office then stays on the pull-only history path.
   */
  function buildSessionFeed(
    officeId: string,
    link: LanMeshLink,
    servesMirror: () => boolean
  ): SessionFeed | undefined {
    const feedStore = resolveFeedStore()
    const readOwnedTranscript = deps.readOwnedTranscript
    if (!feedStore || !readOwnedTranscript) return undefined
    const sf = createSessionFeed({
      officeId,
      selfNodeId: deps.getLocalNodeId(),
      feedStore,
      sendToPeer: (peer, frame) => link.send(peer, frame),
      broadcast: (frame) => link.broadcast(frame),
      readOwnedTranscript,
      isSessionActive: (sessionKey) => deps.isSessionActive?.(sessionKey) ?? false,
      onApplied: ({ ownerNodeId, appId, epochId }, message) => {
        if (message.teamTurnSucceededAt) observeSuccess({ officeId, ownerNodeId, appId, epochId }, message)
        notifyMemberHistoryUpdated(officeId, appId, epochId)
      },
      servesMirror,
      // Entries may come from the author itself, from the office authority (the
      // star's serving replica), or over a joined office's single upstream leg —
      // which the transport labels with THIS node's id after authenticating it.
      acceptEntriesFrom: (from, author) =>
        from === author || from === deps.getLocalNodeId() || from === believedAuthorityNode(officeId),
      authorityNodeId: () => believedAuthorityNode(officeId),
      wantsReplica: (feedKey) => wantsReplica(officeId, feedKey, servesMirror),
      // Only the serving node announces peer by peer; a joiner's own feeds go
      // to its single upstream as a broadcast.
      announceTargets: () =>
        servesMirror()
          ? deps.federationStore
              .listNodesByOffice(officeId)
              .filter((n) => n.nodeId !== deps.getLocalNodeId() && n.status !== 'offline')
              .map((n) => n.nodeId)
          : null,
      epochEndedAt: (epochId) => deps.teamStore.getEpochById(epochId)?.endedAt ?? null,
    })
    sf.start()
    return sf
  }

  // Coalesce per-member history-updated signals: replica batches apply row by
  // row, and one renderer reload per burst is enough.
  const historyUpdateTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const HISTORY_UPDATE_COALESCE_MS = 400

  function notifyMemberHistoryUpdated(officeId: string, appId: string, epochId: string): void {
    if (!deps.onMemberHistoryUpdated) return
    const key = `${officeId}\u0000${appId}\u0000${epochId}`
    if (historyUpdateTimers.has(key)) return
    const timer = setTimeout(() => {
      historyUpdateTimers.delete(key)
      deps.onMemberHistoryUpdated!({ officeId, appId, epochId })
    }, HISTORY_UPDATE_COALESCE_MS)
    if (typeof timer.unref === 'function') timer.unref()
    historyUpdateTimers.set(key, timer)
  }

  /** The coordinator of an office this node hosts or has joined. */
  function officeCoordinator(officeId: string): Federation['coordinator'] | undefined {
    return (hosted.get(officeId) ?? joined.get(officeId))?.federation.coordinator
  }

  /** The node this office's writes are believed to be served by (authority/host). */
  function believedAuthorityNode(officeId: string): NodeId | null {
    return (
      deps.authorityStore?.getAuthorityState(officeId)?.authorityNodeId ??
      deps.teamStore.getTeamById(officeId)?.hostNodeId ??
      null
    )
  }

  /**
   * The office this node currently serves: one it hosts and still holds the
   * authority of, or one it joined and was elected the authority of. Roster,
   * governance egress and office-state capture follow this, not the first host.
   */
  function servedFederation(officeId: string): Federation | undefined {
    const host = hosted.get(officeId)
    if (host) return !host.authority || host.authority.isAuthoritySelf() ? host.federation : undefined
    const join = joined.get(officeId)
    return join && !join.refusal && join.authority?.isAuthoritySelf() ? join.federation : undefined
  }

  /**
   * Sender of a host frame from a relay that does not stamp one: the host's own
   * claim, else the authority it holds the room for. A relayed request names its
   * requester, so it is attributed to the authority that relayed it.
   */
  function unstampedRelayOrigin(officeId: string, frame: FederationMessage): NodeId | null {
    const relayed = (frame.kind === 'history-request' || frame.kind === 'stop-turn-request' || frame.kind === 'artifact-fetch') &&
      frame.relayed === true
    return (relayed ? null : resolveFromNode(frame)) ?? believedAuthorityNode(officeId)
  }

  function matchesTransportSource(officeId: string, from: NodeId, frame: FederationMessage): boolean {
    // History relays preserve the original viewer; replies still use the authenticated hop.
    if (frame.kind === 'history-request' && frame.relayed === true) {
      return frame.teamId === officeId && from === believedAuthorityNode(officeId)
    }
    // Stop and artifact-fetch relays keep the requester's fromNode the same way
    // (authority/stop-turn.ts, authority/artifact-fetch.ts); only the authority relays.
    if ((frame.kind === 'stop-turn-request' || frame.kind === 'artifact-fetch') && frame.relayed === true) {
      return frame.officeId === officeId && from === believedAuthorityNode(officeId)
    }
    const claimed = resolveFromNode(frame)
    return !claimed || claimed === from
  }

  /**
   * Split one inbound feed-sync frame between the two feed planes: session
   * feeds (transcript replication) vs the ctrl feed (wake/turn-complete).
   */
  function routeFeedFrame(
    officeId: string,
    ctrlFeed: CtrlFeed | undefined,
    sessionFeed: SessionFeed | undefined,
    from: NodeId,
    frame: FeedSyncFrame
  ): void {
    if (isSessionFeedFrame(officeId, frame)) sessionFeed?.handleFrame(from, frame)
    else ctrlFeed?.handleFrame(from, frame)
  }

  /**
   * The link's ctrl shim: a DIRECTED wake / turn-complete is published to the
   * reliable ctrl-feed outbox (durable, effectively-once) instead of a
   * fire-and-forget raw send; returns true when it consumed the frame. The feed's
   * outbox holds an entry until the peer subscribes and its cursor replays it, so a
   * send that races ahead of the join/subscribe is delivered, not lost — no per-peer
   * gate needed. Feed-sync frames and broadcasts (to === null) are never
   * intercepted. Only when the feed store is unavailable (ctrlFeed undefined) do
   * these frames stay on the raw transport.
   */
  function ctrlShimSend(ctrlFeed: CtrlFeed | undefined, to: NodeId | null, frame: FederationMessage): boolean {
    if (!ctrlFeed || to === null) return false
    if (frame.kind === 'wake') {
      ctrlFeed.publishWake(to, frame.correlationId, frame.request)
      return true
    }
    if (frame.kind === 'turn-wait') {
      ctrlFeed.publishReceiptWait(to, frame.correlationId, frame.waitMs)
      return true
    }
    if (frame.kind === 'turn-complete') {
      ctrlFeed.publishTurnComplete(to, frame.correlationId, frame.outcome)
      return true
    }
    return false
  }

  function canDispatchWake(officeId: string, from: NodeId, request: SerializedWakeRequest): boolean {
    const candidates = request.teamContext.fromAppId
      ? [request.teamContext.fromAppId]
      : deps.teamStore.listMembersByTeam(officeId).filter(member => member.ownerNodeId === from).map(member => member.appId)
    return candidates.some(appId => wakeScope.canCoordinationWrite(officeId, appId)
      && wakeScope.canContact(officeId, appId, request.appId))
  }

  function hostOffice(officeId: string): Federation {
    const existing = hosted.get(officeId)
    if (existing) {
      // The gateway URL may have been configured after this office was first
      // hosted; re-invoking host (e.g. minting an invite) heals the attachment.
      ensureGatewayAttach(officeId, existing)
      return existing.federation
    }

    const entry: HostedOffice = {
      federation: undefined as unknown as Federation,
      link: undefined as unknown as LanMeshLink,
      nodeToClient: new Map(),
      streamOriginClientId: null,
      streamOriginNode: null,
      nodeToGateway: new Set(),
      streamRecipients: createStreamRecipients(),
      lanShed: 0,
      lanShedLogged: new Set(),
      refusedDropped: 0,
      rejoinOnClaim: true,
    }

    // Host link: send(nodeId) resolves a clientId then hostSend; broadcast fans
    // out to every authenticated office-member client. A missing mapping is a
    // dropped frame with a warning (never a throw). On a broadcast, the client a
    // stream batch arrived on is EXCLUDED so the host never echoes a producer's
    // own frames back to it (loop prevention, layer 1).
    const link: LanMeshLink = new LanMeshLink((to: NodeId | null, frame: FederationMessage) => {
      if (to === null) {
        if (frame.kind === 'stream-frames') {
          fanOutStream(frame, entry.streamRecipients, hostedStreamRoute(entry, officeId))
          return
        }
        sendToClients(deps.hostListOfficeClients(officeId), frame, { droppable: false })
        // Relayed members: the gateway fans a null-addressed frame out to every
        // admitted room member.
        entry.gateway?.send(null, frame)
        return
      }
      // Reliable ctrl-plane: a directed wake / turn-complete rides the feed outbox
      // (durable, effectively-once) — the single messaging path.
      if (ctrlShimSend(entry.ctrlFeed, to, frame)) return
      const clientId = entry.nodeToClient.get(to)
      if (!clientId) {
        if (entry.gateway?.isAttached() && entry.nodeToGateway.has(to)) {
          entry.gateway.send(to, frame)
          return
        }
        console.warn(`${LOG_TAG} host send: no client for node=${to} office=${officeId}`)
        return
      }
      if (!deps.hostSend(clientId, frame)) {
        console.warn(`${LOG_TAG} host send failed node=${to} client=${clientId} office=${officeId}`)
      }
    })
    entry.link = link

    // Gateway relay: when a gateway is configured, the host also opens an
    // outbound attachment and claims the office's room so off-LAN members can
    // be relayed. Requires the device-key proof factory — the gateway admits a
    // host session on that proof alone.
    ensureGatewayAttach(officeId, entry)

    // M2 authority module for this hosted office (undefined when M2 is off).
    // This node created the office, so it takes it back from a tenure elected
    // while it was away.
    const authority = buildAuthority(officeId, link, {
      sendTo: (to, frame) => {
        const gateway = entry.gateway
        // While another node holds the room, the refused session reaches that node alone.
        if (gateway?.getRefusal()) return gateway.sendToRoomHost(frame)
        if (to === null) return false
        if (entry.nodeToClient.has(to)) {
          link.send(to, frame)
          return true
        }
        // Addressed straight to the room: a node that has not been heard from
        // yet (a pending session) is still reachable there.
        if (gateway?.isAttached()) {
          gateway.send(to, frame)
          return true
        }
        return false
      },
      onTermRaised: () => entry.gateway?.reattach(),
      claimRoom: (term) => entry.gateway?.reattach(term),
    })

    const federation = createFederation({
      context: { officeId, selfNodeId: deps.getLocalNodeId() },
      link,
      federationStore: deps.federationStore,
      teamStore: deps.teamStore,
      verifyCredential: deps.verifyCredential,
      // Suspend-safe silence clock so a host sleep does not mass-confirm peers.
      monotonicNow: () => performance.now(),
      listMembersForNode: (nodeId) => membersForNode(officeId, nodeId),
      // A confirmed-offline owner's members can no longer be "working": their
      // turn-complete will never arrive, so drop any in-flight remote-busy
      // entries FIRST — otherwise the roster keeps a dead member pulsing for
      // the full busy TTL. Then run the kernel unblock.
      onMemberConfirmedOffline: (appId) => {
        remoteBusy.clearForApp(appId)
        deps.onMemberConfirmedOffline?.(appId)
      },
      onPresenceChange: deps.onPresenceChange
        ? (snap) => deps.onPresenceChange!(officeId, snap)
        : undefined,
      onRemoteMemberSpaceId: (appId, spaceId) => remoteMemberSpaceIds.set(appId, spaceId),
      // Owner role on the HOST: a joiner woke a member this host OWNS. Run the turn
      // locally and reflux turn-complete to the joiner (symmetric with the joiner's
      // owner role). Absent → a wake for a host-owned member would log+drop.
      getWakeAuthority: () => believedAuthorityNode(officeId) ?? deps.getLocalNodeId(),
      canDispatchWake: (from, request) => canDispatchWake(officeId, from, request),
      onWake: deps.runLocalTurn ? (request, sink, from) => runOrForwardWakeOnHost(officeId, request, sink, from) : undefined,
      onReceiptWait: (id, ms, from) => receipts.wait(id, officeId, from, ms),
      onTurnComplete: (correlationId, outcome, from) => dispatchTurnComplete(correlationId, outcome, from, officeId),
      // Host role: a joiner left → drop the members it brought and re-converge.
      onMemberLeave: (from, appIds) => handleMemberLeaveOnHost(officeId, from, appIds),
      // Host: a join changed the roster → refresh the authority's renderer.
      onRosterChanged: deps.onRosterChanged
        ? () => deps.onRosterChanged!(officeId)
        : undefined,
      onMembershipChanged: deps.onMembershipChanged,
      // HOST office: stream-frames from a joiner → replay so the authority's
      // renderer/WS see the remote member, then re-broadcast to the office's
      // other clients (the sender already has them locally; viewer dedup guards
      // any overlap). Broadcasting to all is acceptable for M1b.
      onStreamFrames: (batch) => {
        streamReplay.apply(batch)
        link.broadcast(batch)
      },
      // M2: route authority/replication/artifact frames to the per-office module.
      onM2Frame: (from, frame) => {
        if (frame.kind === 'stream-subscribe' || frame.kind === 'stream-unsubscribe') {
          handleStreamSubscription(entry.streamRecipients, officeId, from, frame)
          return
        }
        if (frame.kind === 'model-check' || frame.kind === 'model-result') return modelChecks.receive(officeId, from, frame)
        if (frame.kind === 'task-end-request' || frame.kind === 'task-end-check') {
          const { epochId, fid } = frame
          const reply = (ok: boolean) => link.send(from, { kind: 'task-end-response', officeId, epochId, fromNode: deps.getLocalNodeId(), reFid: fid, fid: randomUUID(), ok })
          if (!deps.endHostedTask || (frame.kind === 'task-end-check' && !Number.isSafeInteger(frame.expectedEnd)) ||
              frame.officeId !== officeId || frame.fromNode !== from || typeof epochId !== 'string' || !epochId || typeof fid !== 'string' ||
              !authority?.isAuthoritySelf() || authority.isPaused() || !authority.canWriteForNode(from)) {
            console.warn(`${LOG_TAG} task end refused office=${officeId} from=${from} reason=invalid-request-or-scope`)
            reply(false)
            return
          }
          void deps.endHostedTask(officeId, epochId, from, frame.kind === 'task-end-check' ? frame.expectedEnd : undefined).then(() => reply(true), error => {
            console.warn(`${LOG_TAG} task end failed office=${officeId} epoch=${epochId} from=${from}`, error)
            reply(false)
          })
          return
        }
        authority?.handle(from, frame)
      },
      // Feed planes: route inbound feed-sync frames to this office's session or
      // ctrl feed (the coordinator supplies the delivering peer as the source).
      onFeedFrame: (from, frame) => routeFeedFrame(officeId, entry.ctrlFeed, entry.sessionFeed, from, frame),
      // A confirmed-offline node keeps its queued wakes PENDING in the durable
      // outbox (a WAN tunnel flap must not fail messages the outbox will deliver
      // on reconnect); the ctrl-feed give-up deadline is the sole undeliverable
      // arbiter. Forward the transition so the handover layer can react (M2). A
      // node coming online is advertised every session feed this authority
      // serves, so a late joiner backfills all transcripts without waiting for
      // the re-announce tick.
      onNodePresence: (nodeId, status) => {
        if (status === 'offline') {
          entry.sessionFeed?.dropPeer(nodeId)
          entry.streamRecipients.dropNode(nodeId)
        }
        if (status === 'online') entry.sessionFeed?.advertiseAllTo(nodeId)
        authority?.onNodePresence(nodeId, status)
      },
      // M2: stamp the join-grant with the current tenure.
      getJoinGrantExtras: authority ? () => authority!.getJoinGrantExtras() : undefined,
      // Committed roster: a node admission rides the replicated blackboard log,
      // so every replica's quorum denominator converges to the committed set.
      onNodeAdmitted: authority ? (node) => authority!.replicateNodeAdmitted(node) : undefined,
      // Run-context: stamp the roster snapshot with the open run epoch so a joiner
      // derives the live session key and renders an in-progress run's history.
      getCurrentRunEpoch: () => deps.getCurrentRunEpoch?.(officeId)?.epochId ?? null,
      // Run-context: stamp each member's live status so a joiner's topology
      // animates the working pulse + run banner in step with the host. Bootstrap
      // passes the runtime's status (which already folds in this manager's
      // remote-busy overlay via isMemberRemoteBusy).
      getMemberRuntimeStatus: deps.getMemberRuntimeStatus,
      getObservableOfficeStatus: deps.getObservableOfficeStatus,
      // Run-context: stamp each member's live busy assignments (run + conversations)
      // with authority-generated labels so a joiner's board can say "busy with
      // another conversation" truthfully (P0-2).
      ...(deps.getMemberBusy ? { getMemberBusy: (appId: string) => deps.getMemberBusy!(appId, officeId) } : {}),
    })
    entry.federation = federation
    entry.authority = authority
    entry.ctrlFeed = buildCtrlFeed(officeId, link)
    // The host is the office authority → it serves mirrored session feeds so
    // joiner↔joiner transcript replication rides the star topology.
    entry.sessionFeed = buildSessionFeed(officeId, link, () => true)
    hosted.set(officeId, entry)
    // The host is this office's authority: make sure it has a node row + believes
    // it is the authority at the current tenure (term 0+ on first host).
    if (authority) {
      ensureSelfNode(officeId)
      authority.termState.setAuthority(deps.getLocalNodeId(), authority.termState.getTerm())
    }
    federation.coordinator.start()
    console.log(`${LOG_TAG} hosting office=${officeId}`)
    return federation
  }

  function handleHostInbound(ctx: { clientId: string; officeId: string; frame: unknown }): void {
    const entry = hosted.get(ctx.officeId)
    if (!entry) {
      // Not hosted here — but a JOINED office can also receive inbound WS
      // sessions: after a host loss, peers dial each other (election traffic,
      // re-form) and their frames arrive on this node's WS server. Route them
      // into the joined office's coordinator with the same edge assertions.
      const joinedEntry = joined.get(ctx.officeId)
      if (joinedEntry) {
        handleJoinedInbound(joinedEntry, ctx)
        return
      }
      console.warn(`${LOG_TAG} inbound for unhosted office=${ctx.officeId}; dropping frame`)
      return
    }
    const frame = ctx.frame as FederationMessage
    // The frame's inner officeId must match the office the session's credential
    // authenticated for (ctx.officeId is credential-derived) — a cross-office
    // frame smuggled over a valid session is dropped at the edge.
    if ((frame as { officeId?: unknown }).officeId !== ctx.officeId) {
      console.warn(`${LOG_TAG} inbound officeId mismatch office=${ctx.officeId}; dropping ${frame.kind}`)
      return
    }
    // The node identity the sending session PROVED at its auth handshake. Null
    // when the transport doesn't bind identities (e.g. an in-memory test rig);
    // a proven identity activates every origin assertion below.
    const sessionIdentity = deps.getSessionIdentity?.(ctx.clientId) ?? null
    const fromNode = resolveFromNode(frame)
    // A node whose join was refused is not in the office until a join of its is
    // admitted: drop everything else it sends, so its traffic neither keeps it
    // looking online nor (re)subscribes it to this node's ctrl feed. Counted for
    // the health line; the refusal itself was logged.
    const sender = fromNode ?? sessionIdentity
    if (sender && frame.kind !== 'join-request' && entry.federation.coordinator.isAdmissionRefused(sender)) {
      entry.refusedDropped += 1
      return
    }
    if (!fromNode) {
      // Feed-sync frames (subscribe/entries/ack/nack) carry no payload fromNode, so
      // attribute them to the sending peer's NODE id — the ctrl-feed producer keys
      // its per-peer cursors + push targets on that node id, so a raw clientId would
      // break the push back (the host resolves clientId FROM node id, not vice
      // versa). Prefer the proven session identity; else reverse-map the learned
      // nodeToClient binding for this client. Dropping them (as an unknown-source
      // frame) is what left a peer's subscribe unregistered → its pushes never sent.
      if (isFeedSyncFrame(frame)) {
        let peer = sessionIdentity
        if (!peer) {
          for (const [node, cid] of entry.nodeToClient) {
            if (cid === ctx.clientId) {
              peer = node
              break
            }
          }
        }
        if (peer) {
          ;(entry.federation.link as LanMeshLink).deliver(peer, frame)
        } else {
          console.warn(`${LOG_TAG} feed-sync frame from unmapped client=${ctx.clientId} office=${ctx.officeId}; dropping`)
        }
        return
      }
      // turn-complete and stream-frames carry no source node but must still
      // reach the host coordinator: turn-complete resolves the pending wait by
      // correlationId; stream-frames is replayed + re-broadcast by onStreamFrames.
      // Their origin is asserted against the session identity instead.
      if (frame.kind === 'stream-frames') {
        // Origin assertion: the producing session must OWN the member whose
        // session key it streams for — otherwise any member of the office could
        // inject fabricated activity for someone else's member.
        if (sessionIdentity !== null && !ownsStreamSession(ctx.officeId, sessionIdentity, frame.sessionKey)) {
          console.warn(
            `${LOG_TAG} stream-frames origin mismatch office=${ctx.officeId} session=${sessionIdentity} key=${frame.sessionKey}; dropping`
          )
          return
        }
        // Mark the producing client so the synchronous re-broadcast inside
        // onStreamFrames excludes it (no echo back to the producer → no loop).
        // Delivery is synchronous, so clear it immediately after.
        entry.streamOriginClientId = ctx.clientId
        try {
          ;(entry.federation.link as LanMeshLink).deliver(ctx.clientId, frame)
        } finally {
          entry.streamOriginClientId = null
        }
        return
      }
      if (frame.kind === 'turn-complete' || frame.kind === 'turn-wait') {
        // Origin assertion: only the node the wake was sent TO may complete its
        // correlation — a peer must not be able to forge another member's turn
        // outcome. An unknown correlation passes through (the dispatcher warns
        // and drops it as a no-waiter completion).
        const expected = receipts.peer(frame.correlationId) ?? remoteBusy.ownerNodeId(frame.correlationId)
        if (sessionIdentity !== null && expected !== undefined && expected !== sessionIdentity) {
          console.warn(
            `${LOG_TAG} turn-complete origin mismatch office=${ctx.officeId} corr=${frame.correlationId} session=${sessionIdentity} expected=${expected}; dropping`
          )
          return
        }
        const peer = sessionIdentity ?? (expected && entry.nodeToClient.get(expected) === ctx.clientId ? expected : null)
        if (peer) (entry.federation.link as LanMeshLink).deliver(peer, frame)
        else console.warn(`${LOG_TAG} receipt refused office=${ctx.officeId} reason=unbound connection`)
        return
      }
      console.warn(`${LOG_TAG} inbound frame without source node office=${ctx.officeId}; dropping`)
      return
    }
    // Assert the frame's self-reported fromNode matches the session's
    // authenticated identity (see FederationManagerDeps.getSessionIdentity); a
    // mismatch is a spoof attempt — drop it here.
    if ((sessionIdentity !== null || frame.kind === 'task-end-request' || frame.kind === 'task-end-check' || frame.kind === 'model-check' || frame.kind === 'model-result') && fromNode !== sessionIdentity) {
      console.warn(
        `${LOG_TAG} inbound fromNode spoof office=${ctx.officeId} claimed=${fromNode} session=${sessionIdentity}; dropping`
      )
      return
    }
    // Learn (or refresh) the nodeId → clientId mapping so subsequent host sends
    // resolve. A join-request is the first frame that carries the binding, but
    // refreshing on every frame keeps the map correct across reconnects.
    entry.nodeToClient.set(fromNode, ctx.clientId)
    // A direct client session supersedes any earlier gateway path for this node.
    entry.nodeToGateway.delete(fromNode)
    if (frame.kind === 'join-request') {
      handleJoinOnHost(ctx.officeId, entry, fromNode, frame)
      return
    }
    // Reliable ctrl-plane: consume this peer's ctrl feed so its turn-completes
    // arrive reliably. Any frame only makes sure a subscription exists —
    // re-subscribing on every frame echoed one feed-subscribe (and a cursor write
    // on the peer) per heartbeat.
    entry.ctrlFeed?.ensureSubscribedToPeer(fromNode)
    // …and the reverse direction: ensure this peer subscribes to OUR ctrl feed so
    // our wakes reach it even if its one-shot subscribe was lost in transit. Any
    // inbound frame (a heartbeat suffices) heals it — the always-on primary self-heal.
    entry.ctrlFeed?.ensurePeerSubscribed(fromNode)

    // The host link's inbound entrypoint forwards to the coordinator's handler.
    ;(entry.federation.link as LanMeshLink).deliver(fromNode, frame)
  }

  /**
   * A join-request reaching a hosted office over either path (LAN session or
   * relay). The coordinator decides; the ctrl feed follows its decision.
   */
  function handleJoinOnHost(officeId: string, entry: HostedOffice, node: NodeId, frame: JoinRequest): void {
    // A (re)join restarts the peer's ctrl stream from our cursor, both ways. Not
    // for a join on another protocol version: it will be refused.
    if (isSameProtocol(frame.pv)) {
      entry.ctrlFeed?.subscribePeer(node)
      entry.ctrlFeed?.ensurePeerSubscribed(node)
    }
    ;(entry.federation.link as LanMeshLink).deliver(node, frame)
    if (entry.federation.coordinator.isAdmissionRefused(node)) {
      // Not in the office: nothing more goes to it, including subscriptions an
      // earlier frame of its (sent before the join was decided) had set up. A
      // relay has dropped it already, so each would come back "unreachable".
      entry.ctrlFeed?.forgetPeer(node)
      return
    }
    // The node may come from a tenure elected while this node was away, or
    // still follow one: check its log, and tell it who holds the office.
    entry.authority?.ownerTenure?.verifyNode(node)
    announceFeedsAfterJoin(officeId, entry.sessionFeed, node)
    if (frame.pv === FEDERATION_PROTOCOL_VERSION) retryJoinsRefusedBy(node, `admitted to office=${officeId}`)
  }

  /**
   * An admitted (re)join gets the full feed digest. A node that restarted before
   * it was ever marked offline comes back knowing no feeds, and deltas alone
   * would leave it unable to open a quiet session until the slow full resend.
   */
  function announceFeedsAfterJoin(officeId: string, sessionFeed: SessionFeed | undefined, node: NodeId): void {
    if (!sessionFeed || deps.federationStore.getNode(officeId, node)?.status !== 'online') return
    sessionFeed.advertiseAllTo(node)
  }

  /**
   * Inbound frames relayed by the gateway for a hosted office. The gateway has
   * already bound the sending session to a proven identity and asserted each
   * frame's fromNode against it, so the LAN edge's spoof assertion is not
   * repeated here. Learning fromNode into nodeToGateway (and out of
   * nodeToClient) keeps the node's return path pointed at the relay.
   */
  function handleGatewayInbound(officeId: string, frame: FederationMessage, from?: string): void {
    const entry = hosted.get(officeId)
    if (!entry) return
    if ((frame as { officeId?: unknown }).officeId !== officeId) {
      console.warn(`${LOG_TAG} gateway inbound officeId mismatch office=${officeId}; dropping ${frame.kind}`)
      return
    }
    // Origin resolution order: the payload's own fromNode when the kind carries
    // one, else the gateway-stamped envelope `from` (already proven, §9.2). This
    // keeps presence-update/stream-frames/turn-complete — which carry no payload
    // fromNode — correctly attributed across the relay instead of being dropped.
    if ((frame.kind === 'task-end-request' || frame.kind === 'task-end-check' || frame.kind === 'model-check' || frame.kind === 'model-result') && (!from || from !== frame.fromNode)) {
      console.warn(`${LOG_TAG} ${frame.kind} refused office=${officeId} reason=unverified-relay-sender`)
      return
    }
    const fromNode = resolveFromNode(frame) ?? from ?? null
    if (!fromNode) {
      // An OLDER gateway that does not stamp `from` leaves turn-complete without a
      // source; the coordinator routes it by correlation id, so it is delivered
      // under a synthetic label. A live batch without a proven sender cannot pass
      // the origin rule and is dropped.
      if (frame.kind === 'turn-complete') {
        ;(entry.federation.link as LanMeshLink).deliver('gateway', frame)
        return
      }
      console.warn(`${LOG_TAG} gateway inbound frame without source node office=${officeId}; dropping ${frame.kind}`)
      return
    }
    // A refused node is not in the office until a join of its is admitted, as on
    // a LAN session (handleHostInbound).
    if (frame.kind !== 'join-request' && entry.federation.coordinator.isAdmissionRefused(fromNode)) {
      entry.refusedDropped += 1
      return
    }
    entry.nodeToGateway.add(fromNode)
    entry.nodeToClient.delete(fromNode)
    if (frame.kind === 'join-request') {
      handleJoinOnHost(officeId, entry, fromNode, frame)
      return
    }
    // Relayed peers get the same feed wiring as direct LAN clients: subscribe to
    // the sender's ctrl feed so its wakes/turn-completes are consumed reliably.
    // Without this, a gateway member's outbox is never served — its replies sit
    // undelivered forever while everything else looks connected.
    entry.ctrlFeed?.ensureSubscribedToPeer(fromNode)
    // Reverse direction: ensure this relayed peer subscribes to OUR ctrl feed so our
    // wakes reach it even if its subscribe was lost — heartbeat-driven primary heal.
    entry.ctrlFeed?.ensurePeerSubscribed(fromNode)
    if (frame.kind === 'stream-frames') {
      acceptServedStream(officeId, entry.federation.link as LanMeshLink, fromNode, frame, (node) => {
        entry.streamOriginNode = node
      })
      return
    }
    ;(entry.federation.link as LanMeshLink).deliver(fromNode, frame)
  }

  /**
   * Inbound frames for a JOINED office arriving on this node's WS server (a
   * peer dialed us — election / re-form traffic after a host loss). Applies the
   * same officeId + proven-identity origin assertions as the hosted path, then
   * delivers into the joined office's coordinator.
   */
  function handleJoinedInbound(
    entry: JoinedOffice,
    ctx: { clientId: string; officeId: string; frame: unknown }
  ): void {
    const frame = ctx.frame as FederationMessage
    if ((frame as { officeId?: unknown }).officeId !== ctx.officeId) {
      console.warn(`${LOG_TAG} joined inbound officeId mismatch office=${ctx.officeId}; dropping ${frame.kind}`)
      return
    }
    const sessionIdentity = deps.getSessionIdentity?.(ctx.clientId) ?? null
    const fromNode = resolveFromNode(frame)
    if (sessionIdentity !== null && !matchesTransportSource(ctx.officeId, sessionIdentity, frame)) {
      console.warn(
        `${LOG_TAG} joined inbound fromNode spoof office=${ctx.officeId} claimed=${fromNode} session=${sessionIdentity}; dropping`
      )
      return
    }
    // Learn the peer's return path: its own inbound session supersedes any
    // election dial leg to it (one route per peer — no routing ambiguity), and
    // is how an elected survivor answers the star that re-forms around it.
    const peer = sessionIdentity ?? fromNode
    if (peer && peer !== deps.getLocalNodeId()) {
      entry.peerClients.set(peer, ctx.clientId)
      const leg = entry.electionLegs.get(peer)
      if (leg) {
        leg.dispose?.()
        entry.electionLegs.delete(peer)
      }
      // Reliable ctrl-plane from this peer (mirrors the hosted inbound path).
      if (frame.kind === 'join-request') entry.ctrlFeed?.subscribePeer(peer)
      else entry.ctrlFeed?.ensureSubscribedToPeer(peer)
      // Reverse direction: ensure this peer subscribes to OUR ctrl feed too, so a
      // wake we author (as elected authority) reaches it even if its subscribe was
      // lost — mirrors the hosted/gateway inbound heal.
      entry.ctrlFeed?.ensurePeerSubscribed(peer)
    }
    if (frame.kind === 'stream-frames' && entry.authority?.isAuthoritySelf()) {
      acceptServedStream(ctx.officeId, entry.federation.link as LanMeshLink, peer ?? null, frame, (node) => {
        entry.streamOriginNode = node
      })
      return
    }
    // Frames without a payload source (feed-sync et al) are attributed to the
    // proven session identity, so feed cursors key on the real peer node.
    ;(entry.federation.link as LanMeshLink).deliver(peer ?? deps.getLocalNodeId(), frame)
    if (frame.kind === 'join-request' && peer) announceFeedsAfterJoin(ctx.officeId, entry.sessionFeed, peer)
  }

  /**
   * True when `nodeId` owns the member addressed by a stream batch's session
   * key: the key must parse, belong to this office, and its member's persisted
   * owner_node_id must equal the proven session identity. Host-owned members are
   * stored SELF-relative and therefore never match a remote session — a joiner
   * cannot stream as the host's members.
   */
  function ownsStreamSession(officeId: string, nodeId: NodeId, sessionKey: string): boolean {
    const parsed = parseTeamSessionKey(sessionKey)
    if (!parsed || parsed.teamId !== officeId) return false
    const owner = deps.teamStore
      .listMembersByTeam(officeId)
      .find((m) => m.appId === parsed.appId)?.ownerNodeId
    return owner === nodeId
  }

  /**
   * Send a wake to a member's owner. Reliable redelivery is owned by the ctrl-feed
   * outbox (durable, retransmits until acked), so this just publishes once via the
   * link's ctrl shim: `attemptWakeSend` returns true when the wake was reachable +
   * published (or false when the owner is unreachable, which surfaces as the
   * three-state "not delivered" upstream). No separate wake-retransmit loop — that
   * would re-publish duplicate feed entries; the feed handles resend correctly.
   */
  function sendWakeToMember(params: {
    officeId: string
    ownerNodeId: NodeId
    request: SerializedWakeRequest
    correlationId: string
  }): boolean {
    return attemptWakeSend(params)
  }

  function attemptWakeSend(params: {
    officeId: string
    ownerNodeId: NodeId
    request: SerializedWakeRequest
    correlationId: string
  }): boolean {
    const selfNode = deps.getLocalNodeId()
    const expectReceipt = (peerId: NodeId): void => {
      receipts.bind(params.correlationId, { officeId: params.officeId, peerId, ownerId: params.ownerNodeId,
        appId: params.request.appId, epochId: params.request.teamContext?.epochId })
    }
    // HOST role: the office is hosted here and the owner is a joiner → resolve its
    // per-node client and send down the host link (host → owner wake).
    const host = hosted.get(params.officeId)
    if (host) {
      // Reachability gates apply ONLY on the raw-transport fallback (no feed
      // store): there a wake to an unreachable owner is silently dropped, so the
      // honest move is to refuse the send up front. WITH the durable ctrl outbox
      // the wake is published regardless — the entry is held and delivered when
      // the owner returns (a WAN tunnel flap must not fail a message the outbox
      // will deliver), and the give-up backstop bounds the wait honestly if the
      // owner never comes back.
      if (!host.ctrlFeed) {
        const directPath = host.nodeToClient.has(params.ownerNodeId)
        const gatewayPath = (host.gateway?.isAttached() ?? false) && host.nodeToGateway.has(params.ownerNodeId)
        if (
          (!directPath && !gatewayPath) ||
          deps.federationStore.getNode(params.officeId, params.ownerNodeId)?.status === 'offline'
        ) {
          console.warn(`${LOG_TAG} sendWake: owner unreachable node=${params.ownerNodeId} office=${params.officeId}`)
          return false
        }
      }
      expectReceipt(params.ownerNodeId)
      host.federation.link.send(params.ownerNodeId, {
        kind: 'wake',
        officeId: params.officeId,
        correlationId: params.correlationId,
        request: params.request,
        fromNode: selfNode,
      })
      // The member now runs on its owner: overlay 'working' into the roster
      // projection so every viewer animates it, not just host-owned members.
      // The owner node id is also the ONLY session allowed to complete this
      // correlation (asserted on the inbound turn-complete).
      remoteBusy.mark(params.correlationId, params.officeId, params.request.appId, params.ownerNodeId)
      return true
    }
    // JOINER role: the office is joined here. In the star topology a joiner's
    // wake always travels via the office authority — the host runs a host-owned
    // target locally, or relays the wake one hop to the true owning joiner
    // (runOrForwardWakeOnHost) and refluxes the completion. The wake is therefore
    // addressed to the AUTHORITY, not the final owner: the ctrl feed applies
    // entries by target label, and the authority is the only peer consuming this
    // node's ctrl feed — an owner-labeled entry for another joiner would be
    // consumed-but-ignored there and never reach the owner (a silently lost
    // joiner→joiner message).
    const join = joined.get(params.officeId)
    if (join) {
      const believedAuthority = believedAuthorityNode(params.officeId)
      if (believedAuthority === selfNode) {
        // ELECTED-AUTHORITY role on a joined office: this node IS the star
        // center now, so a wake goes straight to the member's owner over the
        // router (peer session / dial leg) — addressing it to "the authority"
        // would loop it back to ourselves. Mirrors the hosted branch, including
        // the remote-busy overlay + the turn-complete origin assertion it feeds.
        expectReceipt(params.ownerNodeId)
        join.federation.link.send(params.ownerNodeId, {
          kind: 'wake',
          officeId: params.officeId,
          correlationId: params.correlationId,
          request: params.request,
          fromNode: selfNode,
        })
        remoteBusy.mark(params.correlationId, params.officeId, params.request.appId, params.ownerNodeId)
        return true
      }
      const relayNode = believedAuthority ?? params.ownerNodeId
      // Symmetric with the host branch: the offline gate applies only on the
      // raw-transport fallback; with the outbox the wake is held + delivered on
      // recovery, bounded by the give-up backstop.
      if (!join.ctrlFeed && deps.federationStore.getNode(params.officeId, relayNode)?.status === 'offline') {
        console.warn(`${LOG_TAG} sendWake: authority unreachable node=${relayNode} office=${params.officeId}`)
        return false
      }
      expectReceipt(relayNode)
      join.federation.link.send(relayNode, {
        kind: 'wake',
        officeId: params.officeId,
        correlationId: params.correlationId,
        request: params.request,
        fromNode: selfNode,
      })
      return true
    }
    console.warn(`${LOG_TAG} sendWake: office not hosted or joined office=${params.officeId}`)
    return false
  }

  /**
   * Host role: a joiner asked to leave. Drop ONLY the members it actually owns
   * (re-checked against the roster so a joiner cannot remove peers) and let
   * bootstrap run the same removal path as a kick (member-removed projection +
   * roster re-broadcast + lead reassignment).
   */
  function handleMemberLeaveOnHost(officeId: string, from: NodeId, appIds: string[]): void {
    const self = deps.getLocalNodeId()
    const members = deps.teamStore
      .listMembersByTeam(officeId)
      .map((m) => (m.ownerNodeId === SELF_NODE_ID ? { ...m, ownerNodeId: self } : m))
    const owned = appIds.filter((id) => members.find((m) => m.appId === id)?.ownerNodeId === from)
    if (owned.length === 0) {
      console.warn(`${LOG_TAG} member-leave from=${from} office=${officeId}: no owned members to remove`)
      return
    }
    console.log(`${LOG_TAG} member-leave from=${from} office=${officeId} apps=${owned.length}`)
    deps.onMemberLeft?.(officeId, owned)
    // Committed roster: a node that took ALL its members out has left the
    // office — replicate the departure and drop its ledger row, so the quorum
    // denominator stops counting it (a stale row would inflate the majority a
    // future election needs and could wedge an otherwise-healthy office).
    const ownedTotal = members.filter((m) => m.ownerNodeId === from)
    if (ownedTotal.every((m) => owned.includes(m.appId))) {
      getOfficeAuthority(officeId)?.replicateNodeLeft(from)
      deps.federationStore.removeNode(officeId, from)
      // Relay cleanup: the departed node's gateway session serves nothing now.
      // One that keeps members keeps its session (it carries their traffic).
      const host = hosted.get(officeId)
      if (host?.nodeToGateway.delete(from)) host.gateway?.evict(from)
    }
  }

  /** Members the office's roster has as this node's, as materialized here. */
  function ownMemberIds(officeId: string): string[] {
    return deps.teamStore
      .listMembersByTeam(officeId)
      .filter((m) => m.ownerNodeId === SELF_NODE_ID)
      .map((m) => m.appId)
  }

  /**
   * Joiner role: announce departure to the host before tearing down locally, so
   * the host removes the members this node brought and the roster converges on
   * both sides. Broadcasts over the joined link (its single peer is the host).
   * Also names every member the roster has as ours: the re-join record can lack
   * one (an older record kept only the latest join's members), and the person
   * leaving was shown the roster's.
   */
  function signalLeave(officeId: string): void {
    const join = joined.get(officeId)
    if (!join) return
    const conn = deps.federationStore.listJoinedOfficeConnections().find((c) => c.officeId === officeId)
    const appIds = [...new Set([...(conn?.bringAppIds ?? []), ...ownMemberIds(officeId)])]
    if (appIds.length === 0) return
    console.log(`${LOG_TAG} signalLeave office=${officeId} apps=${appIds.length}`)
    // Serving the office, this node is the one that applies a member-leave.
    if (servedFederation(officeId)) {
      handleMemberLeaveOnHost(officeId, deps.getLocalNodeId(), appIds)
      return
    }
    join.federation.link.broadcast({
      kind: 'member-leave',
      officeId,
      fromNode: deps.getLocalNodeId(),
      appIds,
    })
  }

  /**
   * Joiner role: some members leave, this node stays. The same `member-leave`
   * every build already handles: the authority removes only the members named
   * and keeps a node that still has others. The local rows go when its roster
   * says so, so a removal that never arrives leaves the member visibly in the
   * team rather than gone here and back with the next roster.
   *
   * What stays is counted without the members already on their way out, whose
   * rows the roster may still show: taking out the rest of them is leaving.
   */
  function withdrawMembers(officeId: string, appIds: string[]): WithdrawOutcome {
    const join = joined.get(officeId)
    if (!join) {
      console.warn(`${LOG_TAG} withdraw refused office=${officeId} apps=${appIds.length} reason=not-joined`)
      return 'not-joined'
    }
    const conn = deps.federationStore.listJoinedOfficeConnections().find((c) => c.officeId === officeId)
    const kept = [...new Set([...(conn?.bringAppIds ?? []), ...ownMemberIds(officeId)])]
      .filter((id) => !join.departed.has(id) && !appIds.includes(id))
    if (kept.length === 0) return 'last-members'
    const authority = believedAuthorityNode(officeId)
    const servedHere = !!servedFederation(officeId)
    const refused: WithdrawOutcome | null = join.refusal
      ? 'refused'
      : servedHere
        ? null
        : !authority
          ? 'not-joined'
          : deps.federationStore.getNode(officeId, authority)?.status === 'offline'
            ? 'authority-offline'
            : null
    if (refused) {
      console.warn(`${LOG_TAG} withdraw refused office=${officeId} apps=${appIds.length} reason=${refused}`)
      return refused
    }
    if (conn) deps.federationStore.upsertJoinedOfficeConnection({ ...conn, bringAppIds: kept, updatedAt: Date.now() })
    forgetInJoinRequest(officeId, appIds)
    console.log(`${LOG_TAG} withdraw office=${officeId} apps=${appIds.length} kept=${kept.length} authority=${authority}`)
    if (servedHere) {
      handleMemberLeaveOnHost(officeId, deps.getLocalNodeId(), appIds)
      return 'sent'
    }
    join.federation.link.broadcast({
      kind: 'member-leave',
      officeId,
      fromNode: deps.getLocalNodeId(),
      appIds,
    })
    return 'sent'
  }

  /**
   * Host's owner-role wake handler. A joiner woke a member over this host. The
   * star topology routes every joiner's frames through the host, so the target
   * may be owned by THIS host OR by a DIFFERENT joiner:
   *   - host-owned   → run the turn locally (the original assumption).
   *   - joiner-owned → forward the wake to the real owner and await its
   *                    completion, so handleWake can reflux the reply to the
   *                    sender. Without this, the host ran every woken member
   *                    locally, so a joiner→joiner dispatch produced an empty
   *                    reply and the real owner never executed.
   */
  function runOrForwardWakeOnHost(officeId: string, request: SerializedWakeRequest, sink: WakeReceiptSink, from: NodeId) {
    const self = deps.getLocalNodeId()
    const member = deps.teamStore.getMember(officeId, request.appId)
    if (!member) {
      console.warn(`${LOG_TAG} relay wake refused office=${officeId} app=${request.appId} reason=recipient-not-member`)
      sink.complete({ kind: 'undelivered', reason: 'recipient-not-member' })
      return
    }
    const humanInput = request.teamContext.kind === 'human_message' && request.teamContext.fromAppId === null
    // Only the authenticated authority can attest which node a relayed input came from.
    const relayedFrom = request.relayedInputAuthorNodeId
    const authorNode = humanInput && from === believedAuthorityNode(officeId) && typeof relayedFrom === 'string'
      ? relayedFrom : from
    const owner = member.ownerNodeId
    if (!owner || owner === SELF_NODE_ID || owner === self) {
      const displayName = humanInput ? deps.federationStore.getNode(officeId, authorNode)?.displayName?.trim()
        || deps.teamStore.listMembersByTeam(officeId).find(m => m.ownerNodeId === authorNode)?.ownerDisplayName?.trim() : undefined
      return displayName ? deps.runLocalTurn!(request, { nodeId: authorNode, displayName }) : deps.runLocalTurn!(request)
    }

    const correlationId = randomUUID()
    const forwardedRequest = {
      ...request,
      relayedInputAuthorNodeId: humanInput ? authorNode : undefined,
      teamContext: { ...request.teamContext, correlationId },
    }
    console.log(`${LOG_TAG} relay wake app=${request.appId} → owner=${owner} office=${officeId} corr=${correlationId}`)
    const subscription = receipts.register(correlationId, outcome => {
      clearTimeout(timer)
      if (outcome.kind === 'undelivered' && outcome.reason === REMOTE_WAIT_ABANDONED_REASON) sink.discard()
      else sink.complete(outcome)
    })
    const timer = setTimeout(() => {
      subscription.detach(sink.complete, sink.discard)
      console.warn(`${LOG_TAG} Relay still awaiting owner office=${officeId} corr=${correlationId} waitMs=${RELAY_WAKE_TIMEOUT_MS}`)
      sink.waiting(RELAY_WAKE_TIMEOUT_MS)
    }, RELAY_WAKE_TIMEOUT_MS)
    timer.unref?.()
    try {
      if (sendWakeToMember({ officeId, ownerNodeId: owner, request: forwardedRequest, correlationId })) return
    } catch (error) {
      console.error(`${LOG_TAG} Relay send failed office=${officeId} corr=${correlationId}`, error)
      receipts.complete(correlationId, { kind: 'error', message: 'The office could not forward this request.' })
      return
    }
    receipts.complete(correlationId, { kind: 'undelivered', reason: 'owner-unreachable' })
  }

  /**
   * Joiner-side M2 dispatch: governance egress frames (member-removed /
   * office-dissolved) are consumed HERE (UI signal + local teardown) since they
   * are membership/lifecycle, not authority-tenure logic; every other M2 frame is
   * delegated to the office's authority module (election/replication/artifact/
   * history). An office with M2 off (no authority) ignores the rest.
   */
  function handleJoinerM2Frame(
    officeId: string,
    authority: OfficeAuthority | undefined,
    from: NodeId,
    frame: M2Frame
  ): void {
    if (frame.kind === 'member-removed' || frame.kind === 'office-dissolved') {
      // A newer authority's frame may be the first this node hears of it (the
      // announcement is best effort): observe it as an announcement would be.
      if (authority && from !== believedAuthorityNode(officeId) && frame.term > authority.getTerm()) {
        authority.handle(from, { kind: 'authority-announce', officeId, fromNode: from, term: frame.term, fid: frame.fid })
      }
      // Before the first roster (or with M2 off) no authority is known yet: the
      // frame can only have come from the host this node joined.
      const believed = believedAuthorityNode(officeId)
      if (believed && from !== believed) {
        console.warn(`${LOG_TAG} ${frame.kind} refused office=${officeId} peer=${from} term=${frame.term} reason=authority-mismatch`)
        return
      }
    }
    if (frame.kind === 'member-removed') {
      // If the host removed the last app this node brought to the office, this
      // node is no longer a member here → forget the re-join record so the next
      // start does not auto-rejoin an office that kicked it. Evaluated against the
      // persisted bring set (the local roster materializes asynchronously, so it
      // is not a reliable signal at frame time). Runs before the UI callback so
      // the callback learns whether the kick hit one of this node's own members.
      const ownMember = dropBroughtApp(officeId, frame.appId)
      deps.onMemberRemovedRemote?.(officeId, frame.appId, ownMember)
      return
    }
    if (frame.kind === 'office-dissolved') {
      deps.onOfficeDissolvedRemote?.(officeId)
      leaveOffice(officeId)
      return
    }
    authority?.handle(from, frame)
  }

  async function joinOffice(params: JoinOfficeParams): Promise<{ ok: boolean; reason?: string; detail?: TeamVersionMismatch }> {
    const { officeId, serverUrl, credentialToken, selfContext, bringMembers } = params

    // A re-join replaces any prior client/coordinator for the same office. This
    // is NOT an exit — keep the persisted re-join record (it is rewritten on the
    // new grant), so use teardown rather than leaveOffice.
    teardownOffice(officeId)

    return await new Promise<{ ok: boolean; reason?: string; detail?: TeamVersionMismatch }>((resolve) => {
      let settled = false
      let authedOnce = false
      // One access-lost notice per loss: re-armed by a later grant, so a flap
      // that recovers stays quiet while a real loss is never silent.
      let accessLostNotified = false
      const finish = (result: { ok: boolean; reason?: string; detail?: TeamVersionMismatch }) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(result)
      }

      const timer = setTimeout(() => {
        console.warn(`${LOG_TAG} join timed out office=${officeId} url=${serverUrl}`)
        finish({ ok: false, reason: 'TIMEOUT' })
      }, JOIN_TIMEOUT_MS)
      if (typeof timer.unref === 'function') timer.unref()

      // A refused join opens a period that lasts until a grant (JoinedOffice.refusal).
      // Within it each refused session counts once and doubles the wait, the log
      // says it once, and the user hears it once: here only when the join had
      // settled, since a pending join's caller reports its own refusal.
      const noteRefusal = (
        reason: JoinReject['reason'],
        peerPv: number | undefined,
        detail: TeamVersionMismatch | undefined
      ): void => {
        const live = joined.get(officeId)
        if (!live || client.isRefused) return
        const now = Date.now()
        const ongoing = live.refusal?.reason === reason ? live.refusal : undefined
        const refusal = ongoing ?? { reason, since: now, refusals: 0, lastTriedAt: now, refusedBy: null }
        refusal.refusals += 1
        refusal.lastTriedAt = now
        refusal.refusedBy = believedAuthorityNode(officeId) ?? refusal.refusedBy
        live.refusal = refusal
        const base = reason === 'VERSION_INCOMPATIBLE' ? refusedJoinRetry.version : refusedJoinRetry.other
        const retryAfterMs = Math.min(base * 2 ** (refusal.refusals - 1), refusedJoinRetry.max)
        // A refusal over a dialed leg came through another client; the join
        // client is only held while it is the office's way in.
        if (!dialedPeers.has(officeId)) client.markRefused(retryAfterMs)
        if (ongoing) return
        const versions = reason === 'VERSION_INCOMPATIBLE'
          ? ` behind=${detail?.direction ?? 'unknown'} peerPv=${peerPv ?? 'unreported'} selfPv=${FEDERATION_PROTOCOL_VERSION}`
          : ''
        console.warn(
          `${LOG_TAG} join refused office=${officeId} reason=${reason}${versions}; not in the office until a grant, ` +
            `a session the office ends is retried after ${retryAfterMs}ms, doubling to ${refusedJoinRetry.max}ms`
        )
        if (!settled) return
        if (reason === 'VERSION_INCOMPATIBLE') {
          deps.onOfficeAccessLost?.(officeId, reason, detail)
        } else if (!accessLostNotified) {
          accessLostNotified = true
          deps.onOfficeAccessLost?.(officeId, reason)
        }
      }

      // Set after createFederation; referenced by the link's ctrl shim + onFeedFrame.
      let ctrlFeed: CtrlFeed | undefined
      let sessionFeed: SessionFeed | undefined
      let upstreamNodeId: NodeId | null = null
      let unboundFrameLogged = false
      // Per-peer return paths (see the JoinedOffice fields for semantics). Bound
      // into the router closure below, then stored on the office entry.
      const peerClients = new Map<NodeId, string>()
      const electionLegs = new Map<NodeId, DialedPeer>()
      // The upstream leg starts at the join client; repointLink replaces it in
      // place after an authority change (the router keeps working unchanged).
      // The target rides the envelope so a HOSTLESS gateway room can deliver
      // addressed election frames to exactly one member (LAN hosts ignore it).
      const upstreamRef: { send: WsSender } = { send: (to, frame) => client.send(frame, to) }
      /**
       * Directed-send path resolution, best first:
       *   1. a live inbound session FROM that peer (peerClients — the re-formed
       *      star when this node is the authority, or a dialing candidate);
       *   2. an election-window dial leg to it;
       *   3. the upstream leg (steady-state star: everything rides the authority).
       * A dead inbound session falls through (and is forgotten) instead of
       * black-holing the frame.
       */
      const sendDirected = (to: NodeId, frame: FederationMessage): void => {
        const clientId = peerClients.get(to)
        if (clientId !== undefined) {
          if (deps.hostSend(clientId, frame)) return
          peerClients.delete(to)
        }
        const leg = electionLegs.get(to)
        if (leg) {
          leg.sender(to, frame)
          return
        }
        // Relay office, elected here: members reach us through the claimed
        // room, so addressed replies ride the same relay back.
        const roomClaim = joined.get(officeId)?.gateway
        if (roomClaim?.isAttached()) {
          roomClaim.send(to, frame)
          return
        }
        upstreamRef.send(to, frame)
      }
      const link: LanMeshLink = new LanMeshLink((to, frame) => {
        // Reliable ctrl-plane: a directed wake / turn-complete rides the feed outbox
        // (durable, effectively-once); feed-sync frames go raw over the router.
        if (ctrlShimSend(ctrlFeed, to, frame)) return
        if (to !== null) {
          sendDirected(to, frame)
          return
        }
        // Elected authority: live batches go out by the same rule as the first host's.
        const live = joined.get(officeId)
        if (frame.kind === 'stream-frames' && live?.authority?.isAuthoritySelf()) {
          fanOutStream(frame, live.streamRecipients, joinedStreamRoute(officeId, live))
          return
        }
        // Broadcast: upstream + every direct peer path, one copy per node
        // (an inbound session wins over a dial leg to the same peer). In the
        // steady state both maps are empty and this is exactly the old
        // single-upstream behaviour.
        const sent = new Set<NodeId>()
        for (const [node, clientId] of peerClients) {
          if (deps.hostSend(clientId, frame)) sent.add(node)
          else peerClients.delete(node)
        }
        for (const [node, leg] of electionLegs) {
          if (sent.has(node)) continue
          leg.sender(node, frame)
          sent.add(node)
        }
        const roomClaim = joined.get(officeId)?.gateway
        if (roomClaim?.isAttached()) {
          // The gateway fans out to every admitted room member. The upstream
          // member session is skipped: as the room's host, a frame sent over
          // it would be routed straight back to this node (a self-loop).
          roomClaim.send(null, frame)
          return
        }
        // After a re-form the upstream points at the authority; one that already
        // got the frame over a direct path must not get it a second time.
        const authorityNode = believedAuthorityNode(officeId)
        if (authorityNode && sent.has(authorityNode)) return
        upstreamRef.send(null, frame)
      })
      // M2 authority module for this JOINED office: as a hot-standby it applies
      // replicated entries + acks, and tracks the host's presence so it can stand
      // for election if elected (undefined when M2 is off).
      const authority = buildAuthority(officeId, link)
      const client = new WsFederationClient({
        serverUrl,
        credentialToken,
        // Required by gateway sessions (the token is opaque there) and enables
        // roster re-entry on peers; a LAN host resolves it from the credential.
        officeId,
        // Node-identity handshake: answer the host's auth challenge with a
        // device-key signature so the session binds this node's portable id.
        makeAuthProof: deps.makeAuthProof,
        onFrame: (frame, stampedFrom) => {
          if (frame.officeId !== officeId) {
            console.warn(`${LOG_TAG} upstream frame refused office=${officeId} reason=office-mismatch`)
            return
          }
          // A LAN socket stays bound to its original host after an election.
          if (!upstreamNodeId && frame.kind === 'roster') upstreamNodeId = stampedFrom ?? frame.snapshot.team.hostNodeId
          // A relay that predates host-origin stamping keeps this socket across a
          // host change but names no sender, so the first host's id would refuse
          // every successor frame. Read it as the shipped client does instead.
          const unstampedRelay = stampedFrom === undefined && client.isGatewaySession
          if (unstampedRelay && (frame.kind === 'model-check' || frame.kind === 'model-result' || frame.kind === 'task-end-response')) {
            console.warn(`${LOG_TAG} ${frame.kind} refused office=${officeId} reason=unverified-relay-sender`)
            return
          }
          const from = stampedFrom ?? (unstampedRelay ? unstampedRelayOrigin(officeId, frame) ?? upstreamNodeId : upstreamNodeId)
          if (!from && (frame.kind === 'wake' || frame.kind === 'turn-complete' || frame.kind === 'turn-wait' || isFeedSyncFrame(frame))) {
            if (!unboundFrameLogged) {
              unboundFrameLogged = true
              console.warn(`${LOG_TAG} upstream identity pending office=${officeId}; control feeds await roster and retransmit`)
            }
            if (frame.kind === 'wake') client.send({ kind: 'turn-complete', officeId, correlationId: frame.correlationId,
              outcome: { kind: 'undelivered', reason: 'upstream-identity-pending' } })
            return
          }
          if (from && !matchesTransportSource(officeId, from, frame)) {
            console.warn(`${LOG_TAG} upstream frame refused office=${officeId} peer=${from} reason=sender-mismatch`)
            return
          }
          link.deliver(from ?? selfContext.selfNodeId, frame)
        },
        onStateChange: (state) => {
          if (state === 'open') authedOnce = true
          // A close before any successful auth means the host rejected the
          // credential (the auth gate closes the socket); fail fast rather than
          // waiting out the join timeout.
          if (state === 'closed' && !authedOnce) {
            finish({ ok: false, reason: 'AUTH_REJECTED' })
          }
        },
        // The relay reported the room's host lost: remember this office rides a
        // gateway, so an election win claims the room (term-locked attach) and
        // an authority change re-enrolls over the relay instead of WAN-dialing.
        onGatewayHostLost: () => {
          const live = joined.get(officeId)
          if (live && !live.gatewayServerUrl) {
            live.gatewayServerUrl = serverUrl
            console.log(`${LOG_TAG} office=${officeId} marked relay-backed url=${serverUrl}`)
          }
        },
        // Reconnect re-auth (never the first auth): the host may have dropped this
        // node from the roster while it was gone, so re-drive the join-request to
        // re-enter + catch up rather than relying on heartbeats the host ignores.
        onReauth: () => {
          const live = joined.get(officeId)
          if (!live) return
          console.log(`${LOG_TAG} re-driving join after reconnect office=${officeId}`)
          live.rosterWiredHost = null
          // The outage silence must not be counted as peer death the moment
          // frames resume: re-baseline presence with a grace window (same
          // mechanism as OS resume) before re-entering the roster.
          live.federation.coordinator.notifyResume()
          live.federation.coordinator.requestJoin(live.joinRequest ?? request)
        },
      })

      const federation = createFederation({
        context: selfContext,
        link,
        federationStore: deps.federationStore,
        teamStore: deps.teamStore,
        verifyCredential: deps.verifyCredential,
        // Suspend-safe silence clock so a host sleep does not mass-confirm peers.
        monotonicNow: () => performance.now(),
        listMembersForNode: (nodeId) => membersForNode(officeId, nodeId),
        // A joiner's only direct transport is its upstream (the believed
        // authority — which MOVES after an election). Persisted PEER rows have
        // no transport here: the FSM must not silence-sweep them, or every
        // peer would be false-confirmed offline ~13s after its row lands.
        //
        // ELECTED-AUTHORITY role: once this node IS the authority it becomes
        // the star center and the office's only presence source — nobody
        // projects presence to it anymore, so it adopts FULL host semantics
        // and silence-tracks every ledger row (peers heartbeat to it over
        // their re-enrolled sessions). A peer that dies a SECOND time is then
        // confirmed offline here, keeping member unblock / reconcile /
        // reachability gates working after a handover. Deliberately NOT keyed
        // on a live return session: a dead peer's session entry is pruned on
        // its first failed send, which would un-track it right before the FSM
        // could confirm it. Followers still track only their upstream.
        isPresenceTracked: (nodeId) => {
          // Refused, this node is outside the office: no silence counts.
          if (joined.get(officeId)?.refusal) return false
          const believedAuthority = believedAuthorityNode(officeId)
          return nodeId === believedAuthority || believedAuthority === deps.getLocalNodeId()
        },
        onMemberConfirmedOffline: deps.onMemberConfirmedOffline,
        onPresenceChange: deps.onPresenceChange
          ? (snap) => deps.onPresenceChange!(officeId, snap)
          : undefined,
        onJoinGrant: (assignedNodeId) => {
          const live = joined.get(officeId)
          const refusal = live?.refusal
          if (live) live.refusal = undefined
          // The join client is held by a refusal only while it is the way in
          // (noteRefusal), so this grant came over it; it must carry the frames
          // sent below, and everything after.
          if (!dialedPeers.has(officeId)) client.markAdmitted()
          console.log(
            `${LOG_TAG} joined office=${officeId}` +
              (refusal
                ? ` after refusal=${refusal.reason}x${refusal.refusals} since=${new Date(refusal.since).toISOString()}`
                : '')
          )
          if (refusal) deps.onOfficeAccessRestored?.(officeId)
          // The authority answered on our protocol version: an office it refused
          // for the version may admit us now too.
          const grantedBy = believedAuthorityNode(officeId)
          if (grantedBy) retryJoinsRefusedBy(grantedBy, `granted office=${officeId}`)
          // Subscriptions are soft state at the authority: every grant (first
          // join, reconnect, a new authority after an election) re-declares them.
          joined.get(officeId)?.streamWatch.resend()
          joined.get(officeId)?.sessionFeed?.resubscribeCopies()
          accessLostNotified = false
          // M2: record self in the node ledger so election views include it.
          if (authority) {
            deps.federationStore.upsertNode({
              nodeId: assignedNodeId,
              officeId,
              identity: selfContext.selfNodeId,
              displayName: null,
              joinedAt: Date.now(),
              lastSeen: Date.now(),
              status: 'online',
              advertisedUrl: deps.getLocalAdvertisedUrl?.() ?? null,
            })
          }
          // Persist the re-join record so a restart reconnects without re-prompting
          // for the invite. Written on grant (membership confirmed); refreshed on a
          // re-grant. Removed only on an explicit exit (leave / dissolved / kicked).
          writeJoinedConnection(officeId, serverUrl, credentialToken, live?.joinRequest?.bringMembers ?? bringMembers)
          // (Ctrl-feed subscribe to the host happens in onRoster, where the host's
          // node id is reliably known — the shadow team is not yet materialized at
          // grant time.)
          finish({ ok: true })
        },
        onJoinReject: (reason, peerPv) => {
          const detail = reason === 'VERSION_INCOMPATIBLE' ? resolveVersionMismatchDetail(deps.teamStore, officeId, peerPv) : undefined
          // A reject after the join settled is a lost membership (the authority
          // no longer recognizes this node) — noteRefusal surfaces it instead of
          // leaving the user with a silently wrong presence view.
          noteRefusal(reason, peerPv, detail)
          finish({ ok: false, reason, detail })
        },
        getWakeAuthority: () => believedAuthorityNode(officeId),
        getRosterAuthority: () => believedAuthorityNode(officeId) ?? upstreamNodeId,
        // Read only when this node projects the roster, after it was elected.
        getCurrentRunEpoch: () => deps.getCurrentRunEpoch?.(officeId)?.epochId ?? null,
        getMemberRuntimeStatus: deps.getMemberRuntimeStatus,
        getObservableOfficeStatus: deps.getObservableOfficeStatus,
        ...(deps.getMemberBusy ? { getMemberBusy: (appId: string) => deps.getMemberBusy!(appId, officeId) } : {}),
        canDispatchWake: (from, request) => canDispatchWake(officeId, from, request),
        onWake: deps.runLocalTurn
          ? (request, sink, from) => runOrForwardWakeOnHost(officeId, request, sink, from)
          : undefined,
        // JOINED office: the joiner woke a HOST-owned member over its upstream link;
        // the host ran it and refluxed turn-complete back here. Dispatch it to the
        // one-shot waiter registered by the joiner's session-deps (the manager-level
        // waiter map is shared across host/joined roles). Without this a joiner →
        // host-member reply would log "turn-complete for non-authority; dropping".
        onReceiptWait: (id, ms, from) => receipts.wait(id, officeId, from, ms),
        onTurnComplete: (correlationId, outcome, from) => dispatchTurnComplete(correlationId, outcome, from, officeId),
        // JOINED office: stream-frames from the host (another node's member,
        // relayed via the host) → replay so this joiner's renderer sees it.
        // As elected authority it also passes a peer's batch on, as the first host did.
        onStreamFrames: (batch) => {
          streamReplay.apply(batch)
          if (joined.get(officeId)?.authority?.isAuthoritySelf()) link.broadcast(batch)
        },
        // JOINED office: materialize the host's roster projection into the local
        // store as a shadow office. This gives the joiner's renderer a full
        // office to show AND lets its RelayCapture recognize its own brought
        // member as owned-by-SELF (so it relays). The host's node id rides in
        // snapshot.team.hostNodeId; owner ids are remapped SELF-relative inside.
        onRoster: (snapshot, version) => {
          const rosterEntry = joined.get(officeId)
          if (rosterEntry) {
            rosterEntry.rosterVersion = version ?? null
            rosterEntry.rosterRequested = false
          }
          const { dutiesRestored } = deps.teamStore.materializeJoinedOffice({
            hostNodeId: snapshot.team.hostNodeId,
            selfNodeId: selfContext.selfNodeId,
            snapshot,
            departed: rosterEntry?.departed,
          })
          if (dutiesRestored.length > 0) {
            console.log(`${LOG_TAG} rejoined members took back their duty office=${officeId} apps=${dutiesRestored.length}`)
            deps.onDutiesRestored?.(officeId, dutiesRestored)
          }
          // Members' owners are known from here on; a shown session skipped before can subscribe now.
          setWatchedSessions(watchedSessions)
          // Reliable ctrl-plane: subscribe to the host's ctrl feed here (not at
          // join-grant) — this is the first point the host's node id is reliably
          // known. Once per authority; a reconnect or re-enroll re-arms it.
          const live = joined.get(officeId)
          if (snapshot.team.hostNodeId && live?.rosterWiredHost !== snapshot.team.hostNodeId) {
            if (live) live.rosterWiredHost = snapshot.team.hostNodeId
            ctrlFeed?.subscribePeer(snapshot.team.hostNodeId)
            // Board: page to the authority's head now rather than waiting for a
            // live write to expose the gap (a quiet office would stay empty).
            if (!authority?.isAuthoritySelf()) authority?.replication.requestCatchupFrom(snapshot.team.hostNodeId)
            // Session plane: announce this node's own transcript feeds so the
            // authority mirrors them (and serves them onward to other joiners).
            sessionFeed?.advertiseAllTo(snapshot.team.hostNodeId)
          }
          // Learn the office's node address book. The fast path stays in memory;
          // the rows are ALSO persisted below so the book survives a restart and
          // the election roster/quorum denominator is complete on every node.
          if (snapshot.nodes) {
            const book = officeAddressBooks.get(officeId) ?? new Map<NodeId, string>()
            for (const n of snapshot.nodes) {
              if (n.advertisedUrl) book.set(n.nodeId, n.advertisedUrl)
            }
            officeAddressBooks.set(officeId, book)
          }
          // M2: persist the FULL node roster from the authority's projection —
          // the authority row plus every PEER card. Peer rows carry the address
          // book + the authoritative joined_at (candidate order) so a survivor
          // can elect and dial after the authority is gone. Peer rows are
          // presence-UNTRACKED on this node (see isPresenceTracked): their
          // status is adopted from presence-update projections, never
          // silence-swept, so a row's existence no longer implies a transport.
          if (authority) {
            const host = snapshot.team.hostNodeId
            const ts = Date.now()
            for (const n of snapshot.nodes ?? []) {
              if (n.nodeId === selfContext.selfNodeId) continue
              const existing = deps.federationStore.getNode(officeId, n.nodeId)
              deps.federationStore.upsertNode({
                nodeId: n.nodeId,
                officeId,
                identity: n.nodeId,
                displayName: n.displayName ?? existing?.displayName ?? null,
                joinedAt: n.joinedAt ?? existing?.joinedAt ?? ts,
                lastSeen: existing?.lastSeen ?? ts,
                // A roster projection proves the node is KNOWN to the live
                // authority, not that it is reachable now — keep the adopted /
                // FSM-owned status on existing rows.
                status: n.nodeId === host ? 'online' : existing?.status ?? 'online',
                advertisedUrl: n.advertisedUrl ?? existing?.advertisedUrl ?? null,
              })
            }
            // Compatibility: an authority that projects no node cards (pre-
            // node-roster wire shape) still yields the authority row the
            // joiner's presence FSM must track.
            if (!snapshot.nodes?.some((n) => n.nodeId === host)) {
              const existing = deps.federationStore.getNode(officeId, host)
              deps.federationStore.upsertNode({
                nodeId: host,
                officeId,
                identity: host,
                displayName: snapshot.members.find((m) => m.ownerNodeId === host)?.ownerDisplayName ?? null,
                joinedAt: existing?.joinedAt ?? 0, // host/creator sorts earliest
                lastSeen: Date.now(),
                status: 'online',
                advertisedUrl: existing?.advertisedUrl ?? null,
              })
            }
            authority.termState.setAuthority(host, authority.termState.getTerm())
          }
          deps.onRosterChanged?.(officeId)
        },
        onMemberStatus: (frame) => applyMemberStatus(officeId, frame),
        onRosterChanged: deps.onRosterChanged
          ? () => deps.onRosterChanged!(officeId)
          : undefined,
        onMembershipChanged: deps.onMembershipChanged,
        // M2: route authority/replication/artifact/history frames + presence +
        // grant extras. Governance egress (member-removed / office-dissolved) is a
        // JOINER-side consumer concern (not authority logic), so intercept those
        // and surface them to bootstrap before delegating the rest.
        onM2Frame: (from, frame) => {
          const live = joined.get(officeId)
          if (frame.kind === 'stream-subscribe' || frame.kind === 'stream-unsubscribe') {
            if (live?.authority?.isAuthoritySelf()) handleStreamSubscription(live.streamRecipients, officeId, from, frame)
            return
          }
          if (frame.kind === 'model-check' || frame.kind === 'model-result') return modelChecks.receive(officeId, from, frame)
          if (frame.kind === 'task-end-response') {
            taskEnds.receive(officeId, from, frame)
            return
          }
          handleJoinerM2Frame(officeId, authority, from, frame)
        },
        // Feed planes: route inbound feed-sync frames to this office's session
        // or ctrl feed.
        onFeedFrame: (from, frame) => routeFeedFrame(officeId, ctrlFeed, sessionFeed, from, frame),
        // Queued wakes for a confirmed-offline node stay PENDING in the outbox
        // (give-up is the sole undeliverable arbiter — see the hosted mirror of
        // this hook); forward the transition for M2 handover.
        // ELECTED-AUTHORITY role: survivors re-enroll with join-requests after
        // a handover; admissions + departures then ride the committed roster
        // the same way they do on a first-generation host.
        onNodeAdmitted: authority ? (node) => authority!.replicateNodeAdmitted(node) : undefined,
        onMemberLeave: (from, appIds) => {
          if (joined.get(officeId)?.authority?.isAuthoritySelf()) {
            handleMemberLeaveOnHost(officeId, from, appIds)
          } else {
            console.warn(`${LOG_TAG} member-leave ignored (not authority) office=${officeId} from=${from}`)
          }
        },
        onNodePresence: (nodeId, status) => {
          if (status === 'offline') {
            sessionFeed?.dropPeer(nodeId)
            joined.get(officeId)?.streamRecipients.dropNode(nodeId)
          }
          if (status === 'online') sessionFeed?.advertiseAllTo(nodeId)
          // Losing the AUTHORITY means losing the office's whole transport
          // (star center). Open direct dial legs to the survivors BEFORE the
          // handover layer reacts, so the election it starts sends its claims
          // and collects its votes over transports that still exist.
          if (status === 'offline' && nodeId === believedAuthorityNode(officeId)) {
            openElectionLegs(officeId)
          }
          authority?.onNodePresence(nodeId, status)
        },
        getJoinGrantExtras: authority ? () => authority!.getJoinGrantExtras() : undefined,
      })

      ctrlFeed = buildCtrlFeed(officeId, link)
      // A joiner replicates for itself; it serves mirrors onward only if it is
      // later elected the office authority (read live via the authority module).
      sessionFeed = buildSessionFeed(officeId, link, () => authority?.isAuthoritySelf() ?? false)
      joined.set(officeId, {
        federation,
        client,
        link,
        upstream: upstreamRef,
        joinUpstream: (to, frame) => client.send(frame, to),
        peerClients,
        electionLegs,
        authority,
        ctrlFeed,
        sessionFeed,
        departed: new Set(),
        rosterVersion: null,
        rosterRequested: false,
        streamRecipients: createStreamRecipients(),
        streamOriginNode: null,
        streamWatch: createStreamWatch({
          officeId,
          selfNodeId: selfContext.selfNodeId,
          send: (frame) => {
            const live = joined.get(officeId)
            const target = believedAuthorityNode(officeId)
            if (!live || !target) return
            live.link.send(target, frame)
          },
        }),
      })
      federation.coordinator.start()

      const request: JoinRequest = {
        kind: 'join-request',
        officeId,
        fromNode: selfContext.selfNodeId,
        identityId: selfContext.selfNodeId,
        displayName: deps.getLocalDisplayName?.() ?? undefined,
        credentialToken,
        bringMembers,
        // One protocol: the authority admits only its own version (and this node
        // refuses a grant from any other).
        pv: FEDERATION_PROTOCOL_VERSION,
        advertisedUrl: deps.getLocalAdvertisedUrl?.() ?? undefined,
      }
      // Keep the request so a redial/reconnect to a newly-elected authority can
      // re-drive it (roster re-entry after a host loss).
      const je = joined.get(officeId)
      if (je) je.joinRequest = request
      federation.coordinator.requestJoin(request)
    })
  }

  // Stop + drop the in-memory office (host or joined) WITHOUT touching the
  // persisted re-join record. Used by the re-join replace and full shutdown,
  // where the node still intends to stay in the office across the restart/replace.
  function teardownOffice(officeId: string): void {
    taskEnds.close(officeId)
    modelChecks.close(officeId)
    receipts.close(officeId, REMOTE_WAIT_ABANDONED_REASON)
    const pendingRefresh = rosterRefreshTimers.get(officeId)
    if (pendingRefresh) {
      clearTimeout(pendingRefresh)
      rosterRefreshTimers.delete(officeId)
    }
    // Drop any dialed peer connection + the learned address book with the office.
    dialedPeers.get(officeId)?.()
    dialedPeers.delete(officeId)
    officeAddressBooks.delete(officeId)
    const host = hosted.get(officeId)
    if (host) {
      host.ctrlFeed?.stop()
      host.sessionFeed?.stop()
      host.authority?.stop()
      host.federation.coordinator.stop()
      host.gateway?.close()
      host.nodeToClient.clear()
      host.nodeToGateway.clear()
      hosted.delete(officeId)
      console.log(`${LOG_TAG} stopped hosting office=${officeId}`)
    }
    const join = joined.get(officeId)
    if (join) {
      join.ctrlFeed?.stop()
      join.sessionFeed?.stop()
      join.streamWatch.stop()
      join.authority?.stop()
      join.federation.coordinator.stop()
      join.client.close()
      join.gateway?.close()
      for (const leg of join.electionLegs.values()) leg.dispose?.()
      join.electionLegs.clear()
      join.peerClients.clear()
      joined.delete(officeId)
      console.log(`${LOG_TAG} left office=${officeId}`)
    }
  }

  // Explicit exit (user leaves): forget the re-join record so the next start does
  // NOT auto-rejoin, then tear the office down.
  function leaveOffice(officeId: string): void {
    deps.federationStore.removeJoinedOfficeConnection(officeId)
    teardownOffice(officeId)
  }

  function getOffice(officeId: string): Federation | null {
    return hosted.get(officeId)?.federation ?? joined.get(officeId)?.federation ?? null
  }

  function getOfficeAuthority(officeId: string): OfficeAuthority | null {
    return hosted.get(officeId)?.authority ?? joined.get(officeId)?.authority ?? null
  }

  function getOfficePresence(officeId: string): OfficePresenceSnapshot | null {
    const hostedOffice = hosted.get(officeId)
    const joinedOffice = joined.get(officeId)
    const office = hostedOffice?.federation ?? joinedOffice?.federation
    if (!office) return null

    const role: 'host' | 'joined' = hostedOffice ? 'host' : 'joined'
    const nodes = office.coordinator.getPresence().nodes

    // Authority view (M2). When M2 is off there is no authority module and no
    // persisted state → null, and `role` alone conveys the M1 fixed-host model.
    // The believed authority node id is read from the persisted state (the SSOT
    // the OfficeAuthority module does not re-expose), the live self/paused flags
    // from the module.
    const authorityModule = hostedOffice?.authority ?? joinedOffice?.authority ?? null
    const state = deps.authorityStore?.getAuthorityState(officeId) ?? null
    const authority = authorityModule || state
      ? {
          authorityNodeId: state?.authorityNodeId ?? null,
          term: state?.term ?? authorityModule?.getTerm() ?? 0,
          isSelf: authorityModule?.isAuthoritySelf() ?? false,
          paused: authorityModule?.isPaused() ?? false,
        }
      : null

    return { officeId, role, nodes, authority }
  }

  function repointLink(officeId: string, newSendTarget: WsSender): boolean {
    // JOINED office: swap only the UPSTREAM leg inside the router, so the ctrl
    // shim and the per-peer return paths keep working across the repoint.
    const join = joined.get(officeId)
    if (join) {
      join.upstream.send = newSendTarget
      console.log(`${LOG_TAG} repointed upstream office=${officeId}`)
      return true
    }
    const link = hosted.get(officeId)?.link
    if (!link) {
      console.warn(`${LOG_TAG} repointLink: office not hosted or joined office=${officeId}`)
      return false
    }
    link.repoint(newSendTarget)
    console.log(`${LOG_TAG} repointed link office=${officeId}`)
    return true
  }

  /**
   * Failure-window transport re-form, leg 1 of "one election, two kinds of
   * legs": when the believed authority is confirmed-offline, dial every known
   * survivor's advertised URL so election claims/votes ride reachable direct
   * transports instead of the dead upstream. Idempotent; peers already
   * reachable (an inbound session, or a live leg) are not re-dialed. The legs
   * are temporary — see closeElectionLegs and the peer-session takeover in
   * handleJoinedInbound.
   */
  function openElectionLegs(officeId: string): void {
    const join = joined.get(officeId)
    if (!join) return
    const self = deps.getLocalNodeId()
    let opened = 0
    for (const node of deps.federationStore.listNodesByOffice(officeId)) {
      if (node.nodeId === self) continue
      if (node.status === 'offline') continue // the dead authority / confirmed peers
      if (join.peerClients.has(node.nodeId) || join.electionLegs.has(node.nodeId)) continue
      // An address already proven unroutable from here is not worth a socket that
      // will only queue and shed; the relay carries this office meanwhile.
      if (directAddressKnownBad(officeId, node.nodeId)) continue
      const dialed = peerDialer(officeId, node.nodeId)
      if (!dialed) continue
      const leg: DialedPeer = typeof dialed === 'function' ? { sender: dialed } : dialed
      join.electionLegs.set(node.nodeId, leg)
      opened++
    }
    if (opened > 0) {
      console.log(`${LOG_TAG} opened ${opened} election leg(s) office=${officeId}`)
    }
  }

  /** Tear down every election-window dial leg for an office (star re-formed). */
  function closeElectionLegs(officeId: string): void {
    const join = joined.get(officeId)
    if (!join || join.electionLegs.size === 0) return
    for (const leg of join.electionLegs.values()) leg.dispose?.()
    join.electionLegs.clear()
    console.log(`${LOG_TAG} closed election legs office=${officeId}`)
  }

  function redialToAuthority(officeId: string, authorityNodeId: NodeId): boolean {
    if (directAddressKnownBad(officeId, authorityNodeId)) {
      console.warn(
        `${LOG_TAG} redial refused: node=${authorityNodeId} already unreachable at its advertised ` +
          `address office=${officeId}; staying on the joined route`
      )
      return false
    }
    const dialed = peerDialer(officeId, authorityNodeId)
    if (!dialed) {
      console.warn(`${LOG_TAG} redial: no route to authority node=${authorityNodeId} office=${officeId}`)
      return false
    }
    const sender = typeof dialed === 'function' ? dialed : dialed.sender
    const dispose = typeof dialed === 'function' ? undefined : dialed.dispose
    if (!repointLink(officeId, sender)) {
      dispose?.()
      return false
    }
    // Dispose the previous dialed connection (if any) AFTER the repoint so the
    // office never sits without an outbound leg; a dial we no longer target must
    // not keep reconnecting in the background.
    dialedPeers.get(officeId)?.()
    if (dispose) dialedPeers.set(officeId, dispose)
    else dialedPeers.delete(officeId)
    console.log(`${LOG_TAG} redialed to authority node=${authorityNodeId} office=${officeId}`)
    // Repointing only moves the outbound leg. The new authority still has NO record
    // of this survivor until it re-drives its join-request — otherwise the survivor
    // just streams heartbeats the new authority ignores: not enrolled, not counted
    // in quorum, its members orphaned. Re-enroll now (first dial); a later reconnect
    // of the dialed leg re-enrolls via the peer dialer's onReauth.
    reenrollWithAuthority(officeId)
    return true
  }

  /**
   * Give up on a direct leg that cannot connect and put the office back on the
   * route it joined over. Idempotent; a no-op once another path has taken over.
   *
   * A direct dial is an optimisation over a working relay, so one that never
   * completes must not become the office's only outbound path. Left in place it
   * queues every frame for that office behind an address that has gone stale (a
   * peer whose machine changed IP) and sheds them on overflow, while the relay
   * sits idle beside it.
   */
  function abandonDirectLeg(officeId: string, nodeId: NodeId, reason: string): boolean {
    const join = joined.get(officeId)
    if (!join) return false
    const upstreamDispose = dialedPeers.get(officeId)
    const electionLeg = join.electionLegs.get(nodeId)
    if (!upstreamDispose && !electionLeg) return false

    console.warn(
      `${LOG_TAG} abandoning direct leg office=${officeId} node=${nodeId} reason=${reason}; ` +
        `routing this office over the leg it joined on`
    )
    // Remember WHICH address failed, so the leg is not immediately re-opened at
    // the same one, and so a peer that later advertises a different address is
    // tried again. Forgetting to record this is not merely wasteful: the sweep
    // that opens election legs re-dials any peer it has no leg for, so dropping
    // the bookkeeping while the socket lives on produces a second client to the
    // same dead address, then a third.
    const address = getNodeAddress(officeId, nodeId)
    if (address) unreachableDirect.set(`${officeId}|${nodeId}`, { address, at: Date.now() })

    if (electionLeg) {
      join.electionLegs.delete(nodeId)
      electionLeg.dispose?.()
    }
    if (upstreamDispose) {
      dialedPeers.delete(officeId)
      // Restore BEFORE disposing: the office must never sit with no outbound leg.
      join.upstream.send = join.joinUpstream
      upstreamDispose()
      // The authority has no record of this node on the restored route until the
      // join-request is re-driven — the same reason redialToAuthority re-enrolls.
      reenrollWithAuthority(officeId)
    }
    return true
  }

  /**
   * Whether `nodeId`'s currently advertised address is one already proven
   * unroutable from here, recently. Two escapes, because a permanent block would
   * be its own outage: a peer that re-advertises a DIFFERENT address is dialed at
   * once, and the memory expires so an address that was merely down comes back.
   */
  function directAddressKnownBad(officeId: string, nodeId: NodeId): boolean {
    const key = `${officeId}|${nodeId}`
    const failed = unreachableDirect.get(key)
    if (!failed) return false
    if (Date.now() - failed.at >= UNREACHABLE_DIRECT_TTL_MS) {
      unreachableDirect.delete(key)
      return false
    }
    return failed.address === getNodeAddress(officeId, nodeId)
  }

  /**
   * Joiner: a run-state change on top of the roster version it names. One that
   * does not line up (a frame lost, a new authority) asks for the full roster
   * once and is not applied.
   */
  function applyMemberStatus(officeId: string, frame: MemberStatusFrame): void {
    const entry = joined.get(officeId)
    if (!entry) return
    if (entry.rosterVersion !== frame.baseVersion) {
      if (entry.rosterRequested) return
      entry.rosterRequested = true
      const authorityNode = believedAuthorityNode(officeId)
      console.warn(
        `${LOG_TAG} member-status does not line up office=${officeId} have=${entry.rosterVersion} base=${frame.baseVersion}; requesting the roster`
      )
      if (authorityNode) entry.link.send(authorityNode, { kind: 'roster-request', officeId, fromNode: deps.getLocalNodeId() })
      return
    }
    if (frame.members.length === 0 && !frame.status) return
    deps.teamStore.applyJoinedMemberStatus(officeId, {
      ...(frame.status ? { status: frame.status } : {}),
      members: frame.members,
    })
    entry.rosterVersion = frame.version
    deps.onRosterChanged?.(officeId)
  }

  /**
   * Whether this node keeps a copy of a session feed: every one while it serves
   * (the authority's copy is the office's), otherwise only the sessions a local
   * viewer shows. Not "sessions that messaged our members": a
   * member's session in a piece of work holds its exchanges with everyone, so
   * copying it on that basis put the office's busiest transcript on every node,
   * while what was said to our member is already in our member's own transcript.
   */
  function wantsReplica(officeId: string, feedKey: string, servesMirror: () => boolean): boolean {
    const entry = joined.get(officeId)
    if (!entry || servesMirror()) return true
    const kind = parseFeedIdKey(officeId, feedKey).kind
    if (!kind.startsWith('session:')) return true
    const sessionKey = kind.slice('session:'.length)
    return watchedSessions.has(sessionKey)
  }

  // Last viewer set, kept so the lazy transcript replication can ask it too.
  let watchedSessions: ReadonlySet<string> = new Set()

  function setWatchedSessions(conversationIds: ReadonlySet<string>): void {
    watchedSessions = conversationIds
    for (const [officeId, entry] of joined) {
      const keys = new Set<string>()
      for (const id of conversationIds) {
        const parsed = parseTeamSessionKey(id)
        if (!parsed || parsed.teamId !== officeId) continue
        const owner = deps.teamStore.listMembersByTeam(officeId).find((m) => m.appId === parsed.appId)?.ownerNodeId
        if (owner && owner !== SELF_NODE_ID) keys.add(id)
      }
      entry.streamWatch.setWatched(keys)
      entry.sessionFeed?.refreshWanted()
    }
  }

  /**
   * Re-drive this joined office's original join-request to the CURRENT authority
   * over the (possibly repointed) link, so a newly-elected authority enrolls this
   * survivor: adds its node row, counts it in quorum, materializes its members.
   * Idempotent (the authority dedups a re-join). No-op for a host office or before
   * the join-request is known.
   */
  function reenrollWithAuthority(officeId: string): boolean {
    const join = joined.get(officeId)
    if (!join?.joinRequest) return false
    console.log(`${LOG_TAG} re-enrolling with authority office=${officeId}`)
    join.rosterWiredHost = null
    join.federation.coordinator.requestJoin(join.joinRequest)
    return true
  }

  /**
   * Ask an office that refused this node again now, rather than when the wait
   * runs out, because something says the answer may have changed. Early tries
   * are spaced `minGapMs` from the latest try, and a try already on its way is
   * left to be answered. Deciding is a few reads; the try itself runs after the
   * caller returns (moving a parked reconnect forward, or re-sending the join on
   * a refused session the office kept open), so a caller on a read path pays
   * nothing for it, and a refusal it meets again emits no event.
   */
  function retryRefusedJoin(officeId: string, trigger: string, minGapMs: number): void {
    const live = joined.get(officeId)
    const refusal = live?.refusal
    if (!live || !refusal) return
    const viaDialedLeg = dialedPeers.has(officeId)
    if (!viaDialedLeg && !live.client.isRefused) return
    const now = Date.now()
    if (now - refusal.lastTriedAt < minGapMs) return
    refusal.lastTriedAt = now
    console.log(`${LOG_TAG} asking again office=${officeId} refused=${refusal.reason}x${refusal.refusals} trigger=${trigger}`)
    setImmediate(() => {
      if (joined.get(officeId) !== live) return
      try {
        if (viaDialedLeg || live.client.retryRefused()) reenrollWithAuthority(officeId)
      } catch (err) {
        console.warn(`${LOG_TAG} asking again failed office=${officeId}: ${err instanceof Error ? err.message : String(err)}`)
      }
    })
  }

  /**
   * `node` just showed it speaks our protocol version (it was admitted here, or
   * granted us elsewhere). An office it refused for the version is asked again
   * at once: a node that updated has restarted, and nothing else tells us.
   */
  function retryJoinsRefusedBy(node: NodeId, evidence: string): void {
    for (const [officeId, entry] of joined) {
      if (entry.refusal?.reason !== 'VERSION_INCOMPATIBLE' || entry.refusal.refusedBy !== node) continue
      retryRefusedJoin(officeId, `node=${node} on our version, ${evidence}`, 0)
    }
  }

  function noteOfficeViewed(officeId: string): void {
    retryRefusedJoin(officeId, 'viewed', refusedJoinRetry.earlyGap)
  }

  /**
   * A peer node's dialable base URL: the joined office's in-memory address book
   * first (host-projected), then the persisted office_nodes row (host side / own
   * ledger). Null when unknown — the peer cannot be dialed.
   */
  function getNodeAddress(officeId: string, nodeId: NodeId): string | null {
    return (
      officeAddressBooks.get(officeId)?.get(nodeId) ??
      deps.federationStore.getNode(officeId, nodeId)?.advertisedUrl ??
      null
    )
  }

  /**
   * Inbound entry for frames arriving over a DIALED peer connection (the
   * production PeerDialer's WsFederationClient). The caller supplies the peer
   * it dialed; a payload cannot replace that transport identity.
   */
  function deliverInbound(officeId: string, frame: FederationMessage, fromNode: NodeId): void {
    const office = hosted.get(officeId) ?? joined.get(officeId)
    if (!office) {
      console.warn(`${LOG_TAG} deliverInbound: office not present office=${officeId}; dropping ${frame.kind}`)
      return
    }
    if (frame.officeId !== officeId || !fromNode || !matchesTransportSource(officeId, fromNode, frame)) {
      console.warn(`${LOG_TAG} dialed frame refused office=${officeId} peer=${fromNode} reason=origin-mismatch`)
      return
    }
    // A leg this node dialed: `fromNode` is the peer it dialed. Serving the office,
    // a batch from it follows the same origin rule as every other source.
    const join = joined.get(officeId)
    if (frame.kind === 'stream-frames' && join?.authority?.isAuthoritySelf()) {
      acceptServedStream(officeId, join.federation.link as LanMeshLink, fromNode ?? null, frame, (node) => {
        join.streamOriginNode = node
      })
      return
    }
    ;(office.federation.link as LanMeshLink).deliver(fromNode, frame)
  }

  /** M2: route to the replication layer (assign seq, append log, fan-out to standbys). */
  function routeAuthorityWrite(record: BlackboardWriteRecord): void {
    if (servedFederation(record.teamId)) getOfficeAuthority(record.teamId)?.captureLocalWrite(record)
    else forwardFromFormerHost(record.teamId, record.op, record.payload, record.taskId)
    // A board write coincides with a member's working/idle churn (assign, work,
    // done); coalesce a roster re-projection so joiners' topology + run banner
    // follow the run live, independent of the blackboard replication plane.
    scheduleRosterRefresh(record.teamId)
  }

  /**
   * Replicate an epoch lifecycle write (open/seal/reopen/rename/outcome) so
   * conversations + run history stay office-shared (P0-1). On the AUTHORITY this
   * captures into the single-writer log and fans out to standbys; on a JOINER it
   * rides the same member→authority `blackboard-write` path as a shadow board
   * write, so the authority applies + re-replicates it to every node. No-op when
   * the office is neither hosted nor joined here (single-machine team).
   */
  function routeEpochWrite(epoch: { id: string; teamId: string }): void {
    routeSharedWrite(epoch.teamId, 'epoch_upsert', epoch as unknown as Record<string, unknown>, epoch.id)
  }

  /**
   * Share an office-shared row that lives in the team layer rather than on the
   * board: a member's owner-authored profile, or a periodic check.
   */
  function routeOfficeStateWrite(
    teamId: string,
    op: OfficeStateOp,
    payload: Record<string, unknown>
  ): void {
    routeSharedWrite(teamId, op, payload)
    if (op === 'member_profile') scheduleRosterRefresh(teamId)
  }

  /**
   * The one rule for every office-shared write: the authority captures it into
   * its single-writer log; a joiner sends it to the host, which applies and
   * re-replicates it to everyone. A team on one machine needs neither.
   */
  function routeSharedWrite(
    teamId: string,
    op: BlackboardWriteRecord['op'],
    payload: Record<string, unknown>,
    epochId = ''
  ): void {
    if (op === 'participant_upsert') {
      console.warn(`${LOG_TAG} shared write refused office=${teamId} reason=private-participant`)
      return
    }
    if (servedFederation(teamId)) {
      getOfficeAuthority(teamId)?.captureLocalWrite({ teamId, epochId, op, payload })
      if (op === 'epoch_upsert') scheduleRosterRefresh(teamId)
      return
    }
    if (forwardFromFormerHost(teamId, op, payload)) return
    const join = joined.get(teamId)
    if (!join) return
    const hostNode = deps.teamStore.getTeamById(teamId)?.hostNodeId
    if (!hostNode) return
    const frame: BlackboardWriteFrame = {
      kind: 'blackboard-write',
      officeId: teamId,
      fromNode: deps.getLocalNodeId(),
      term: join.authority?.getTerm() ?? 0,
      op,
      payload,
      fid: randomUUID(),
    }
    join.federation.link.send(hostNode, frame)
  }

  /**
   * A first host that stepped down after an election elsewhere: its owner's
   * writes go to the current authority as a member's would. Returns whether
   * the office is hosted here (and so handled, sent or not).
   */
  function forwardFromFormerHost(
    teamId: string,
    op: BlackboardWriteRecord['op'],
    payload: Record<string, unknown>,
    taskId?: string
  ): boolean {
    if (op === 'participant_upsert') {
      console.warn(`${LOG_TAG} forwarded write refused office=${teamId} reason=private-participant`)
      return true
    }
    const host = hosted.get(teamId)
    if (!host) return false
    const authorityNode = believedAuthorityNode(teamId)
    if (!authorityNode || authorityNode === deps.getLocalNodeId()) {
      console.warn(`${LOG_TAG} write dropped office=${teamId} op=${op} reason=no-authority-to-forward-to authority=${authorityNode}`)
      return true
    }
    host.link.send(authorityNode, {
      kind: 'blackboard-write',
      officeId: teamId,
      fromNode: deps.getLocalNodeId(),
      term: host.authority?.getTerm() ?? 0,
      op,
      payload: payloadForPeer(op, payload),
      ...(taskId !== undefined ? { taskId } : {}),
      fid: randomUUID(),
    })
    return true
  }

  /** The host (authority) applies + replicates this write on receipt. */
  function sendMemberWrite(write: OutboundBlackboardWrite & { hostNodeId: NodeId }): void {
    const join = joined.get(write.teamId)
    if (!join) {
      console.warn(`${LOG_TAG} sendMemberWrite: office not joined office=${write.teamId}`)
      return
    }
    const frame: BlackboardWriteFrame = {
      kind: 'blackboard-write',
      officeId: write.teamId,
      fromNode: deps.getLocalNodeId(),
      term: join.authority?.getTerm() ?? 0,
      op: write.op,
      payload: payloadForPeer(write.op, write.payload),
      ...(write.taskId !== undefined ? { taskId: write.taskId } : {}),
      fid: write.fid,
    }
    join.federation.link.send(write.hostNodeId, frame)
  }

  /**
   * Converges the roster on EVERY membership mutation (edge/role change), not
   * only on join. No-op on a node that does not serve the office.
   */
  function broadcastRosterFor(officeId: string): void {
    servedFederation(officeId)?.coordinator.broadcastRoster()
  }

  /**
   * Throttled variant of broadcastRosterFor: coalesces bursts into one
   * re-projection per ROSTER_REFRESH_COALESCE_MS. No-op on a node that does not
   * serve the office.
   */
  function scheduleRosterRefresh(officeId: string): void {
    if (!servedFederation(officeId)) return
    if (rosterRefreshTimers.has(officeId)) return
    const timer = setTimeout(() => {
      rosterRefreshTimers.delete(officeId)
      servedFederation(officeId)?.coordinator.refreshRoster()
    }, ROSTER_REFRESH_COALESCE_MS)
    if (typeof timer.unref === 'function') timer.unref()
    rosterRefreshTimers.set(officeId, timer)
  }

  /**
   * The roster re-broadcast that follows still converges state; this dedicated
   * frame lets a joiner react immediately (drop the row) without diffing the
   * roster. No-op on a node that does not serve the office.
   */
  function projectMemberRemoved(officeId: string, appId: string): void {
    const served = servedFederation(officeId)
    if (!served) return
    served.link.broadcast({
      kind: 'member-removed',
      officeId,
      fromNode: deps.getLocalNodeId(),
      term: getOfficeAuthority(officeId)?.getTerm() ?? 0,
      appId,
      fid: randomUUID(),
    })
    const host = hosted.get(officeId)
    if (!host) return
    // Relay cleanup after a kick: the removed row is already gone, so evict any
    // gateway-path node that now owns nothing here (it can rejoin with a fresh
    // invite). Best-effort — an unevicted idle session is harmless.
    if (host.gateway && host.nodeToGateway.size > 0) {
      const owners = new Set(deps.teamStore.listMembersByTeam(officeId).map((m) => m.ownerNodeId))
      for (const nodeId of [...host.nodeToGateway]) {
        if (!owners.has(nodeId)) {
          host.nodeToGateway.delete(nodeId)
          host.gateway.evict(nodeId)
        }
      }
    }
  }

  function projectOfficeDissolved(officeId: string): void {
    servedFederation(officeId)?.link.broadcast({
      kind: 'office-dissolved',
      officeId,
      fromNode: deps.getLocalNodeId(),
      term: getOfficeAuthority(officeId)?.getTerm() ?? 0,
      fid: randomUUID(),
    })
    // Revoke every credential this office ever issued: the office no longer exists,
    // so a leaked invite / member token must not be replayable to re-enter it. The
    // revocation ledger is the authority on validity, so this closes the door even
    // for a holder who was offline during the dissolve broadcast.
    for (const cred of deps.federationStore.listCredentialsByOffice(officeId)) {
      if (!cred.revoked) deps.federationStore.revokeCredential(cred.jti)
    }
  }

  /** Cached transcript rows above afterSeq, oldest first; corrupt rows skipped. */
  function readHistoryCache(officeId: string, cacheKey: string, afterSeq: number): SerializedHistoryMessage[] {
    const feedStore = resolveFeedStore()
    if (!feedStore) return []
    const out: SerializedHistoryMessage[] = []
    for (const row of feedStore.listCache(officeId, cacheKey, afterSeq, 50_000)) {
      try {
        out.push(JSON.parse(row.entryJson) as SerializedHistoryMessage)
      } catch {
        // A corrupt row breaks contiguity; the integrity check below falls back
        // to a full owner fetch rather than serving a gapped transcript.
      }
    }
    return out
  }

  function fetchArtifact(params: { officeId: string; ref: ArtifactRef }): Promise<Uint8Array> {
    const authority = getOfficeAuthority(params.officeId)
    if (!authority) {
      return Promise.reject(new Error(`artifact: office not present or M2 off office=${params.officeId}`))
    }
    // No node-level cache: an artifact's bytes can change under a stable ref and
    // nothing reports the change, so always pull fresh from the owner. The
    // viewer's fetch addresses ref.ownerNodeId directly (host) or routes to the
    // host which relays one hop to the true owner (joiner).
    return authority.artifact.fetch(params.ref)
  }

  function stopMemberTurn(params: {
    officeId: string
    ownerNodeId: NodeId
    appId: string
    epochId: string
  }): Promise<boolean> {
    if ('controller' in params || 'expectedRequestId' in params) {
      console.warn(`${LOG_TAG} stop not sent office=${params.officeId} app=${params.appId} reason=${STOP_ERR_CONDITIONS_UNSUPPORTED}`)
      return Promise.reject(new Error(STOP_ERR_CONDITIONS_UNSUPPORTED))
    }
    const authority = getOfficeAuthority(params.officeId)
    if (!authority) {
      return Promise.reject(new Error(`stop: office not present or M2 off office=${params.officeId}`))
    }
    // Fail fast on a known-dead owner rather than holding the button's deadline:
    // an owner that is offline is also not running the turn the user can see.
    // Logged with its entity context because the button's own error path only
    // carries a code: without this line a stop that never left the machine
    // leaves no record of WHOSE turn, in which office, went unanswered.
    const block = ownerStopBlock(params.officeId, params.ownerNodeId)
    if (block) {
      console.warn(
        `${LOG_TAG} stop not sent office=${params.officeId} app=${params.appId} ` +
          `owner=${params.ownerNodeId} status=${block.status ?? 'unknown'} route=${block.noRoute ? 'none' : 'ok'}`
      )
      return Promise.reject(new Error(STOP_ERR_OWNER_UNREACHABLE))
    }
    return authority.stopTurn.stop({
      ownerNodeId: params.ownerNodeId,
      teamId: params.officeId,
      appId: params.appId,
      epochId: params.epochId,
    })
  }

  function observeSuccess(params: { officeId: string; ownerNodeId: NodeId; appId: string; epochId: string }, message?: SerializedHistoryMessage) {
    if (message?.role !== 'assistant' || !message.teamTurnSucceededAt || message.ending || message.teamTurnTimeoutMs) return
    const { officeId, epochId, appId, ownerNodeId } = params
    deps.onMemberSuccess?.({ teamId: officeId, epochId, appId }, message.teamTurnSucceededAt, ownerNodeId)
  }

  function fetchMemberHistory(params: {
    officeId: string
    ownerNodeId: NodeId
    appId: string
    epochId: string
    sinceSeq?: number
  }): Promise<HistoryFetchResult> {
    const authority = getOfficeAuthority(params.officeId)
    if (!authority) {
      return Promise.reject(new Error(`history: office not present or M2 off office=${params.officeId}`))
    }

    // Node-level persistent cache: serve the span the caller lacks from the local
    // cache, then reconcile with the owner from the last reply on — rows before
    // it belong to finished turns and never change, so after an app restart
    // history opens instantly and the network carries a short tail.
    const wantSince = params.sinceSeq ?? 0
    const feedStore = resolveFeedStore()
    const cacheKey = historyCacheKey(params.ownerNodeId, params.appId, params.epochId)
    const cachedMax = feedStore ? feedStore.getCacheMaxSeq(params.officeId, cacheKey) : 0
    const expectedSpan = cachedMax > wantSince ? cachedMax - wantSince : 0
    const cachedSpan = expectedSpan > 0 ? readHistoryCache(params.officeId, cacheKey, wantSince) : []
    // Integrity: the span must be contiguous (ordinal seq ⇒ exact count). A hole
    // means a partial past write — distrust the cache and fetch the full range.
    const cacheIntact = cachedSpan.length === expectedSpan

    const ownerNode = deps.federationStore.getNode(params.officeId, params.ownerNodeId)
    const ownerUnreachable = ownerNode?.status === 'offline' || ownerNode?.status === 'suspect'
    const host = hosted.get(params.officeId)
    const noHostRoute =
      host !== undefined &&
      !host.nodeToClient.has(params.ownerNodeId) &&
      !host.nodeToGateway.has(params.ownerNodeId)

    // Local-first: an intact replica is the first paint — return it immediately
    // and refresh the tail in the BACKGROUND (renderer reloads on the
    // member-history-updated signal if anything newer lands). Session-feed
    // replication keeps this copy near-live, so gating the response on an owner
    // round trip would make every open pay a WAN RTT (or hang on a flapping
    // tunnel) for data already on disk. stale only flags an unreachable owner —
    // the copy may then miss their latest rows and the UI says so.
    if (cacheIntact && cachedSpan.length > 0) {
      observeSuccess(params, cachedSpan[cachedSpan.length - 1])
      const stale = ownerUnreachable || noHostRoute
      const lastReply = [...cachedSpan].reverse().find((m) => m.role === 'assistant')
      if (!stale) refreshHistoryTailInBackground(params, cacheKey, lastReply ? lastReply.seq - 1 : wantSince)
      return Promise.resolve({ messages: cachedSpan, stale })
    }

    // No usable local copy. Fail fast on a known-unreachable owner so the caller
    // does not hang the request deadline; the renderer maps the stable code to
    // calm, location-free copy.
    if (ownerUnreachable || noHostRoute) {
      return Promise.reject(new Error('history-owner-unreachable'))
    }

    const fetchSince = cacheIntact ? Math.max(cachedMax, wantSince) : wantSince
    return authority.history
      .fetch({
        ownerNodeId: params.ownerNodeId,
        teamId: params.officeId,
        appId: params.appId,
        epochId: params.epochId,
        sinceSeq: fetchSince > 0 ? fetchSince : undefined,
      })
      .then((tail): HistoryFetchResult => {
        writeHistoryCache(params.officeId, cacheKey, tail)
        observeSuccess(params, tail[tail.length - 1])
        return { messages: tail, stale: false }
      })
  }

  /** Persist fetched transcript rows into the local replica cache (upsert-idempotent). */
  function writeHistoryCache(officeId: string, cacheKey: string, rows: SerializedHistoryMessage[]): void {
    const feedStore = resolveFeedStore()
    if (!feedStore) return
    for (const m of rows) {
      try {
        feedStore.putCache(officeId, cacheKey, m.seq, JSON.stringify(m))
      } catch (err) {
        console.warn(`${LOG_TAG} history cache write failed seq=${m.seq}: ${(err as Error).message}`)
      }
    }
  }

  // In-flight background tail refreshes, keyed per member+epoch so an open panel
  // polling quickly never stacks concurrent owner round trips.
  const historyRefreshInFlight = new Set<string>()

  /**
   * Verify freshness AFTER the local copy was already served: make the replica's
   * rows above `sinceSeq` match the owner's — rewrite rows that differ, add new
   * ones, drop ones the owner no longer has — and signal the renderer to reload
   * if anything changed. A turn may have rewritten rows it already replicated,
   * so this covers the tail the session feed could not correct. Failures are
   * silent — the replica already painted.
   */
  function refreshHistoryTailInBackground(
    params: { officeId: string; ownerNodeId: NodeId; appId: string; epochId: string },
    cacheKey: string,
    sinceSeq: number
  ): void {
    const authority = getOfficeAuthority(params.officeId)
    const feedStore = resolveFeedStore()
    if (!authority || !feedStore) return
    const key = `${params.officeId}\u0000${params.appId}\u0000${params.epochId}`
    if (historyRefreshInFlight.has(key)) return
    historyRefreshInFlight.add(key)
    const readHeld = () => feedStore.listCache(params.officeId, cacheKey, sinceSeq, 50_000)
    const held = readHeld()
    authority.history
      .fetch({
        ownerNodeId: params.ownerNodeId,
        teamId: params.officeId,
        appId: params.appId,
        epochId: params.epochId,
        ...(sinceSeq > 0 ? { sinceSeq } : {}),
      })
      .then((tail) => {
        // Replication wrote this span meanwhile: what it carried is at least as
        // new as this answer, and the next open reconciles again.
        const now = readHeld()
        if (now.length !== held.length || now.some((row, i) => row.entryJson !== held[i].entryJson)) return
        const heldBySeq = new Map(held.map((row) => [row.seq, row.entryJson]))
        const differs = (m: SerializedHistoryMessage) => {
          const json = heldBySeq.get(m.seq)
          if (json === undefined) return true
          try {
            return historyRowFingerprint(JSON.parse(json) as SerializedHistoryMessage) !== historyRowFingerprint(m)
          } catch {
            return true
          }
        }
        observeSuccess(params, tail[tail.length - 1])
        const fresh = tail.filter(differs)
        const ownerMax = tail.reduce((max, m) => Math.max(max, m.seq), sinceSeq)
        const surplus = held.some((row) => row.seq > ownerMax)
        if (fresh.length === 0 && !surplus) return
        feedStore.transaction(() => {
          for (const m of fresh) feedStore.putCache(params.officeId, cacheKey, m.seq, JSON.stringify(m))
          if (surplus) feedStore.deleteCacheAfter(params.officeId, cacheKey, ownerMax)
        })
        notifyMemberHistoryUpdated(params.officeId, params.appId, params.epochId)
      })
      .catch((err: Error) => {
        console.log(
          `${LOG_TAG} background history refresh skipped (${err.message}) office=${params.officeId} app=${params.appId}`
        )
      })
      .finally(() => historyRefreshInFlight.delete(key))
  }

  function relaySink(officeId: string, batch: StreamFramesFrame): void {
    const host = hosted.get(officeId)
    if (host) {
      // Hosted-and-owned-here: the producing member's events already fired
      // locally on the authority, so do NOT apply again (would double-replay the
      // authority's own renderer). Only re-broadcast to the office's clients.
      host.federation.link.broadcast(batch)
      // Activity implies the transcript grew: coalesce a session-feed publish so
      // the new messages replicate to every peer shortly after they land.
      host.sessionFeed?.schedulePublish(batch.sessionKey)
      return
    }
    const join = joined.get(officeId)
    if (join) {
      join.federation.link.broadcast(batch)
      join.sessionFeed?.schedulePublish(batch.sessionKey)
      return
    }
    console.warn(`${LOG_TAG} relaySink: office not hosted or joined office=${officeId} session=${batch.sessionKey}`)
  }

  function handleSystemResume(): void {
    let count = 0
    for (const entry of hosted.values()) {
      entry.federation.coordinator.notifyResume()
      count++
    }
    for (const entry of joined.values()) {
      entry.federation.coordinator.notifyResume()
      count++
    }
    if (count > 0) console.log(`${LOG_TAG} system resume: granted presence grace to ${count} office(s)`)
  }

  /**
   * Immediate reachability of a member's owner from this node's view. Local member
   * → always reachable. Remote member:
   *   - this node HOSTS the office → the owner (a joiner) is reachable over a live
   *     client mapping or the gateway relay AND not confirmed offline (same signal
   *     attemptWakeSend gates on).
   *   - this node JOINED the office → all sends route through the single upstream
   *     host, so reachability reduces to "the host is not confirmed offline".
   * Unknown member / not in any office here → not reachable.
   */
  function isMemberReachable(appId: string, teamId?: string): boolean {
    // Scoped to the asking team when given: the same app can be a member of
    // several teams with a different owner in each, and reachability is a
    // property of THAT team's owner/link, not of an arbitrary membership.
    const memberships = deps.teamStore.listMembersByAppId(appId)
    const member = teamId ? memberships.find((m) => m.teamId === teamId) : memberships[0]
    if (!member) return false
    const ownerNode = member.ownerNodeId
    if (!ownerNode || ownerNode === SELF_NODE_ID) return true // owned + run here
    const officeId = member.teamId
    const host = hosted.get(officeId)
    if (host) {
      const directPath = host.nodeToClient.has(ownerNode)
      const gatewayPath = (host.gateway?.isAttached() ?? false) && host.nodeToGateway.has(ownerNode)
      if (!directPath && !gatewayPath) return false
      return deps.federationStore.getNode(officeId, ownerNode)?.status !== 'offline'
    }
    const join = joined.get(officeId)
    if (join) {
      // The star center MOVES after an election: judge reachability against the
      // believed AUTHORITY (not the original team.hostNodeId, which may be the
      // dead creator). When this node is the authority itself, the owner must be
      // directly reachable (peer session / dial leg) and not confirmed offline.
      const believedAuthority = believedAuthorityNode(officeId)
      if (believedAuthority === deps.getLocalNodeId()) {
        if (!join.peerClients.has(ownerNode) && !join.electionLegs.has(ownerNode)) return false
        return deps.federationStore.getNode(officeId, ownerNode)?.status !== 'offline'
      }
      const relayNode = believedAuthority ?? deps.teamStore.getTeamById(officeId)?.hostNodeId
      if (!relayNode) return false
      return deps.federationStore.getNode(officeId, relayNode)?.status !== 'offline'
    }
    return false
  }

  /**
   * Why the stop path refuses this owner: offline, suspected-dead, or (when
   * this node hosts the office) without a live route. Null when a stop can be
   * sent. Kept in one place so dissolution's reachability answer cannot drift
   * from the request's own precondition.
   */
  function ownerStopBlock(
    officeId: string,
    ownerNodeId: NodeId
  ): { status: string | undefined; noRoute: boolean } | null {
    const ownerNode = deps.federationStore.getNode(officeId, ownerNodeId)
    const host = hosted.get(officeId)
    const noRoute = host !== undefined && !host.nodeToClient.has(ownerNodeId) && !host.nodeToGateway.has(ownerNodeId)
    if (ownerNode?.status !== 'offline' && ownerNode?.status !== 'suspect' && !noRoute) return null
    return { status: ownerNode?.status, noRoute }
  }

  /**
   * Whether a stop for this member can be sent from here. Local owners are
   * always stoppable; a remote one also needs the office present and its owner
   * not refused by the stop path. Scoped to the asking team because one app can
   * be a member of several teams with a different owner in each.
   */
  function isMemberStopReachable(appId: string, teamId: string): boolean {
    const member = deps.teamStore.listMembersByAppId(appId).find((m) => m.teamId === teamId)
    if (!member) return false
    const ownerNode = member.ownerNodeId
    if (!ownerNode || ownerNode === SELF_NODE_ID) return true
    return getOfficeAuthority(teamId) !== null && ownerStopBlock(teamId, ownerNode) === null
  }

  function stopAll(): void {
    clearInterval(livenessTimer)
    clearInterval(healthTimer)
    livenessGraceTicks.clear()
    for (const officeId of [...hosted.keys(), ...joined.keys()]) {
      // Shutdown, not an exit: keep every re-join record for next-start recovery.
      teardownOffice(officeId)
    }
    receipts.close(undefined, REMOTE_WAIT_ABANDONED_REASON)
    remoteMemberSpaceIds.clear()
    console.log(`${LOG_TAG} stopped all offices`)
  }

  return {
    hostOffice,
    handleHostInbound,
    joinOffice,
    leaveOffice,
    getOffice,
    listHostedOffices: () => [...hosted.keys()],
    listJoinedOffices: () => [...joined.keys()],
    getRemoteMemberSpaceId: (appId) => remoteMemberSpaceIds.get(appId),
    sendWakeToMember,
    signalLeave,
    withdrawMembers,
    servesOffice: (officeId: string) => !!servedFederation(officeId),
    registerTurnComplete: receipts.register,
    forgetLateReceipts: receipts.forgetWork,
    isMemberRemoteBusy: (appId) => remoteBusy.isBusy(appId),
    isMemberReachable,
    isMemberStopReachable,
    relaySink,
    routeAuthorityWrite,
    sendMemberWrite,
    checkRemoteModel: modelChecks.request,
    requestTaskEnd,
    routeEpochWrite,
    routeOfficeStateWrite,
    getOfficeAuthority,
    getOfficePresence,
    broadcastRosterFor,
    scheduleRosterRefresh,
    projectMemberRemoved,
    projectOfficeDissolved,
    fetchMemberHistory,
    stopMemberTurn,
    fetchArtifact,
    repointLink,
    redialToAuthority,
    abandonDirectLeg,
    reenrollWithAuthority,
    noteOfficeViewed,
    setWatchedSessions,
    getNodeAddress,
    deliverInbound,
    handleSystemResume,
    stopAll,
  }
}

/**
 * The source node of an inbound frame. join-request/heartbeat carry their own
 * fromNode; presence carries nodeId. join-grant/reject originate from the host
 * and never arrive on the host inbound path, so they have no source here.
 */
function resolveFromNode(frame: FederationMessage): NodeId | null {
  switch (frame.kind) {
    case 'join-request':
    case 'heartbeat':
      return frame.fromNode
    case 'wake':
      // A joiner→host-member wake carries its originating node so the host can
      // both route it (deliver with the joiner's node id) and reflux the
      // turn-complete back over the same link. A host→joiner wake never reaches
      // the host inbound path, so this branch only sees the joiner→host case.
      return frame.fromNode ?? null
    // M2 control/artifact frames all carry their own fromNode.
    case 'authority-claim':
    case 'authority-confirm':
    case 'authority-announce':
    case 'catchup-request':
    case 'catchup-response':
    case 'blackboard-write':
    case 'blackboard-replicate':
    case 'ack':
    case 'reject':
    case 'artifact-fetch':
    case 'artifact-bytes':
    case 'member-removed':
    case 'office-dissolved':
    case 'history-request':
    case 'history-response':
    case 'stop-turn-request':
    case 'stop-turn-response':
    case 'model-check':
    case 'model-result':
    case 'task-end-request':
    case 'task-end-check':
    case 'task-end-response':
    case 'stream-subscribe':
    case 'stream-unsubscribe':
    case 'roster-request':
    case 'member-leave':
      return frame.fromNode
    default:
      return null
  }
}

// ── Module-level accessor (mirrors setActiveTeamRuntime) ──

let _activeManager: FederationManager | null = null

export function setFederationManager(manager: FederationManager | null): void {
  _activeManager = manager
}

export function getFederationManager(): FederationManager | null {
  return _activeManager
}
