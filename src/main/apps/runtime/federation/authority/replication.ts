/**
 * Blackboard replication: sits AROUND the kernel blackboard (never edits the
 * kernel write path). Implements the single-writer replication log with
 * acknowledged quorum commit, idempotent hot-standby apply, member→authority
 * write admission, and catch-up.
 *
 * Three roles, one factory (createReplication):
 *   - AUTHORITY: captureLocalWrite assigns a per-office monotonic seq, appends the
 *     durable log entry, fans it out as a `blackboard-replicate` frame, and
 *     advances `committedSeq` as acks arrive. Normal writes are optimistic (local
 *     apply already happened; commit advances in the background). Roster writes
 *     are synchronous-commit: replicateRoster() resolves only once the write
 *     reaches quorum (and bumps rosterEpoch); in a partition it never resolves as
 *     committed.
 *   - HOT-STANDBY: handleReplicate applies an entry to the local read-only replica
 *     idempotently — dedup by (officeId, seq) monotonic AND (officeId, fid) —
 *     then acks. handleAck (authority side) advances committed.
 *   - MEMBER→AUTHORITY: handleBlackboardWrite admits a member's write (stale-term
 *     + scope gate) and applies it through the injected kernel blackboard, which
 *     re-fires onWrite → captureLocalWrite, so member writes flow through the
 *     same single-writer log.
 *
 * Correctness invariants:
 *   - committedSeq advances to N iff a MAJORITY of online hot-standbys acked ≥ N
 *     AND the heir (online standby with the earliest joined_at) acked ≥ N. The
 *     heir-inclusion constraint is what makes a committed write survive a single
 *     planned handover, since election picks by joined_at, not log completeness.
 *   - A write applies AT MOST ONCE: (officeId, seq) gates monotonic apply and
 *     (officeId, fid) gates cross-path replays (retransmit / handover replay /
 *     tool retry). Both keys are checked before any store side effect.
 *
 * Dependencies are injected so this module never imports the election / handover
 * / coordinator modules. term + committedSeq state are injected (owned by
 * term-state); this module only reads/advances them through provided callbacks.
 */

import { randomUUID } from 'crypto'
import type { NodeId } from '../types'
import type {
  AckFrame,
  BlackboardReplicateFrame,
  BlackboardWriteFrame,
  CatchupEntry,
  CatchupRequestFrame,
  CatchupResponseFrame,
  Fid,
  M2Frame,
  RejectFrame,
  RejectReason,
  ReplicationOp,
  OfficeStateOp,
} from '../protocol-m2'
import { createFidDedup } from '../protocol-m2'
import { activityForPeer, activityFromPeer, localEntry, payloadForPeer } from './activity-wire'
import type { AuthorityStore, ReplicationLogEntry } from '../../../federation/types'
import type { TeamStore } from '../../../team'
import type { BlackboardWriteRecord } from '../../team/blackboard'
import type {
  BlackboardTask,
  BlackboardFinding,
  TaskStatus,
  TeamActivity,
  TeamCheck,
  TeamEpoch,
} from '../../../../../shared/apps/team-types'
import { SELF_NODE_ID } from '../../../../../shared/apps/team-types'

const LOG_TAG = '[Replication]'

/**
 * A better-sqlite3 PRIMARY KEY / UNIQUE violation — i.e. "this exact row id is
 * already present". On the idempotent replica-apply path this is EXPECTED (an
 * author's optimistic local copy, or a catch-up redelivery), not an error, so it
 * is swallowed there; any other store failure still propagates.
 */
function isDuplicateRowError(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code
  return code === 'SQLITE_CONSTRAINT_PRIMARYKEY' || code === 'SQLITE_CONSTRAINT_UNIQUE'
}

// ── Constants ──

/** Wait this long for an `ack` after a `blackboard-replicate` before retransmit. */
export const REPLICATION_ACK_TIMEOUT_MS = 2000
/** Soft cap on log entries kept per office for incremental catch-up. */
export const REPLICATION_LOG_RETAIN = 10000
/** Recent record carried per open epoch in a snapshot (the live board's window). */
export const SNAPSHOT_EPOCH_ACTIVITY_LIMIT = 500
/** Max entries per catch-up batch, inside MAX_FRAME_BYTES. */
export const REPLICATION_CATCHUP_BATCH = 256

// ── Catch-up shapes ──

/** Full snapshot used when a standby's gap predates the retained log. */
export interface ReplicationSnapshot {
  tasks: BlackboardTask[]
  findings: BlackboardFinding[]
  /** Every epoch (runs and conversations) of the office. */
  epochs: TeamEpoch[]
  /** Periodic checks still running in the office. */
  checks: TeamCheck[]
  /**
   * The recent office record of every OPEN epoch (runs and conversations alike —
   * an epoch can consist entirely of messages). Older and closed-epoch record is
   * read on demand; the receiver adds these rows and removes none it holds.
   */
  activities: TeamActivity[]
  roster: RosterEntry[]
  appliedSeq: number
  term: number
}

/** A roster row as carried in a snapshot / roster replication payload. */
export interface RosterEntry {
  appId: string
  memberName: string
  role: string
  isLead: boolean
  ownerNodeId: string
}

export type CatchupResult =
  | { mode: 'incremental'; entries: ReplicationLogEntry[] }
  | { mode: 'snapshot'; snapshot: ReplicationSnapshot }

/** What adopting another tenure's log changed. */
export interface TenureMerge {
  /** Entries taken from that tenure, at their own seqs. */
  adopted: number
  /** Of those, the ones whose rows this node lacked. */
  applied: number
  /** This node's own entries appended again above them. */
  rebased: number
  /** The log's new head seq. */
  head: number
}

/** One board-visible row a hot-standby applied, carried so listeners can merge it without a re-read. */
export interface ReplicaAppliedEntry {
  op: ReplicationOp
  taskId?: string
  payload: Record<string, unknown>
}

/**
 * What one apply pass changed on the replica: a single live frame, a whole
 * catch-up page (applied in one transaction), or a snapshot replace.
 */
export interface ReplicaAppliedBatch {
  entries: ReplicaAppliedEntry[]
  /** The replica was reconciled to a full snapshot; `entries` is empty. */
  snapshot: boolean
}

/** How often the replication layer self-reports its counters (per office). */
const REPLICATION_REPORT_INTERVAL_MS = 5 * 60_000

// ── Member-write record passed to the authority's kernel apply ──

export interface MemberWriteRecord {
  /** Authenticated peer for epoch writes, never taken from the epoch payload. */
  fromNode?: NodeId
  teamId: string
  epochId: string
  op: Exclude<ReplicationOp, 'roster_join' | 'roster_leave'>
  payload: Record<string, unknown>
  taskId?: string
}

export interface ReplicationDeps {
  officeId: string
  selfNodeId: NodeId
  /** Durable replication log + authority water marks (apps/federation). */
  authorityStore: AuthorityStore
  /** Local read-only replica a hot-standby applies entries to. */
  replicaStore: TeamStore
  send: (to: NodeId, frame: M2Frame) => void
  broadcast: (frame: M2Frame) => void
  now?: () => number
  // Injected term / committed-seq state (owned by term-state):
  getTerm: () => number
  getCommittedSeq: () => number
  setCommittedSeq: (seq: number) => void
  /** Online hot-standby node ids (the replication quorum denominator). */
  getOnlineStandbys: () => NodeId[]
  /** The deterministic heir: online standby with the earliest joined_at (null if none). */
  getHeir: () => NodeId | null
  /**
   * Count of KNOWN hot-standbys in the last-known roster (excluding self),
   * regardless of current reachability. Distinguishes a GENUINE single-node office
   * (count 0 → commit immediately) from a partitioned authority whose standbys are
   * known-but-offline (count > 0, no online acks → write stays UNcommitted, so a
   * later handover never loses it).
   *
   * REQUIRED: this is the fail-closed guard against an authority optimistically
   * committing an unreplicated write during a partition. There is no safe default
   * (a default of 0 would silently fail-OPEN and lose writes on handover), so every
   * caller must supply the real last-known-roster count.
   */
  getKnownStandbyCount: () => number
  /**
   * The node this one believes holds the current tenure. Its catch-up pages are
   * applied whole. Any other responder (a voter a vetoed candidate pulls from)
   * may hold a deposed authority's uncommitted tail, so past its committed seq
   * only entries of the current term or later are taken.
   */
  getAuthorityNodeId: () => NodeId | null
  /** Apply a member's admitted write through the authority's kernel blackboard. */
  applyMemberWrite?: (record: MemberWriteRecord) => void
  /** Scope admission gate for a member write. Default: allow. */
  admitMemberWrite?: (frame: BlackboardWriteFrame) => boolean
  /**
   * A roster write committed. `epoch` is the ABSOLUTE roster version the
   * authority stamped into the write's payload at append time — the same value
   * every replica adopts on apply — so the authority converges through the
   * IDENTICAL path instead of a local relative bump (a relative bump under two
   * in-flight roster writes drifts the authority one ahead of its replicas,
   * permanently under the monotonic guard). Undefined only for a legacy write
   * whose payload carried no epoch. Default: no-op.
   */
  onRosterCommitted?: (epoch: number | undefined) => void
  /**
   * HOT-STANDBY: apply a replicated roster op to the local membership ledger
   * (office_nodes), so the election roster / quorum denominator every node
   * derives is the COMMITTED roster. Default: no-op (log-only, pre-committed-
   * roster behaviour).
   */
  applyRosterChange?: (op: 'roster_join' | 'roster_leave', payload: Record<string, unknown>) => void
  /**
   * Apply a replicated office-shared row that lives in the TEAM layer rather
   * than on the board: a member's owner-authored profile, or a periodic check
   * (whose apply also arms or disarms a local alarm). Injected so this module
   * stays a pure log. Default: no-op.
   */
  applyOfficeState?: (op: OfficeStateOp, payload: Record<string, unknown>) => void
  /**
   * Fired once per apply pass on a hot-standby — one live frame, one catch-up
   * page, or one snapshot — with the board rows it changed, so listeners merge
   * rows instead of re-reading the board. Roster and office-state ops are not
   * listed (they change no board row); a pass that changed none does not fire.
   * Default: no-op.
   */
  onReplicaApplied?: (applied: ReplicaAppliedBatch) => void
  /** A requested peer's current-tenure catch-up reached its reported head. */
  onCatchupComplete?: (from: NodeId, term: number) => void
  /**
   * AUTHORITY: hold a peer's catch-up request and answer it later through
   * `answer`; true when held. Default: every request is answered at once.
   */
  deferCatchup?: (from: NodeId, answer: () => void) => boolean
  /** The request expired; the owner decides whether recovery still needs it. */
  onCatchupTimeout?: (from: NodeId) => void
  /**
   * Fired for every committed replicate frame this standby receives (a post-commit
   * fan-out proves the authority accepted that fid). Used as the POSITIVE ack for a
   * member's own shadow write — confirming it so the unconfirmed-rollback backstop
   * does not fire. A no-op for fids this node did not author. Default: no-op.
   */
  onReplicatedFid?: (fid: Fid) => void
}

export interface Replication {
  // ── AUTHORITY side ──
  /** Connect to onBlackboardWrite: sequence + log + fan-out a local write. */
  captureLocalWrite(record: BlackboardWriteRecord): void
  /**
   * Synchronous-commit a roster write: blocks (resolves) only once the write
   * reaches quorum (majority online standbys ∧ heir). In a partition it never
   * resolves committed — the returned promise resolves `false` on timeout.
   */
  replicateRoster(op: 'roster_join' | 'roster_leave', payload: Record<string, unknown>): Promise<boolean>

  // ── HOT-STANDBY side ──
  /** Idempotent (seq + fid) apply of a replicated entry to replicaStore, then ack. */
  handleReplicate(from: NodeId, frame: BlackboardReplicateFrame): void
  /** Advance committedSeq when quorum (online majority ∧ heir) has acked. */
  handleAck(from: NodeId, frame: AckFrame): void

  // ── MEMBER → AUTHORITY ──
  /** EPOCH_STALE check + scope admit + applyMemberWrite (re-enters captureLocalWrite). */
  handleBlackboardWrite(from: NodeId, frame: BlackboardWriteFrame): void

  // ── FIRST HOST: taking the office back (see owner-tenure.ts) ──
  /**
   * Replace this log above `floor` with the log of a tenure elected while this
   * node was away (`entries`, contiguous from floor + 1, keeping their seqs,
   * terms and fids), apply the rows this node lacks, then append its own
   * displaced entries above them in the current term, applying them again so
   * every node ends with the same rows: that tenure's writes first, this node's
   * after. Null, with nothing changed, when the two logs disagree at or below
   * `floor`. Call with the new term already set.
   */
  adoptTenureLog(input: { floor: number; entries: CatchupEntry[]; committedSeq: number }): TenureMerge | null
  /** Append the entries this log lacks (by fid) in the current term and apply their rows. Returns how many. */
  appendMissingEntries(entries: CatchupEntry[]): number
  /**
   * Add a snapshot's rows this node lacks, removing none of its own. With
   * `keepLaterTaskChange`, a task both hold also takes the snapshot's version
   * when that one changed later. That comparison trusts the writers' clocks, so
   * it is only for taking an office back, after which every node is brought to
   * the merged board. Returns how many rows changed.
   */
  mergeSnapshotRows(
    snapshot: NonNullable<CatchupResponseFrame['snapshot']>,
    options?: { keepLaterTaskChange?: boolean }
  ): number
  /** The highest seq `node` has acknowledged from this node's log since this node started, if any. */
  getPeerAckedSeq(node: NodeId): number | undefined
  /** `node`'s log differs from this one above `floor`: its next catch-up above it is a snapshot. */
  requireSnapshotFor(node: NodeId, floor: number): void
  /**
   * `node`'s log was read up to `head`. A catch-up it asks from below its own
   * head comes from a node that wrote that log as an authority and never
   * counted it as applied; pages would only replay its own entries, which it
   * skips without moving its position, and it would ask again forever. It gets
   * a snapshot instead.
   */
  notePeerLogHead(node: NodeId, head: number): void

  // ── CATCH-UP ──
  /** `requester` is consulted for a pending snapshot repair (requireSnapshotFor). */
  buildCatchup(lastAckedSeq: number, requester?: NodeId): CatchupResult
  /**
   * STANDBY/CANDIDATE: ask `peer` to replay the log above our applied water
   * mark. The handover layer drives this after a freshness-vetoed claim — the
   * vetoing voter holds committed writes this node lacks, and any node serves
   * catch-up from its durable log (not only the authority).
   */
  requestCatchupFrom(peer: NodeId): void
  /** Cancel an outstanding catch-up when the office stops. */
  cancelCatchup(): void

  /** Dispatch any M2 frame this layer owns, by frame.kind (Lead routes onM2Frame here). */
  handleM2Frame(from: NodeId, frame: M2Frame): void

  /** Highest seq this node has applied locally (replica or authority). */
  getAppliedSeq(): number
}

export function createReplication(deps: ReplicationDeps): Replication {
  const {
    officeId,
    selfNodeId,
    authorityStore,
    replicaStore,
    send,
    broadcast,
    getTerm,
    getCommittedSeq,
    setCommittedSeq,
    getOnlineStandbys,
    getHeir,
  } = deps
  const now = deps.now ?? (() => Date.now())
  const admitMemberWrite = deps.admitMemberWrite ?? (() => true)
  const onRosterCommitted = deps.onRosterCommitted ?? (() => {})
  const onReplicaApplied = deps.onReplicaApplied ?? (() => {})
  const onReplicatedFid = deps.onReplicatedFid ?? (() => {})

  // No safe default for getKnownStandbyCount (see the deps doc above) — assert
  // at construction so a non-typed JS caller can't silently omit it and fail open.
  if (typeof deps.getKnownStandbyCount !== 'function') {
    throw new Error('Replication: getKnownStandbyCount is required (fail-closed quorum guard)')
  }

  // Cross-restart fid idempotency rides authorityStore.hasFid; this in-memory
  // dedup is the fast first-line guard for the live window (retransmits, replays).
  const fidDedup = createFidDedup()

  // One-shot hand-off of a member write's stable fid into the very next
  // captureLocalWrite. applyMemberWrite → kernel apply → onWrite → captureLocalWrite
  // is a synchronous call chain, so this is consumed before any other capture can
  // interleave. It lets a member write keep its ORIGINAL fid in the durable log,
  // so a cross-restart retry is caught by authorityStore.hasFid (a fresh
  // randomUUID per apply would defeat that and double-apply after a restart).
  let pendingMemberFid: Fid | null = null

  // Highest seq applied to the LOCAL replica (hot-standby side). On the authority
  // side, appliedSeq is the log max — both feed getAppliedSeq().
  //
  // Seeded from the persisted durable log on construction, NOT 0: after a standby
  // restart the entries it already applied are in the log (appended only AFTER a
  // successful apply), so without this seed the in-memory water mark would reset to
  // 0 and every new frame would look like a gap — catch-up would then replay the
  // whole tail, find each entry already persisted (hasFid), ack without advancing,
  // and never move past 0: a permanent post-restart catch-up livelock. Seeding to
  // the log max restores the true applied position so new frames apply contiguously.
  let replicaAppliedSeq = authorityStore.getMaxSeq(officeId)

  // Catch-up debounce: a standby that detects a gap asks its authority to replay
  // the missing run, at most one in-flight request per node (cleared on response
  // or after a short window so a persistent gap re-asks).
  let catchupInFlight = false
  // The request a catch-up response must answer; any other response is dropped.
  let outstandingCatchupFid: Fid | null = null
  let outstandingCatchupPeer: NodeId | null = null
  let catchupTimer: ReturnType<typeof setTimeout> | null = null
  // Pages applied in the current self-driven catch-up run (logged once at the end).
  let catchupPagesInRun = 0

  // Per-node highest acked seq (not per-seq ack sets), recomputed into commit —
  // keeps tracking O(standbys) and monotone.
  const ackedSeqByNode = new Map<NodeId, number>()

  // Nodes whose log differs from this one above the recorded seq: their next
  // catch-up above it is answered with a snapshot, since an incremental page
  // would skip the seqs they hold different entries at.
  const snapshotRepairs = new Map<NodeId, number>()
  // Log heads read from other nodes (notePeerLogHead), consumed by their next catch-up.
  const peerLogHeads = new Map<NodeId, number>()

  // Pending roster-write resolvers keyed by seq: resolved true on commit, false on
  // timeout (partition / insufficient quorum). `epoch` is the absolute roster
  // version stamped into the write's payload, adopted on commit.
  const pendingRoster = new Map<
    number,
    { resolve: (ok: boolean) => void; timer: ReturnType<typeof setTimeout>; epoch: number | undefined }
  >()

  // Writes and applies are a hot path: counted here and reported as one
  // periodic state line rather than a log line each.
  const counters = { captured: 0, applied: 0, catchupPages: 0 }
  let lastReportAt = now()

  function maybeReportState(): void {
    const t = now()
    if (t - lastReportAt < REPLICATION_REPORT_INTERVAL_MS) return
    lastReportAt = t
    console.log(
      `${LOG_TAG} state office=${officeId} appliedSeq=${getAppliedSeq()} committedSeq=${getCommittedSeq()} ` +
        `captured=${counters.captured} replicaApplied=${counters.applied} catchupPages=${counters.catchupPages}`
    )
    counters.captured = 0
    counters.applied = 0
    counters.catchupPages = 0
  }

  function getAppliedSeq(): number {
    return Math.max(replicaAppliedSeq, authorityStore.getMaxSeq(officeId))
  }

  function reject(to: NodeId, reFid: Fid, reason: RejectReason): void {
    const frame: RejectFrame = {
      kind: 'reject',
      officeId,
      fromNode: selfNodeId,
      reFid,
      reason,
      retryable: reason === 'EPOCH_STALE',
      fid: randomUUID(),
    }
    send(to, frame)
  }

  // ── Quorum: majority of online standbys AND the heir ──

  function quorumReached(seq: number): boolean {
    const standbys = getOnlineStandbys()
    const heir = getHeir()
    if (standbys.length === 0) {
      // A genuine single-node office (no known standbys) commits immediately.
      // Standbys known-but-unreachable (partition) stay uncommitted — no replica
      // exists yet, and a later handover could lose the write.
      const known = deps.getKnownStandbyCount()
      return known === 0
    }

    let acks = 0
    for (const node of standbys) {
      if ((ackedSeqByNode.get(node) ?? 0) >= seq) acks++
    }
    const majority = Math.floor(standbys.length / 2) + 1
    const heirAcked = heir === null || (ackedSeqByNode.get(heir) ?? 0) >= seq
    return acks >= majority && heirAcked
  }

  /**
   * Advance committedSeq as far as the contiguous run of quorum-reached seqs
   * allows, starting just after the current committed water mark. Resolves any
   * pending roster writes that became committed.
   */
  function tryAdvanceCommit(): void {
    const maxSeq = authorityStore.getMaxSeq(officeId)
    let committed = getCommittedSeq()
    let advanced = false
    for (let seq = committed + 1; seq <= maxSeq; seq++) {
      if (!quorumReached(seq)) break
      committed = seq
      advanced = true
    }
    if (!advanced) return
    setCommittedSeq(committed)
    pendingRoster.forEach((pending, seq) => {
      if (seq <= committed) {
        clearTimeout(pending.timer)
        pendingRoster.delete(seq)
        onRosterCommitted(pending.epoch)
        pending.resolve(true)
      }
    })
  }

  // ── Authority: append + fan-out one entry ──

  function appendAndBroadcast(
    op: ReplicationOp,
    payload: Record<string, unknown>,
    taskId: string | undefined,
    fid: Fid
  ): number {
    const seq = authorityStore.getMaxSeq(officeId) + 1
    const term = getTerm()
    const entry: ReplicationLogEntry = {
      officeId,
      seq,
      term,
      op,
      payload,
      fid,
      taskId: taskId ?? null,
      createdAt: now(),
    }
    authorityStore.appendLogEntry(entry)
    const frame: BlackboardReplicateFrame = {
      kind: 'blackboard-replicate',
      officeId,
      fromNode: selfNodeId,
      term,
      seq,
      op,
      payload: payloadForPeer(op, payload),
      ...(taskId !== undefined ? { taskId } : {}),
      // Raft leaderCommit: tell standbys how far the log is committed so they can
      // enforce the election restriction after a handover.
      committedSeq: getCommittedSeq(),
      fid,
    }
    broadcast(frame)
    return seq
  }

  function captureLocalWrite(record: BlackboardWriteRecord): void {
    if (record.op === 'participant_upsert') {
      console.warn(`${LOG_TAG} local write not replicated office=${officeId} reason=private-participant`)
      return
    }
    // A member write re-entering via applyMemberWrite carries its original fid;
    // a genuine authority-originated local write mints a fresh one.
    const fid = pendingMemberFid ?? randomUUID()
    pendingMemberFid = null
    appendAndBroadcast(record.op, record.payload, record.taskId, fid)
    // The authority is its own first durable copy → its applied water mark is the
    // log max. Optimistic: local apply already happened in the kernel; commit
    // advances in the background as acks arrive.
    counters.captured++
    maybeReportState()
    tryAdvanceCommit()
  }

  function replicateRoster(
    op: 'roster_join' | 'roster_leave',
    payload: Record<string, unknown>
  ): Promise<boolean> {
    const fid = randomUUID()
    const seq = appendAndBroadcast(op, payload, undefined, fid)
    const epoch = typeof payload.rosterEpoch === 'number' ? payload.rosterEpoch : undefined
    console.log(`${LOG_TAG} replicateRoster office=${officeId} seq=${seq} op=${op} epoch=${epoch ?? 'n/a'}`)
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        // Partition / insufficient quorum: the write stays pending (NOT committed),
        // rosterEpoch is not bumped. The caller surfaces a neutral "temporarily
        // unavailable" to the user, with no technical leak in this layer.
        if (pendingRoster.has(seq)) {
          pendingRoster.delete(seq)
          console.warn(`${LOG_TAG} roster write seq=${seq} did not reach quorum (partition)`)
          resolve(false)
        }
      }, REPLICATION_ACK_TIMEOUT_MS)
      pendingRoster.set(seq, { resolve, timer, epoch })
      if (getCommittedSeq() >= seq) {
        // Acks can race ahead of this registration (a fast/synchronous link
        // delivers them inside appendAndBroadcast) — the commit already
        // happened, so resolve here or the epoch adoption would silently be lost.
        clearTimeout(timer)
        pendingRoster.delete(seq)
        onRosterCommitted(epoch)
        resolve(true)
        return
      }
      // It may already be committable (e.g. single-node office).
      tryAdvanceCommit()
    })
  }

  // ── Hot-standby: idempotent apply + ack ──

  /** Returns true when a blackboard row changed (task/finding), false for roster ops. */
  function applyToReplica(frame: BlackboardReplicateFrame): boolean {
    switch (frame.op) {
      case 'post_task':
        // Idempotent upsert (not a bare insert): the author of a shadow write
        // optimistically applied this SAME id locally before the authority echoed
        // it back (location-aware-blackboard), and catch-up can redeliver an
        // already-applied entry. A primary-key clash here would abort the apply,
        // strand replicaAppliedSeq, and livelock every later catch-up of this seq
        // behind the persisted fid — exactly the convergence the shadow-write
        // design already promises ("host applies the SAME id … converge
        // idempotently").
        upsertReplicaTask(frame.payload as unknown as BlackboardTask)
        return true
      case 'update_task': {
        const p = frame.payload as {
          taskId?: string
          status?: TaskStatus
          assigneeAppId?: string | null
          resultRef?: string | null
          note?: string | null
          updatedAt?: number
        }
        const taskId = frame.taskId ?? p.taskId
        if (taskId) {
          replicaStore.updateTask(
            taskId,
            {
              ...(p.status !== undefined ? { status: p.status } : {}),
              ...(p.assigneeAppId !== undefined ? { assigneeAppId: p.assigneeAppId } : {}),
              ...(p.resultRef !== undefined ? { resultRef: p.resultRef } : {}),
              ...(p.note !== undefined ? { note: p.note } : {}),
            },
            p.updatedAt ?? now()
          )
        }
        return true
      }
      case 'post_finding':
        // Idempotent (findings are immutable + append-only): tolerate a redelivered
        // or optimistically-pre-applied duplicate id instead of throwing (see
        // post_task) — a duplicate is a no-op, any other failure still propagates.
        insertFindingIdempotent(frame.payload as unknown as BlackboardFinding)
        return true
      case 'post_activity':
        // Immutable + append-only like findings, and the store's insert already
        // ignores a duplicate id — so a redelivery or an author's optimistic
        // pre-apply converges with no special handling here.
        replicaStore.insertActivity(frame.payload as unknown as TeamActivity)
        return true
      case 'epoch_upsert':
        // Epochs (runs + conversations) are office-shared: idempotent whole-row
        // apply so every node's session list / history converge with the
        // authority. A redelivered or optimistically-pre-applied row is a no-op.
        replicaStore.upsertEpoch(frame.payload as unknown as TeamEpoch)
        return true
      case 'member_profile':
      case 'check_upsert':
      case 'check_delete':
        // Owner-authored member facts and periodic checks converge the same
        // idempotent way. The apply itself belongs to the team layer (it also has
        // to arm or disarm a local alarm), so it rides the injected hook.
        deps.applyOfficeState?.(frame.op, frame.payload)
        return false
      case 'roster_join':
      case 'roster_leave':
        // Roster replication mutates the federation membership ledger, not the
        // team blackboard tables — no blackboard row changes (return false).
        deps.applyRosterChange?.(frame.op, frame.payload)
        return false
      default:
        console.warn(`${LOG_TAG} replica entry retained without apply office=${officeId} seq=${frame.seq} op=${frame.op} reason=unsupported-operation`)
        return false
    }
  }

  /** What applying one replicated entry asks the caller to do once its transaction commits. */
  interface ApplyOutcome {
    ack: boolean
    catchup: boolean
    rejectStale: boolean
    row: ReplicaAppliedEntry | null
  }

  /**
   * The idempotent apply of one replicated entry. Store writes only — every frame
   * it implies (ack / catch-up request / reject) is returned for the caller to
   * send after the surrounding transaction, so a page of entries commits once.
   */
  function applyReplicated(frame: BlackboardReplicateFrame, replayed = false): ApplyOutcome {
    const outcome: ApplyOutcome = { ack: false, catchup: false, rejectStale: false, row: null }
    // EPOCH_STALE: a live write from a sealed (older) tenure is rejected with no
    // effect. An entry the current authority replays from its log keeps the term
    // it was committed in and is not stale: the response itself was term-checked.
    if (!replayed && frame.term < getTerm()) {
      outcome.rejectStale = true
      return outcome
    }
    // A replicate frame is a post-commit fan-out: reaching here proves the authority
    // accepted this fid. Positive-ack the member's own shadow write (no-op otherwise)
    // regardless of whether the local replica row changes, so a confirmed write is
    // never later rolled back by the unconfirmed backstop.
    onReplicatedFid(frame.fid)
    // Idempotent apply. Order matters: the two side-effect-free duplicate checks
    // run BEFORE the gap check, and the in-memory fid dedup (which RECORDS the
    // fid) runs only on the apply path — otherwise a gap-dropped frame would
    // record its fid and the catch-up re-delivery of that same seq would be
    // falsely deduped and never applied (the hole would persist).
    if (frame.seq <= replicaAppliedSeq) {
      outcome.ack = true // already applied (monotonic) → re-ack, don't re-apply
      return outcome
    }
    if (authorityStore.hasFid(officeId, frame.fid)) {
      outcome.ack = true // cross-restart/handover replay of a persisted write
      return outcome
    }
    // Gap: this seq is beyond the next contiguous one → frames were missed while
    // briefly disconnected. Applying out of order would skip the hole forever, so
    // instead ask the authority to replay the missing run (which re-delivers this
    // seq too, contiguously). Drop this frame; do NOT advance past or record it.
    if (frame.seq > replicaAppliedSeq + 1) {
      outcome.catchup = true
      return outcome
    }
    // Contiguous first delivery: record in the live-window dedup, then apply.
    if (fidDedup.seen(frame.fromNode, frame.fid)) {
      outcome.ack = true
      return outcome
    }
    // Apply to the read-only replica FIRST (idempotently), THEN persist the durable
    // log entry and advance the applied water mark. Ordering is load-bearing: if the
    // apply were to abort AFTER the log append (the previous order), the fid would be
    // persisted while replicaAppliedSeq stayed put — and every later catch-up of this
    // seq would short-circuit on hasFid and never fill the hole, a permanent livelock
    // that also stalls the authority's committedSeq. Applying first makes the trio
    // fail-safe: any abort leaves the seq unadvanced and the fid unpersisted, so a
    // retransmit / catch-up cleanly retries.
    frame = localEntry(frame)
    const rowChanged = applyToReplica(frame)
    // Persist to the local durable log too (so a standby promoted to authority can
    // serve catch-up + continue the seq).
    authorityStore.appendLogEntry({
      officeId,
      seq: frame.seq,
      term: frame.term,
      op: frame.op,
      payload: frame.payload,
      fid: frame.fid,
      taskId: frame.taskId ?? null,
      createdAt: now(),
    })
    replicaAppliedSeq = Math.max(replicaAppliedSeq, frame.seq)
    counters.applied++
    if (rowChanged) {
      outcome.row = {
        op: frame.op,
        payload: frame.payload,
        ...(frame.taskId !== undefined ? { taskId: frame.taskId } : {}),
      }
    }
    // Learn the authority's committed water mark (Raft leaderCommit), capped at
    // what we have actually applied — a standby can never claim committed beyond
    // its own log. This is what later lets us veto a behind candidate at election.
    // committedSeq advances monotonically (setCommittedSeq guards).
    if (frame.committedSeq !== undefined) {
      setCommittedSeq(Math.min(frame.committedSeq, replicaAppliedSeq))
    }
    outcome.ack = true
    return outcome
  }

  function handleReplicate(from: NodeId, frame: BlackboardReplicateFrame): void {
    if (frame.officeId !== officeId) return
    const outcome = authorityStore.transaction(() => applyReplicated(frame))
    if (outcome.rejectStale) reject(from, frame.fid, 'EPOCH_STALE')
    if (outcome.catchup) requestCatchup(from)
    if (outcome.ack) sendAck(from, frame)
    // A fresh board row landed on this standby's replica → let the renderer merge it.
    if (outcome.row) onReplicaApplied({ entries: [outcome.row], snapshot: false })
    maybeReportState()
  }

  function sendAck(to: NodeId, frame: BlackboardReplicateFrame): void {
    const ack: AckFrame = {
      kind: 'ack',
      officeId,
      fromNode: selfNodeId,
      reFid: frame.fid,
      ackedSeq: replicaAppliedSeq,
      fid: randomUUID(),
    }
    send(to, ack)
  }

  function handleAck(from: NodeId, frame: AckFrame): void {
    if (frame.officeId !== officeId) return
    if (frame.ackedSeq === undefined) return
    const prev = ackedSeqByNode.get(from) ?? 0
    if (frame.ackedSeq > prev) ackedSeqByNode.set(from, frame.ackedSeq)
    tryAdvanceCommit()
  }

  // ── Member → authority ──

  function handleBlackboardWrite(from: NodeId, frame: BlackboardWriteFrame): void {
    if (frame.officeId !== officeId) return
    // The member sees nothing beyond a reject frame, and SCOPE_DENIED makes it
    // drop the row for good — without a host-side log a refused write is
    // indistinguishable from a dropped frame on both sides.
    if (frame.term < getTerm()) {
      console.warn(
        `${LOG_TAG} refuse member write office=${officeId} from=${from} op=${frame.op} fid=${frame.fid} reason=EPOCH_STALE frameTerm=${frame.term} term=${getTerm()}`
      )
      reject(from, frame.fid, 'EPOCH_STALE')
      return
    }
    if (!admitMemberWrite(frame)) {
      console.warn(
        `${LOG_TAG} refuse member write office=${officeId} from=${from} op=${frame.op} fid=${frame.fid} reason=SCOPE_DENIED`
      )
      reject(from, frame.fid, 'SCOPE_DENIED')
      return
    }
    // Cross-path dedup: a retry of an already-applied member write must not
    // double-apply (the fid is stable across the retry).
    if (fidDedup.seen(frame.fromNode, frame.fid) || authorityStore.hasFid(officeId, frame.fid)) {
      return
    }
    if (frame.op === 'roster_join' || frame.op === 'roster_leave') {
      // Roster writes are authority-internal (driven by join/leave), not member
      // blackboard writes; ignore them on this path.
      return
    }
    if (!deps.applyMemberWrite) return
    const { payload } = localEntry(frame)
    const teamId = typeof payload.teamId === 'string' ? payload.teamId : officeId
    // For epoch_upsert the payload IS the epoch row, whose own id is the epoch id.
    const epochId =
      typeof payload.epochId === 'string'
        ? payload.epochId
        : frame.op === 'epoch_upsert' && typeof payload.id === 'string'
          ? payload.id
          : ''
    // Carry the member's stable fid into the next captureLocalWrite so the
    // durable log entry keys idempotency on it (for the cross-restart dedup path).
    pendingMemberFid = frame.fid
    // Apply through the authority's kernel blackboard, which re-fires onWrite →
    // captureLocalWrite, so the member write joins the single-writer log + fan-out.
    deps.applyMemberWrite({
      ...(frame.op === 'epoch_upsert' ? { fromNode: from } : {}),
      teamId,
      epochId,
      op: frame.op,
      payload,
      ...(frame.taskId !== undefined ? { taskId: frame.taskId } : {}),
    })
    // Defensive: if applyMemberWrite did not re-enter captureLocalWrite (e.g. a
    // future no-op apply), do not leak the fid into an unrelated later capture.
    pendingMemberFid = null
  }

  // ── First host: taking the office back ──

  function entryFrame(entry: CatchupEntry): BlackboardReplicateFrame {
    return {
      kind: 'blackboard-replicate',
      officeId,
      fromNode: selfNodeId,
      term: entry.term,
      seq: entry.seq,
      op: entry.op,
      payload: entry.payload,
      ...(entry.taskId !== undefined ? { taskId: entry.taskId } : {}),
      fid: entry.fid,
    }
  }

  function appliedRow(entry: CatchupEntry): ReplicaAppliedEntry {
    return { op: entry.op, payload: entry.payload, ...(entry.taskId !== undefined ? { taskId: entry.taskId } : {}) }
  }

  function listLogAbove(floor: number): ReplicationLogEntry[] {
    const out: ReplicationLogEntry[] = []
    let after = floor
    for (;;) {
      const page = authorityStore.listLogAfter(officeId, after, REPLICATION_CATCHUP_BATCH)
      out.push(...page)
      if (page.length < REPLICATION_CATCHUP_BATCH) return out
      after = page[page.length - 1].seq
    }
  }

  function adoptTenureLog(input: { floor: number; entries: CatchupEntry[]; committedSeq: number }): TenureMerge | null {
    const { floor, entries } = input
    // Adopted entries keep their seqs, so they must continue the floor without a hole.
    if (entries.some((e, i) => e.seq !== floor + 1 + i)) return null
    const rows: ReplicaAppliedEntry[] = []
    const merge = authorityStore.transaction((): TenureMerge | null => {
      const displaced = listLogAbove(floor)
      const displacedFids = new Set(displaced.map((e) => e.fid))
      // A write this log already holds at or below the floor would sit twice in
      // the adopted log: the two logs disagree where they must agree.
      if (entries.some((e) => !displacedFids.has(e.fid) && authorityStore.hasFid(officeId, e.fid))) return null
      authorityStore.truncateLogAfter(officeId, floor)
      let applied = 0
      for (const received of entries) {
        const entry = localEntry(received)
        authorityStore.appendLogEntry({
          officeId,
          seq: entry.seq,
          term: entry.term,
          op: entry.op,
          payload: entry.payload,
          fid: entry.fid,
          taskId: entry.taskId ?? null,
          createdAt: now(),
        })
        if (displacedFids.has(entry.fid)) continue
        applied++
        if (applyToReplica(entryFrame(entry))) rows.push(appliedRow(entry))
      }
      const adoptedFids = new Set(entries.map((e) => e.fid))
      const term = getTerm()
      let rebased = 0
      for (const own of displaced) {
        if (adoptedFids.has(own.fid)) continue
        const entry: CatchupEntry = {
          seq: own.seq,
          term: own.term,
          op: own.op,
          payload: own.payload,
          ...(own.taskId !== null ? { taskId: own.taskId } : {}),
          fid: own.fid,
        }
        if (applyToReplica(entryFrame(entry))) rows.push(appliedRow(entry))
        authorityStore.appendLogEntry({ ...own, seq: authorityStore.getMaxSeq(officeId) + 1, term, createdAt: now() })
        rebased++
      }
      const adoptedHead = entries.length > 0 ? entries[entries.length - 1].seq : floor
      // Only advances: the committed mark never retreats. A tenure is elected
      // from a log holding everything committed before it, so this node's own
      // committed entries all lie at or below the adopted head.
      setCommittedSeq(Math.min(input.committedSeq, adoptedHead))
      if (getCommittedSeq() > adoptedHead) {
        console.warn(`${LOG_TAG} adopted log ends below the committed mark office=${officeId} committedSeq=${getCommittedSeq()} adoptedHead=${adoptedHead}`)
      }
      return { adopted: entries.length, applied, rebased, head: authorityStore.getMaxSeq(officeId) }
    })
    if (!merge) return null
    replicaAppliedSeq = merge.head
    // A node that acknowledged this log's old numbering above the floor holds
    // entries the adopted log has at other seqs.
    for (const [node, acked] of ackedSeqByNode) {
      if (acked <= floor) continue
      requireSnapshotFor(node, floor)
      ackedSeqByNode.set(node, floor)
    }
    pendingRoster.forEach((pending, seq) => {
      if (seq <= floor) return
      clearTimeout(pending.timer)
      pendingRoster.delete(seq)
      pending.resolve(false)
    })
    if (rows.length > 0) onReplicaApplied({ entries: rows, snapshot: false })
    return merge
  }

  function appendMissingEntries(entries: CatchupEntry[]): number {
    const rows: ReplicaAppliedEntry[] = []
    let appended = 0
    for (const received of entries) {
      if (authorityStore.hasFid(officeId, received.fid)) continue
      const entry = localEntry(received)
      if (authorityStore.transaction(() => applyToReplica(entryFrame(entry)))) rows.push(appliedRow(entry))
      appendAndBroadcast(entry.op, entry.payload, entry.taskId, entry.fid)
      appended++
    }
    if (appended > 0) tryAdvanceCommit()
    if (rows.length > 0) onReplicaApplied({ entries: rows, snapshot: false })
    return appended
  }

  function mergeSnapshotRows(
    snapshot: NonNullable<CatchupResponseFrame['snapshot']>,
    options: { keepLaterTaskChange?: boolean } = {}
  ): number {
    let added = 0
    authorityStore.transaction(() => {
      for (const task of snapshot.tasks as BlackboardTask[]) {
        const local = replicaStore.getTaskById(task.id)
        if (local && (!options.keepLaterTaskChange || local.updatedAt >= task.updatedAt)) continue
        upsertReplicaTask(task)
        added++
      }
      const known = new Set(replicaStore.listFindingsByTeam(officeId).map((f) => f.id))
      for (const finding of snapshot.findings as BlackboardFinding[]) {
        if (known.has(finding.id)) continue
        insertFindingIdempotent(finding)
        added++
      }
      for (const activity of snapshot.activities as TeamActivity[]) replicaStore.insertActivity(activityFromPeer(activity))
      const epochs = new Set(replicaStore.listEpochsByTeam(officeId).map((e) => e.id))
      for (const epoch of snapshot.epochs as TeamEpoch[]) {
        if (epochs.has(epoch.id)) continue
        replicaStore.upsertEpoch(epoch)
        added++
      }
    })
    if (added > 0) onReplicaApplied({ entries: [], snapshot: true })
    return added
  }

  function requireSnapshotFor(node: NodeId, floor: number): void {
    const prev = snapshotRepairs.get(node)
    snapshotRepairs.set(node, prev === undefined ? floor : Math.min(prev, floor))
  }

  // ── Catch-up ──

  function buildCatchup(lastAckedSeq: number, requester?: NodeId): CatchupResult {
    if (requester !== undefined) {
      const repairAbove = snapshotRepairs.get(requester)
      const head = peerLogHeads.get(requester)
      peerLogHeads.delete(requester)
      const reason =
        repairAbove !== undefined && lastAckedSeq > repairAbove
          ? `log-differs-above=${repairAbove}`
          : head !== undefined && lastAckedSeq < head
            ? `holds-own-log-to=${head}`
            : null
      if (reason) {
        snapshotRepairs.delete(requester)
        console.log(`${LOG_TAG} serving a snapshot office=${officeId} peer=${requester} reason=${reason} peerSeq=${lastAckedSeq}`)
        // The peer skips this log's entries from the lower of the two points;
        // their findings and record must ride the snapshot, which otherwise
        // carries only the task epochs' findings and the open epochs' record.
        return { mode: 'snapshot', snapshot: buildSnapshot(Math.min(lastAckedSeq, repairAbove ?? lastAckedSeq)) }
      }
    }
    const minSeq = authorityStore.getMinSeq(officeId)
    // Gap predates the retained log (or the log was pruned) → full snapshot.
    if (minSeq > 0 && lastAckedSeq < minSeq - 1) {
      return { mode: 'snapshot', snapshot: buildSnapshot() }
    }
    const entries = authorityStore.listLogAfter(officeId, lastAckedSeq, REPLICATION_CATCHUP_BATCH)
    return { mode: 'incremental', entries }
  }

  /** `rowsAbove`: also carry the findings and record written in the log above that seq. */
  function buildSnapshot(rowsAbove?: number): ReplicationSnapshot {
    const tasks = replicaStore.listTasksByTeam(officeId)
    const open = replicaStore.listOpenEpochs(officeId)
    const activities = open.flatMap(epoch => replicaStore.listRecentActivityByEpoch(officeId, epoch.id, SNAPSHOT_EPOCH_ACTIVITY_LIMIT))
    activities.push(...replicaStore.listTurnReceipts(officeId, open.map(epoch => epoch.id)))
    // Findings are per-epoch; gather across the office's tasks' epochs. The replica
    // mirrors the authority, so a per-team aggregation reconstructs the board.
    const epochs = new Set(tasks.map((t) => t.epochId))
    if (rowsAbove !== undefined) {
      const activityIds = new Set(activities.map((a) => a.id))
      for (const entry of listLogAbove(rowsAbove)) {
        const row = entry.payload as { id?: unknown; epochId?: unknown }
        // A receiver prunes its findings to the snapshot's within every epoch the
        // snapshot covers, so an epoch is carried whole or not at all.
        if (entry.op === 'post_finding' && typeof row.epochId === 'string') epochs.add(row.epochId)
        if (entry.op === 'post_activity' && typeof row.id === 'string' && !activityIds.has(row.id)) {
          activityIds.add(row.id)
          activities.push(entry.payload as unknown as TeamActivity)
        }
      }
    }
    const findings: BlackboardFinding[] = []
    for (const epochId of epochs) {
      findings.push(...replicaStore.listFindingsByEpoch(officeId, epochId))
    }
    const members = replicaStore.listMembersByTeam(officeId)
    const roster: RosterEntry[] = members.map((m) => ({
      appId: m.appId,
      memberName: m.memberName,
      role: m.role,
      isLead: m.isLead,
      ownerNodeId: m.ownerNodeId ?? SELF_NODE_ID,
    }))
    return {
      tasks,
      findings,
      epochs: replicaStore.listEpochsByTeam(officeId),
      checks: replicaStore.listChecksByTeam(officeId),
      activities,
      roster,
      appliedSeq: getAppliedSeq(),
      term: getTerm(),
    }
  }

  // ── Catch-up transport (standby ⇄ authority) ──

  /** STANDBY: ask the authority to replay the run above our applied water mark. */
  function requestCatchup(authority: NodeId): void {
    if (catchupInFlight && outstandingCatchupPeer === authority) return
    if (catchupInFlight) {
      console.log(`${LOG_TAG} replacing catch-up peer office=${officeId} from=${outstandingCatchupPeer} to=${authority}`)
    }
    catchupInFlight = true
    const frame: CatchupRequestFrame = {
      kind: 'catchup-request',
      officeId,
      fromNode: selfNodeId,
      lastAckedSeq: replicaAppliedSeq,
      fid: randomUUID(),
    }
    outstandingCatchupFid = frame.fid
    outstandingCatchupPeer = authority
    if (catchupPagesInRun === 0) {
      console.log(`${LOG_TAG} requesting catch-up office=${officeId} from=${replicaAppliedSeq}`)
    }
    // Clear the in-flight latch after a bounded window so a lost response re-asks.
    if (catchupTimer) clearTimeout(catchupTimer)
    catchupTimer = setTimeout(() => {
      catchupInFlight = false
      outstandingCatchupFid = null
      outstandingCatchupPeer = null
      catchupTimer = null
      console.warn(`${LOG_TAG} catch-up timed out office=${officeId} peer=${authority}`)
      deps.onCatchupTimeout?.(authority)
    }, REPLICATION_ACK_TIMEOUT_MS * 2)
    if (typeof catchupTimer.unref === 'function') catchupTimer.unref()
    send(authority, frame)
  }

  /** AUTHORITY: serve a standby's catch-up request from the durable log/snapshot. */
  function handleCatchupRequest(from: NodeId, frame: CatchupRequestFrame): void {
    if (frame.officeId !== officeId) return
    if (deps.deferCatchup?.(from, () => answerCatchup(from, frame))) return
    answerCatchup(from, frame)
  }

  function answerCatchup(from: NodeId, frame: CatchupRequestFrame): void {
    const result = buildCatchup(frame.lastAckedSeq, from)
    const response: CatchupResponseFrame =
      result.mode === 'incremental'
        ? {
            kind: 'catchup-response',
            officeId,
            fromNode: selfNodeId,
            term: getTerm(),
            reFid: frame.fid,
            mode: 'incremental',
            entries: result.entries.map((e) => ({
              seq: e.seq,
              term: e.term,
              op: e.op,
              payload: payloadForPeer(e.op, e.payload),
              ...(e.taskId !== null ? { taskId: e.taskId } : {}),
              fid: e.fid,
            })),
            // The responder's committed water mark: a freshness-vetoed
            // candidate must raise its COMMITTED seq (the claim's baseSeq), not
            // just its applied seq, or the re-claim is vetoed again.
            committedSeq: getCommittedSeq(),
            fid: randomUUID(),
          }
        : {
            kind: 'catchup-response',
            officeId,
            fromNode: selfNodeId,
            term: getTerm(),
            reFid: frame.fid,
            mode: 'snapshot',
            snapshot: { ...result.snapshot, activities: result.snapshot.activities.map(activityForPeer) },
            committedSeq: getCommittedSeq(),
            fid: randomUUID(),
          }
    send(from, response)
  }

  /** STANDBY: apply a catch-up reply — replay entries in order, or a snapshot. */
  function handleCatchupResponse(from: NodeId, frame: CatchupResponseFrame): void {
    if (frame.officeId !== officeId) return
    if (frame.term < getTerm() || frame.reFid !== outstandingCatchupFid || from !== outstandingCatchupPeer) {
      console.warn(`${LOG_TAG} catch-up response ignored office=${officeId} peer=${from} term=${frame.term} reason=${frame.term < getTerm() ? 'stale-term' : 'not-requested'}`)
      return
    }
    outstandingCatchupFid = null
    outstandingCatchupPeer = null
    catchupInFlight = false
    if (catchupTimer) {
      clearTimeout(catchupTimer)
      catchupTimer = null
    }

    const entries = frame.mode === 'snapshot' ? [] : frame.entries ?? []
    const appliedBefore = replicaAppliedSeq
    if (frame.mode === 'snapshot' && frame.snapshot) {
      authorityStore.transaction(() => applySnapshot(frame.snapshot!))
      onReplicaApplied({ entries: [], snapshot: true })
    } else {
      applyCatchupPage(from, entries, frame.committedSeq)
    }
    // Adopt the responder's committed water mark, capped at what we actually
    // applied. This is what lets a freshness-vetoed candidate re-claim with a
    // baseSeq that passes the voter's STALE_LOG check.
    setCommittedSeq(Math.min(frame.committedSeq, getAppliedSeq()))
    // A full page that moved us forward means the responder may hold more: ask
    // for the next page now instead of waiting for a live frame to expose the
    // remaining gap. A page that advanced nothing must not re-ask the same range.
    if (entries.length >= REPLICATION_CATCHUP_BATCH && replicaAppliedSeq > appliedBefore) {
      requestCatchup(from)
    } else {
      if (catchupPagesInRun > 0) {
        console.log(`${LOG_TAG} catch-up done office=${officeId} appliedSeq=${replicaAppliedSeq} pages=${catchupPagesInRun}`)
        catchupPagesInRun = 0
      }
      const lastSeq = entries.at(-1)?.seq ?? 0
      if (!catchupInFlight && getAppliedSeq() >= Math.max(frame.committedSeq, lastSeq)) {
        deps.onCatchupComplete?.(from, frame.term)
      }
    }
  }

  /**
   * Apply one incremental catch-up page through the normal per-entry path (dedup +
   * gap guard) in ONE transaction, then answer with a single cumulative ack and
   * one applied notification. Entries are contiguous above lastAckedSeq, so they
   * fill the hole. From a responder that is not the believed authority, entries
   * past its committed seq are taken only from the current term onward.
   */
  function applyCatchupPage(
    from: NodeId,
    entries: NonNullable<CatchupResponseFrame['entries']>,
    committedSeq: number
  ): void {
    if (entries.length === 0) return
    counters.catchupPages++
    catchupPagesInRun++
    const trustsTail = from === deps.getAuthorityNodeId()
    const rows: ReplicaAppliedEntry[] = []
    let ackFrame: BlackboardReplicateFrame | null = null
    let needCatchup = false
    authorityStore.transaction(() => {
      for (const e of entries) {
        // Past a non-authority responder's committed seq, an entry from a term older
        // than ours is a deposed authority's tail that may never have committed.
        if (!trustsTail && e.seq > committedSeq && e.term < getTerm()) break
        const replicate: BlackboardReplicateFrame = {
          kind: 'blackboard-replicate',
          officeId,
          fromNode: from,
          term: e.term,
          seq: e.seq,
          op: e.op,
          payload: e.payload,
          ...(e.taskId !== undefined ? { taskId: e.taskId } : {}),
          fid: e.fid,
        }
        let outcome: ApplyOutcome
        try {
          outcome = applyReplicated(replicate, true)
        } catch (err) {
          // The rest of the page is dropped; the entries before it commit, and the
          // unadvanced seq is asked for again on the next gap.
          console.warn(`${LOG_TAG} catch-up apply failed office=${officeId} seq=${e.seq} op=${e.op}:`, err)
          break
        }
        if (outcome.ack) ackFrame = replicate
        if (outcome.catchup) needCatchup = true
        if (outcome.row) rows.push(outcome.row)
      }
    })
    if (ackFrame) sendAck(from, ackFrame)
    if (needCatchup) requestCatchup(from)
    if (rows.length > 0) onReplicaApplied({ entries: rows, snapshot: false })
    maybeReportState()
  }

  /** Insert a finding, treating a duplicate id as a no-op (findings are immutable). */
  function insertFindingIdempotent(finding: BlackboardFinding): void {
    try {
      replicaStore.insertFinding(finding)
    } catch (err) {
      // The identical immutable row is already present — keep it. A non-duplicate
      // store failure is a real error and must propagate.
      if (!isDuplicateRowError(err)) throw err
    }
  }

  /** Overwrite (or insert) a replica task to match the authority snapshot's row. */
  function upsertReplicaTask(task: BlackboardTask): void {
    if (replicaStore.getTaskById(task.id)) {
      // Mutable fields only; a task's identity fields (title/epoch/parent/created)
      // are immutable and identical for the same id.
      replicaStore.updateTask(
        task.id,
        { status: task.status, assigneeAppId: task.assigneeAppId, resultRef: task.resultRef, note: task.note },
        task.updatedAt
      )
    } else {
      replicaStore.insertTask(task)
    }
  }

  /**
   * STANDBY: reconcile the replica to a full authority snapshot (the gap predated
   * the retained log). This is a true replace, not a best-effort merge: a standby
   * that held a stale/extra row — e.g. a rejected optimistic write, or a task the
   * authority deleted during the gap — must converge exactly to authority truth,
   * or the board diverges forever (insert-only kept the stale row). Scope is
   * bounded by what the snapshot actually carries: tasks are the COMPLETE team set
   * (safe to prune to it), while findings are gathered per task-epoch, so findings
   * are reconciled ONLY within epochs the snapshot covers — an epoch outside that
   * set is left untouched rather than wrongly emptied.
   */
  function applySnapshot(snapshot: NonNullable<CatchupResponseFrame['snapshot']>): void {
    const snapTasks = snapshot.tasks as BlackboardTask[]
    const snapFindings = snapshot.findings as BlackboardFinding[]

    // Tasks: prune local rows the snapshot omits, then upsert each snapshot row.
    const wantTaskIds = new Set(snapTasks.map((t) => t.id))
    for (const local of replicaStore.listTasksByTeam(officeId)) {
      if (!wantTaskIds.has(local.id)) replicaStore.deleteTask(local.id)
    }
    for (const task of snapTasks) upsertReplicaTask(task)

    // Findings (immutable, append-only): prune extras only within covered epochs.
    const coveredEpochs = new Set<string>()
    for (const t of snapTasks) coveredEpochs.add(t.epochId)
    for (const f of snapFindings) coveredEpochs.add(f.epochId)
    const wantFindingIds = new Set(snapFindings.map((f) => f.id))
    for (const epochId of coveredEpochs) {
      for (const local of replicaStore.listFindingsByEpoch(officeId, epochId)) {
        if (!wantFindingIds.has(local.id)) replicaStore.deleteFinding(local.id)
      }
    }
    for (const finding of snapFindings) insertFindingIdempotent(finding)

    // Acts are immutable and the snapshot carries only the open epochs' recent
    // record, so they are added, never pruned (a rejected optimistic act is
    // rolled back by its author's own shadow-write backstop).
    for (const activity of snapshot.activities as TeamActivity[]) replicaStore.insertActivity(activityFromPeer(activity))

    // Epochs and checks converge by idempotent upsert, the way their log entries
    // would have applied them.
    for (const epoch of snapshot.epochs as TeamEpoch[]) replicaStore.upsertEpoch(epoch)
    for (const check of snapshot.checks as TeamCheck[]) {
      deps.applyOfficeState?.('check_upsert', check as unknown as Record<string, unknown>)
    }

    replicaAppliedSeq = Math.max(replicaAppliedSeq, snapshot.appliedSeq)
    console.log(`${LOG_TAG} applied snapshot office=${officeId} appliedSeq=${replicaAppliedSeq}`)
  }

  // ── Dispatch ──

  function handleM2Frame(from: NodeId, frame: M2Frame): void {
    switch (frame.kind) {
      case 'blackboard-replicate':
        handleReplicate(from, frame)
        break
      case 'ack':
        handleAck(from, frame)
        break
      case 'blackboard-write':
        handleBlackboardWrite(from, frame)
        break
      case 'catchup-request':
        handleCatchupRequest(from, frame)
        break
      case 'catchup-response':
        handleCatchupResponse(from, frame)
        break
      default:
        // Other M2 frames (authority/artifact) belong to other modules.
        break
    }
  }

  return {
    captureLocalWrite,
    replicateRoster,
    handleReplicate,
    handleAck,
    handleBlackboardWrite,
    adoptTenureLog,
    appendMissingEntries,
    mergeSnapshotRows,
    getPeerAckedSeq: (node) => ackedSeqByNode.get(node),
    requireSnapshotFor,
    notePeerLogHead: (node, head) => peerLogHeads.set(node, head),
    buildCatchup,
    requestCatchupFrom: (peer) => requestCatchup(peer),
    cancelCatchup: () => {
      if (catchupTimer) clearTimeout(catchupTimer)
      catchupTimer = null
      catchupInFlight = false
      outstandingCatchupFid = null
      outstandingCatchupPeer = null
    },
    handleM2Frame,
    getAppliedSeq,
  }
}
