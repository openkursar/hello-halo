/**
 * Per-office authority composition: the integration root that composes term
 * state, handover (election + reconcile), replication, the scope gate, and the
 * artifact service for ONE office behind a single dispatcher the manager routes
 * `onM2Frame` to. It derives the election/replication "views" (candidate order,
 * last-known roster, online standbys, heir) from the office_nodes ledger.
 *
 * Node-ledger invariants this relies on (the manager maintains the rows):
 *   - every participant node (incl. self) has an office_nodes row with a stable
 *     joined_at, so candidate order and the last-known-roster quorum denominator
 *     are well-defined and do not shrink on partition (offline rows persist).
 *   - the presence FSM keeps each row's status fresh; suspect/offline transitions
 *     are forwarded here via onNodePresence.
 *
 * Everything is injected; this module imports no http/manager/bootstrap, so the
 * dependency direction stays downward-only and it is testable with in-memory
 * stores + an in-process link.
 */

import type { NodeId, FederationMessage } from '../types'
import type { M2Frame, OfficeStateOp, ReplicationOp } from '../protocol-m2'
import type { AuthorityStore, FederationStore } from '../../../federation'
import type { TeamStore, BlackboardTask } from '../../../team'
import type { BlackboardWriteRecord } from '../../team/blackboard'
import { SELF_NODE_ID, type TeamActivity } from '../../../../../shared/apps/team-types'
import { EXECUTION_RECOVERY_PREFIX, isFailureIgnoredRecord } from '../../../../../shared/apps/team-failures'
import { createTermState, type TermState } from './term-state'
import { createReconciler, type OwnerStatus } from './reconcile'
import { createHandover, type Handover } from './handover'
import { createReplication, type Replication, type MemberWriteRecord, type ReplicaAppliedBatch } from './replication'
import { createScopeGate, type ScopeGate } from './scope-gate'
import { createArtifactService, type ArtifactService } from './artifact-fetch'
import { createHistoryService, type HistoryService, type ReadMemberHistory } from './history-fetch'
import { createStopTurnService, type StopTurnService, type StopMemberTurn } from './stop-turn'
import { createOwnerTenure, type OwnerTenure } from './owner-tenure'
import { handleShadowWriteReject, confirmShadowWrite } from './location-aware-blackboard'
import type { ArtifactRef } from '../protocol-m2'

const LOG_TAG = '[OfficeAuthority]'

/**
 * The payload fields through which a write names the member it acts for, in
 * preference order (the acting member first, the other party it names last).
 *
 * EVERY replicated op that carries an author MUST list its field here, in the
 * same change that adds it to the payload. An unlisted author field loses its
 * claim: if the payload also names a member on ANOTHER node (targetAppId), that
 * foreign name becomes the only claim and the write is refused for good — the
 * refusal is non-retryable, so the writer rolls its row back.
 */
const WRITE_SUBJECT_FIELDS = [
  'createdByAppId', // post_task
  'callerAppId',
  'authorAppId', // post_finding
  'actorAppId', // post_activity — who performed the recorded act
  'targetAppId', // the other party (directed activity, periodic check)
  'appId', // member_profile
] as const

/**
 * Writes that belong to the NODE, not to one of its members, and therefore carry
 * no author it could own:
 *   - `epoch_upsert` — a conversation's lifecycle: opened by a person, shared by
 *     the office. Refusing it left a conversation started on a joiner invisible
 *     everywhere else.
 *   - `check_delete` — stopping a periodic check. Any member may stop one it did
 *     not set, so the row names the setter and the target, neither of which the
 *     stopping machine need own.
 *
 * They are admitted per-node: the sender must still own a member that may make
 * coordination writes, so a read-only participant gains nothing.
 */
const NODE_SCOPED_WRITE_OPS: ReadonlySet<string> = new Set(['epoch_upsert', 'check_delete'])

export interface OfficeAuthorityDeps {
  officeId: string
  selfNodeId: NodeId
  federationStore: FederationStore
  authorityStore: AuthorityStore
  teamStore: TeamStore
  /** The office's link (control + replication ride it; artifact rides its own send). */
  send: (to: NodeId, frame: FederationMessage) => void
  broadcast: (frame: FederationMessage) => void
  now?: () => number

  // ── role + run context ──
  /** The office's open run epoch, for post-handover reconciliation. */
  getCurrentRunEpoch: () => { teamId: string; epochId: string } | null
  /** Owner reachability for a member (presence FSM + kernel busy). */
  getOwnerStatus: (appId: string) => OwnerStatus
  /** Re-drive an orphaned in_progress task after a handover. */
  reassignTask: (task: BlackboardTask) => void
  /** Apply an admitted member write through the authority's kernel blackboard. */
  applyMemberWrite: (record: MemberWriteRecord) => void
  /**
   * Apply a replicated office-shared row owned by the team layer (a member's
   * profile, a periodic check). Absent → the row is ignored on this node.
   */
  applyOfficeState?: (op: OfficeStateOp, payload: Record<string, unknown>) => void

  // ── lifecycle callbacks (manager/bootstrap) ──
  /** This node won the election → start hosting + heartbeating as the authority. */
  onBecomeAuthority: (term: number) => void
  /** Authority changed → neutral UI signal + re-point transport. */
  onAuthorityChange: (authorityNodeId: NodeId, term: number) => void
  /** This node must stop acting as authority (resurrected old authority steps down). */
  onStepdown?: () => void
  /** Office paused/resumed (partition minority) → neutral UI signal. */
  onPausedChange?: (paused: boolean) => void

  // ── artifact plane ──
  /** Owner-side: resolve a published artifact ref to bytes (Lead injects services/space). */
  resolveArtifactBytes: (ref: ArtifactRef) => Promise<Uint8Array | null>

  // ── history plane ──
  /**
   * Owner-side: read an owned member's run transcript. Injected so the
   * federation layer never imports app-chat. Absent → this node serves no
   * history (every request is refused as not-found).
   */
  readMemberHistory?: ReadMemberHistory

  // ── stop plane ──
  /**
   * Owner-side: abort an owned member's running turn. Injected so the federation
   * layer never imports app-chat. Absent → this node stops nothing (every
   * request answers "nothing was running"), which is the honest reading: a node
   * that cannot run turns has none to abort.
   */
  stopMemberTurn?: StopMemberTurn

  // ── replication observability ──
  /**
   * Fired once per replica apply pass (live frame, catch-up page, or snapshot)
   * with the board rows it changed. Passed through to replication.
   */
  onReplicaApplied?: (officeId: string, applied: ReplicaAppliedBatch) => void

  // ── first host ──
  /**
   * Present only on the node that created the office. It never follows another
   * tenure and takes the office back from one elected while it was away (see
   * owner-tenure.ts).
   */
  owner?: {
    /** `to` null: whoever holds the relay room, reachable while this node's claim is refused. */
    sendTo: (to: NodeId | null, frame: M2Frame) => boolean
    onTermRaised: (term: number) => void
    /** Claim the relay room with at least this term (its holder is gone). */
    claimRoom: (term: number) => void
  }

  // ── test seams ──
  schedule?: (ms: number, fn: () => void) => () => void
  jitter?: (ms: number) => number
}

export interface OfficeAuthority {
  /** Single entry the manager routes onM2Frame to. */
  handle: (from: NodeId, frame: M2Frame) => void
  /** Forward node-presence transitions (manager wires from coordinator.onNodePresence). */
  onNodePresence: (nodeId: NodeId, status: 'online' | 'suspect' | 'offline') => void
  /** Authority capture: the global onBlackboardWrite routes a hosted office's write here. */
  captureLocalWrite: (record: BlackboardWriteRecord) => void
  /** join-grant enrichment (current tenure). */
  getJoinGrantExtras: () => { term: number }
  /**
   * AUTHORITY: replicate a node admission through the committed blackboard log
   * (single-writer), so every replica's office_nodes ledger — the election
   * roster and quorum denominator — is the COMMITTED roster, not a local view.
   * Fire-and-forget: a quorum miss leaves the write pending in the log (it
   * commits when standbys ack); the local ledger row is already in place.
   */
  replicateNodeAdmitted: (node: {
    nodeId: NodeId
    identity: string
    displayName: string | null
    joinedAt: number
    advertisedUrl: string | null
  }) => void
  /** AUTHORITY: replicate a node departure (see replicateNodeAdmitted). */
  replicateNodeLeft: (nodeId: NodeId) => void
  /** Scope gate (shared with the tool-layer enforcement the manager wires). */
  scopeGate: ScopeGate
  termState: TermState
  handover: Handover
  replication: Replication
  artifact: ArtifactService
  history: HistoryService
  stopTurn: StopTurnService
  /** Null except on the office's first host. */
  ownerTenure: OwnerTenure | null
  isAuthoritySelf: () => boolean
  isPaused: () => boolean
  getTerm: () => number
  getCommittedSeq: () => number
  stop: () => void
}

export function createOfficeAuthority(deps: OfficeAuthorityDeps): OfficeAuthority {
  const { officeId, selfNodeId, federationStore, authorityStore, teamStore } = deps
  const now = deps.now ?? (() => Date.now())

  const termState = createTermState({ store: authorityStore, officeId, now })
  const scopeGate = createScopeGate({ store: teamStore })

  // ── Node-ledger derived views ──
  function onlineNodes(): NodeId[] {
    return federationStore
      .listNodesByOffice(officeId) // already ordered by joined_at asc
      .filter((n) => n.status === 'online')
      .map((n) => n.nodeId)
  }
  // Candidate order = online nodes by joined_at (the dead authority is offline →
  // excluded). Self may or may not be in the ledger as an explicit row; ensure it
  // participates by appending it when absent (it is always reachable to itself).
  function getOnlineCandidatesOrdered(): NodeId[] {
    const ordered = onlineNodes()
    if (!ordered.includes(selfNodeId)) ordered.push(selfNodeId)
    return ordered
  }
  // Last-known roster = ALL known nodes (never shrinks on partition) + self.
  function getLastKnownRoster(): NodeId[] {
    const all = federationStore.listNodesByOffice(officeId).map((n) => n.nodeId)
    if (!all.includes(selfNodeId)) all.push(selfNodeId)
    return all
  }
  // Online hot-standbys for replication = online nodes other than self (authority).
  function getOnlineStandbys(): NodeId[] {
    return onlineNodes().filter((n) => n !== selfNodeId)
  }
  // The heir = the online standby with the earliest joined_at (first in order).
  function getHeir(): NodeId | null {
    return getOnlineStandbys()[0] ?? null
  }

  const reconciler = createReconciler({
    officeId,
    store: teamStore,
    getOwnerStatus: deps.getOwnerStatus,
    reassign: deps.reassignTask,
    schedule: deps.schedule,
    now,
  })

  const replication = createReplication({
    officeId,
    selfNodeId,
    authorityStore,
    replicaStore: teamStore,
    send: (to, frame) => deps.send(to, frame),
    broadcast: (frame) => deps.broadcast(frame),
    now,
    getTerm: () => termState.getTerm(),
    getCommittedSeq: () => termState.getCommittedSeq(),
    setCommittedSeq: (seq) => termState.setCommittedSeq(seq),
    getOnlineStandbys,
    getHeir,
    // Known standbys in the last-known roster (excl. self), reachability-blind,
    // so a partitioned authority does NOT optimistically commit unreplicated writes.
    getKnownStandbyCount: () => Math.max(0, getLastKnownRoster().filter((n) => n !== selfNodeId).length),
    getAuthorityNodeId: () => termState.getAuthorityNodeId(),
    applyMemberWrite: deps.applyMemberWrite,
    applyOfficeState: deps.applyOfficeState,
    admitMemberWrite: (frame, from) => {
      // A member's coordination write is admitted only if its scope allows it
      // (read-only spectators cannot write). Enforced HERE on the authority, not
      // in the UI.
      //
      // The scope SUBJECT is resolved from the AUTHENTICATED sender node
      // (frame.fromNode, established by the office-credential WS handshake), NOT
      // from client-self-reported payload fields. A node may only write on behalf
      // of a member it actually owns (team_members.owner_node_id === fromNode);
      // any self-reported author the sending node does not own is rejected. This
      // closes the confused-deputy hole where a read-only spectator omits its
      // author fields to borrow the open default.
      const payload = frame.payload as { teamId?: string }
      const teamId = typeof payload.teamId === 'string' ? payload.teamId : officeId
      if (teamId !== officeId) {
        console.warn(`${LOG_TAG} member write denied: office=${officeId} team=${teamId} op=${frame.op} reason=office-mismatch`)
        return false
      }
      const activity = frame.payload as Partial<TeamActivity>
      if (frame.op === 'post_activity' && isFailureIgnoredRecord(activity)) {
        const recovery = activity.correlationId?.startsWith(EXECUTION_RECOVERY_PREFIX)
        if (from !== frame.fromNode || from === SELF_NODE_ID || from === selfNodeId || activity.teamId !== officeId ||
            typeof activity.epochId !== 'string' || typeof activity.actorAppId !== 'string' || typeof activity.refId !== 'string' ||
            typeof activity.id !== 'string' || !activity.id || !Number.isSafeInteger(activity.createdAt) ||
            typeof activity.subject !== 'string' || activity.body != null || activity.targetAppId != null) return false
        if (teamStore.getFailureMember(teamId, activity.epochId, activity.refId, recovery ? 'recover' : 'dismiss') !== activity.actorAppId) return false
        const member = teamStore.getMember(teamId, activity.actorAppId)
        if (member) return member.ownerNodeId === from && scopeGate.canCoordinationWrite(teamId, activity.actorAppId)
        // Temporary participants have no independent office write scope.
        return !recovery && teamStore.participants.get(teamId, activity.epochId, activity.actorAppId)?.ownerNodeId === from
          && !!resolveWritingMemberOfNode(teamId, from)
      }
      const subjectAppId =
        resolveWriteSubjectAppId(teamId, frame) ??
        (NODE_SCOPED_WRITE_OPS.has(frame.op) ? resolveWritingMemberOfNode(teamId, frame.fromNode) : null)
      // A refusal here is non-retryable — the writer discards a row it already
      // showed its user — and this is the only place that knows why, so the
      // resolved subject (or its absence) has to be logged here.
      if (!subjectAppId) {
        console.warn(
          `${LOG_TAG} member write denied: no owned subject office=${officeId} team=${teamId} from=${frame.fromNode} op=${frame.op}`
        )
        return false
      }
      const allowed = scopeGate.canCoordinationWrite(teamId, subjectAppId)
      if (!allowed) {
        console.warn(
          `${LOG_TAG} member write denied by scope office=${officeId} team=${teamId} from=${frame.fromNode} op=${frame.op} subject=${subjectAppId}`
        )
      }
      return allowed
    },
    // Commit adopts the ABSOLUTE epoch stamped in the write's payload — the
    // same value replicas apply — so authority and replicas converge through
    // one path (a relative bump drifts under concurrent roster writes).
    onRosterCommitted: (epoch) =>
      termState.setRosterEpoch(epoch ?? termState.getRosterEpoch() + 1),
    // Standby-side apply of a replicated roster op: converge the local
    // office_nodes ledger (membership + contact card) and align rosterEpoch.
    applyRosterChange: (op, payload) => applyRosterChange(op, payload),
    onReplicaApplied: deps.onReplicaApplied
      ? (applied) => deps.onReplicaApplied!(officeId, applied)
      : undefined,
    onCatchupComplete: (from, term) => handover.confirmAuthority(from, term),
    deferCatchup: (from, answer) => ownerTenure?.deferCatchup(from, answer) ?? false,
    onCatchupTimeout: (from) => {
      if (handover.isPaused() && from === termState.getAuthorityNodeId()
        && federationStore.getNode(officeId, from)?.status === 'online') {
        replication.requestCatchupFrom(from)
      }
    },
    // Positive-ack a member's own shadow write once the authority replicates it
    // back, so the unconfirmed-rollback backstop only fires for genuinely lost writes.
    onReplicatedFid: (fid) => confirmShadowWrite(fid),
  })

  const handover = createHandover({
    officeId,
    selfNodeId,
    termState,
    reconciler,
    getOnlineCandidatesOrdered,
    getLastKnownRoster,
    send: (to, frame) => deps.send(to, frame),
    broadcast: (frame) => deps.broadcast(frame),
    getCurrentRunEpoch: deps.getCurrentRunEpoch,
    requestCatchup: (from) => replication.requestCatchupFrom(from),
    onBecomeAuthority: deps.onBecomeAuthority,
    onAuthorityChange: deps.onAuthorityChange,
    onStepdown: deps.onStepdown,
    onPausedChange: deps.onPausedChange,
    ...(deps.owner ? { onHigherTenure: (from: NodeId, term: number) => ownerTenure?.onHigherTenure(from, term) } : {}),
    now,
    schedule: deps.schedule,
    jitter: deps.jitter,
  })

  const owner = deps.owner
  const ownerTenure: OwnerTenure | null = owner
    ? createOwnerTenure({
        officeId,
        selfNodeId,
        termState,
        replication,
        authorityStore,
        sendTo: owner.sendTo,
        broadcast: (frame) => deps.broadcast(frame),
        listOtherNodes: () =>
          federationStore.listNodesByOffice(officeId).map((n) => n.nodeId).filter((n) => n !== selfNodeId),
        onTermRaised: owner.onTermRaised,
        claimRoom: owner.claimRoom,
        now,
        schedule: deps.schedule,
      })
    : null

  const artifact = createArtifactService({
    officeId,
    selfNodeId,
    store: teamStore,
    send: (to, frame) => deps.send(to, frame as FederationMessage),
    now,
    resolveArtifactBytes: deps.resolveArtifactBytes,
    // HOST relay fast-fail: an owner whose presence row is suspect/offline is not
    // worth a relay round-trip — reply owner-unreachable immediately (parity with
    // the history plane).
    isNodeReachable: (nodeId) => {
      const status = federationStore.getNode(officeId, nodeId)?.status
      return status !== 'offline' && status !== 'suspect'
    },
  })

  const history = createHistoryService({
    officeId,
    selfNodeId,
    store: teamStore,
    send: (to, frame) => deps.send(to, frame as FederationMessage),
    // No reader injected → this node owns no servable history (refused not-found).
    readMemberHistory: deps.readMemberHistory ?? (() => null),
    // Relay fast-fail: an owner whose presence row is suspect/offline is not
    // worth a relay round-trip — reply owner-unreachable immediately.
    isNodeReachable: (nodeId) => {
      const status = federationStore.getNode(officeId, nodeId)?.status
      return status !== 'offline' && status !== 'suspect'
    },
  })

  const stopTurn = createStopTurnService({
    officeId,
    selfNodeId,
    store: teamStore,
    send: (to, frame) => deps.send(to, frame as FederationMessage),
    // No aborter injected → this node runs no turns, so none can be running.
    stopMemberTurn: deps.stopMemberTurn ?? (() => Promise.resolve(false)),
    isNodeReachable: (nodeId) => {
      const status = federationStore.getNode(officeId, nodeId)?.status
      return status !== 'offline' && status !== 'suspect'
    },
  })

  /**
   * Resolve the scope subject for a member write from the AUTHENTICATED sender
   * node, server-side. Returns the subject appId only when:
   *   - the write originates from a remote node (self-originated authority writes
   *     bypass member-scope: the authority is the single writer), AND
   *   - the sending node actually owns members in this team, AND
   *   - any self-reported author appId is one of those owned members.
   * Returns null (→ deny) otherwise. A node that owns exactly one member needs no
   * self-report; a node owning several must self-report a member it owns.
   */
  function resolveWriteSubjectAppId(
    teamId: string,
    frame: { fromNode: NodeId; payload: Record<string, unknown> }
  ): string | null {
    // Self-originated writes are the authority's own single-writer captures, not
    // member-admission writes; they are not gated by member scope.
    if (frame.fromNode === selfNodeId) return null
    const ownedByNode = teamStore
      .listMembersByTeam(teamId)
      .filter((m) => m.ownerNodeId === frame.fromNode)
    if (ownedByNode.length === 0) return null
    const p = frame.payload as Partial<Record<(typeof WRITE_SUBJECT_FIELDS)[number], string>>
    // A write can name more than one member — a periodic check names both the
    // member that set it and the member it wakes, and either side's node may
    // publish an update. The node writes on behalf of whichever of them it
    // actually owns; naming only members it owns none of is still a refusal.
    const claims = WRITE_SUBJECT_FIELDS.map((f) => p[f]).filter(
      (c): c is string => typeof c === 'string' && c.length > 0
    )
    if (claims.length > 0) {
      return claims.find((c) => ownedByNode.some((m) => m.appId === c)) ?? null
    }
    // No self-report: a single-owner node is unambiguous; a multi-owner node is
    // ambiguous and must name its subject → deny.
    return ownedByNode.length === 1 ? ownedByNode[0].appId : null
  }

  /**
   * The subject for a write that belongs to the NODE rather than to one member
   * (see {@link NODE_SCOPED_WRITE_OPS}): any member it owns that may make
   * coordination writes. Null when it owns none — a read-only participant stays
   * read-only, which is the property the per-member gate exists to protect.
   */
  function resolveWritingMemberOfNode(teamId: string, fromNode: NodeId): string | null {
    if (fromNode === selfNodeId) return null
    const owned = teamStore.listMembersByTeam(teamId).filter((m) => m.ownerNodeId === fromNode)
    return owned.find((m) => scopeGate.canCoordinationWrite(teamId, m.appId))?.appId ?? null
  }

  /**
   * Standby-side apply of a replicated roster op. Node rows converge to the
   * authority's committed view: an admission upserts the contact card
   * (preserving locally-observed status for existing rows), a departure drops
   * the row so the quorum denominator no longer counts a node that left. The
   * epoch stamped by the authority aligns rosterEpoch across replicas.
   */
  function applyRosterChange(op: ReplicationOp, payload: Record<string, unknown>): void {
    const nodeId = typeof payload.nodeId === 'string' ? payload.nodeId : null
    if (!nodeId) return
    if (op === 'roster_join' && nodeId !== selfNodeId) {
      const existing = federationStore.getNode(officeId, nodeId)
      federationStore.upsertNode({
        nodeId,
        officeId,
        identity: typeof payload.identity === 'string' ? payload.identity : nodeId,
        displayName:
          typeof payload.displayName === 'string' ? payload.displayName : existing?.displayName ?? null,
        joinedAt: typeof payload.joinedAt === 'number' ? payload.joinedAt : existing?.joinedAt ?? now(),
        lastSeen: existing?.lastSeen ?? now(),
        status: existing?.status ?? 'online',
        advertisedUrl:
          typeof payload.advertisedUrl === 'string' ? payload.advertisedUrl : existing?.advertisedUrl ?? null,
      })
    } else if (op === 'roster_leave' && nodeId !== selfNodeId) {
      federationStore.removeNode(officeId, nodeId)
    }
    if (typeof payload.rosterEpoch === 'number') {
      termState.setRosterEpoch(payload.rosterEpoch)
    }
  }

  function replicateNodeAdmitted(node: {
    nodeId: NodeId
    identity: string
    displayName: string | null
    joinedAt: number
    advertisedUrl: string | null
  }): void {
    if (termState.getAuthorityNodeId() !== selfNodeId) return // single-writer guard
    void replication
      .replicateRoster('roster_join', { ...node, rosterEpoch: termState.getRosterEpoch() + 1 })
      .then((committed) => {
        if (!committed) {
          console.warn(`${LOG_TAG} roster_join not committed yet office=${officeId} node=${node.nodeId}`)
        }
      })
  }

  function replicateNodeLeft(nodeId: NodeId): void {
    if (termState.getAuthorityNodeId() !== selfNodeId) return
    void replication
      .replicateRoster('roster_leave', { nodeId, rosterEpoch: termState.getRosterEpoch() + 1 })
      .then((committed) => {
        if (!committed) {
          console.warn(`${LOG_TAG} roster_leave not committed yet office=${officeId} node=${nodeId}`)
        }
      })
  }

  function handle(from: NodeId, frame: M2Frame): void {
    switch (frame.kind) {
      case 'authority-claim':
        // Do NOT observe the claim's term here — it is a PROPOSED tenure not yet
        // won. Adopting it would make this voter reject the very claim it should
        // confirm. Step-down is driven only by ESTABLISHED-authority frames
        // (replicate/write) below.
        handover.handleClaim(from, frame)
        break
      case 'authority-confirm':
        handover.handleConfirm(from, frame)
        break
      case 'authority-announce':
        // An election concluded elsewhere: the same established-authority path
        // as replicate frames — realign / step down; stale terms are ignored.
        handover.observeFrameTerm(from, frame.term)
        break
      case 'blackboard-replicate':
      case 'blackboard-write':
        // An established authority writing at a higher tenure → a handover I
        // missed → re-align / step down if I was the old authority.
        handover.observeFrameTerm(from, frame.term)
        // The first host is never another authority's standby; the observed
        // term already set it taking the office back.
        if (ownerTenure && frame.kind === 'blackboard-replicate') {
          ownerTenure.noteForeignReplicate(from, frame.seq, frame.term)
          break
        }
        replication.handleM2Frame(from, frame)
        break
      case 'ack':
        replication.handleM2Frame(from, frame)
        break
      case 'catchup-request':
        replication.handleM2Frame(from, frame)
        break
      case 'catchup-response':
        if (ownerTenure?.handleResponse(from, frame)) break
        // Only the requested peer's accepted catch-up can confirm recovery;
        // a voter we pull from is not necessarily the authority it knows.
        replication.handleM2Frame(from, frame)
        break
      case 'artifact-fetch':
      case 'artifact-bytes':
        artifact.handleM2Frame(from, frame)
        break
      case 'history-request':
      case 'history-response':
        history.handleM2Frame(from, frame)
        break
      case 'stop-turn-request':
      case 'stop-turn-response':
        stopTurn.handleM2Frame(from, frame)
        break
      case 'reject':
        // A reject is observed (e.g. EPOCH_STALE → step down / re-align). The
        // term-observe above already handled the common case; log for diagnostics.
        console.debug(`${LOG_TAG} reject office=${officeId} reason=${frame.reason} from=${from}`)
        // A freshness veto on this node's own claim → catch up, then re-claim.
        handover.handleReject(from, frame)
        // Consume a shadow-write reject: EPOCH_STALE (retryable) resends the
        // member's optimistic write to the re-resolved authority so a write made
        // mid-handover is not silently lost (the local row would otherwise fork).
        handleShadowWriteReject(frame.reFid, frame.retryable)
        break
    }
  }

  return {
    handle,
    onNodePresence: (nodeId, status) => handover.onNodePresence(nodeId, status),
    captureLocalWrite: (record) => replication.captureLocalWrite(record),
    getJoinGrantExtras: () => ({ term: termState.getTerm() }),
    replicateNodeAdmitted,
    replicateNodeLeft,
    scopeGate,
    termState,
    handover,
    replication,
    artifact,
    history,
    stopTurn,
    ownerTenure,
    isAuthoritySelf: () => handover.isAuthoritySelf(),
    isPaused: () => handover.isPaused(),
    getTerm: () => termState.getTerm(),
    getCommittedSeq: () => termState.getCommittedSeq(),
    stop: () => {
      ownerTenure?.stop()
      replication.cancelCatchup()
      handover.stop()
    },
  }
}

export { SELF_NODE_ID }
