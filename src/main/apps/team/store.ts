/**
 * apps/team -- SQLite Store
 *
 * Low-level CRUD for the Digital Team tables: teams, team_members, team_edges,
 * blackboard_tasks, blackboard_findings, team_activity, team_epochs,
 * team_checks, team_triggers.
 *
 * All methods are synchronous (better-sqlite3). The store handles the mapping
 * between flat SQLite rows and the frozen domain types and enforces no business
 * rules — that is the future service layer's responsibility.
 *
 * Concurrency: every write targets a single primary key (teams/tasks/epochs by
 * id, members/edges by composite key) and findings are append-only, so no
 * in-process locking is needed.
 */

import type Database from 'better-sqlite3'
import { Emitter } from '../../platform/event'
import { organizedTeamEpochIds, organizedTeamRows } from '../../services/conversation-organization/queries'
import { dirname, join } from 'path'
import { ownerNaming, type OwnerNaming } from '../../services/analytics/reporting-names'
import { bindMemberName, bindTeamName } from './reporting-name'
import { workItemFromRow, applyWorkItem, updateWorkItem, supersededManualEnd } from './work-items'
import { createRetainedDuties, type RetainedDuties } from './retained-duties'
import { createRecipientFences, type RecipientFences } from './recipient-fences'
import { createCollaborationRequests, type CollaborationRequests } from './collaboration-requests'
import { createCollaborationSourceBindings, type CollaborationSourceBindings } from './source-bindings'
import { createTeamParticipants, type TeamParticipants } from './participants'
import { getWorkMember, findWorkMember, listWorkMembers } from './work-members'
import type { TeamOutputFilter, TeamWorkItem } from '../../../shared/apps/team-types'
import type { DirectoryMembership } from '../../../shared/apps/people-directory'
import type {
  Team,
  TeamMember,
  TeamEdge,
  BlackboardTask,
  BlackboardFinding,
  TeamEpoch,
  TeamStatus,
  TaskStatus,
  EpochEndReason,
  EpochOutcome,
  TeamRow,
  TeamMemberRow,
  TeamEdgeRow,
  BlackboardTaskRow,
  BlackboardFindingRow,
  TeamActivityRow,
  TeamToolAuditRow,
  TeamEpochRow,
  TeamTriggerRow,
  TeamCheckRow,
  TeamFieldUpdate,
  MemberFieldUpdate,
  TaskPatch,
  TeamStore as ITeamStore,
  NativeTaskScope,
  NativeTaskParticipation,
} from './types'
import type { TeamActivity, TeamCheck, TeamDelegatedPolicy, TeamRequestOrigin, TeamToolAudit } from '../../../shared/apps/team-types'
import type {
  TeamTrigger,
  TeamRunTriggerType,
  JoinedOfficeSnapshot,
  TeamMemberRuntimeStatus,
  RosterBusyEntry,
} from '../../../shared/apps/team-types'
import { SELF_NODE_ID, isImTeamConversation, isReadonlyCollaboration } from '../../../shared/apps/team-types'
import { EXECUTION_RECOVERY_PREFIX, FAILURE_IGNORE_PREFIX } from '../../../shared/apps/team-failures'
import { capabilityPolicyFromPreset } from '../../../shared/apps/capability-policy'

/**
 * What a member of this node holds when it first appears in an office hosted
 * elsewhere, until its owner's answer from the join screen is written: the
 * read-only answer any member added to a team reaching another computer starts
 * from. Unset would grant a request from another computer everything.
 */
const JOINED_MEMBER_POLICY_JSON = JSON.stringify(capabilityPolicyFromPreset('read_only'))

const RETAINED_DUTIES_FILE = 'team-retained-duties.json'

const nativeTeam = `team.ephemeral = 0
  AND ((team.host_node_id IS NULL AND team.owning_space_id = @spaceId)
    OR (team.host_node_id IS NOT NULL AND EXISTS (
      SELECT 1 FROM team_members member WHERE member.team_id = team.id
        AND (member.origin != 'remote' OR member.owner_node_id = 'SELF')
        AND member.app_id IN (SELECT value FROM json_each(@appIds))
    )))`
const homeTask = `(candidate.lifecycle = 'conversation' AND candidate.chat_key GLOB 'native:*') OR (candidate.lifecycle = 'run' AND candidate.first_human_turn_at IS NOT NULL)`

// Match the partial index and parseTeamChatKey, without treating an unknown namespace as IM.
const sidebarSources = `((candidate.lifecycle = 'run' AND candidate.trigger_type = 'schedule') OR
  (candidate.lifecycle = 'conversation' AND candidate.chat_key NOT GLOB 'native:*'
    AND candidate.chat_key NOT GLOB 'direct:*' AND candidate.chat_key NOT GLOB 'space:*'))
  AND (candidate.lifecycle = 'run' OR (instr(candidate.chat_key, ':') > 1 AND (
    substr(candidate.chat_key, instr(candidate.chat_key, ':') + 1) GLOB 'group:?*' OR
    substr(candidate.chat_key, instr(candidate.chat_key, ':') + 1) GLOB 'direct:?*')))`
const waitingTasks = `SELECT DISTINCT member.team_id, json_extract(p.value, '$.epochId') AS epoch_id
  FROM json_each(@pending) p CROSS JOIN team_members member
    ON member.team_id = json_extract(p.value, '$.teamId') AND member.app_id = json_extract(p.value, '$.appId')`
const visibleTask = `${nativeTeam} AND (${homeTask} OR (${sidebarSources}) OR (candidate.lifecycle = 'run' AND waiting.epoch_id IS NOT NULL))`
const sidebarStates = ['waiting', 'error', 'completed-unseen', 'generating', 'waiting-others', 'idle'] as const

const ignoreRecord = `kind = 'decision' AND status IS NULL AND ref_id IS NOT NULL
  AND (correlation_id IS ('${FAILURE_IGNORE_PREFIX}' || ref_id) OR correlation_id IS ('${EXECUTION_RECOVERY_PREFIX}' || ref_id))`

// Keep control records out of counts and history, before applying LIMIT.
const visibleActivity = `kind NOT IN ('turn_recovered', 'turn_end') AND NOT (${ignoreRecord})
  AND NOT (kind = 'reply' AND status IS 'ok' AND (ref_id IS 'turn-closing' OR body IS NOT NULL))`

const failedMember = `CASE WHEN a.kind = 'reply' THEN a.actor_app_id
  WHEN a.status = 'undelivered' THEN NULLIF(a.target_app_id, '') END`
const failureTarget = `a.status IN ('undelivered', 'error', 'timeout') AND (${failedMember}) IS NOT NULL`
// The decision points at the failure, not the click time: a concurrent retry can fail before the click arrives.
const ignoredFailure = `COALESCE((
  SELECT CASE WHEN d.correlation_id = '${EXECUTION_RECOVERY_PREFIX}' || d.ref_id THEN 2 ELSE 1 END
  FROM team_activity d JOIN team_activity f ON f.id = d.ref_id
  WHERE d.team_id = a.team_id AND d.epoch_id = a.epoch_id AND d.kind = 'decision' AND d.status IS NULL
    AND d.actor_app_id = (${failedMember})
    AND (d.correlation_id = '${FAILURE_IGNORE_PREFIX}' || d.ref_id OR (
      d.correlation_id = '${EXECUTION_RECOVERY_PREFIX}' || d.ref_id
      AND a.status IN ('error', 'timeout') AND f.status IN ('error', 'timeout')
    ))
    AND f.team_id = a.team_id AND f.epoch_id = a.epoch_id AND f.status IN ('undelivered', 'error', 'timeout')
    AND d.actor_app_id = CASE WHEN f.kind = 'reply' THEN f.actor_app_id WHEN f.status = 'undelivered' THEN f.target_app_id END
    AND (f.id = a.id OR f.created_at > a.created_at)
  LIMIT 1
), 0)`
const activityProjection = `a.*, CASE WHEN ${failureTarget} THEN ${ignoredFailure} END AS failure_ignored`
const openFailure = `${failureTarget} AND NOT ${ignoredFailure}
  AND NOT EXISTS (
    SELECT 1 FROM team_activity receipt INDEXED BY idx_activity_correlation
    WHERE a.status = 'undelivered' AND a.correlation_id <> '' AND a.created_at > 0
      AND receipt.correlation_id = a.correlation_id AND receipt.team_id = a.team_id AND receipt.epoch_id = a.epoch_id
      AND receipt.actor_app_id = (${failedMember}) AND receipt.target_app_id <> ''
      AND receipt.target_app_id = CASE WHEN a.kind = 'reply' THEN a.target_app_id ELSE a.actor_app_id END
      AND receipt.created_at > a.created_at AND receipt.kind = 'reply' AND receipt.status = 'ok'
      AND receipt.body IS NULL AND receipt.ref_id IS NOT 'turn-closing'
  )`

// ── Row <-> Domain Mapping ──

function rowToTeam(row: TeamRow): Team {
  const team: Team = {
    id: row.id,
    name: row.name,
    owningSpaceId: row.owning_space_id,
    goal: row.goal,
    leadAppId: row.lead_app_id,
    memberSourcing: row.member_sourcing as Team['memberSourcing'],
    collabMode: row.collab_mode as Team['collabMode'],
    escalationRouting: row.escalation_routing as Team['escalationRouting'],
    status: row.status as TeamStatus,
    currentEpochId: row.current_epoch_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    hostNodeId: row.host_node_id ?? null,
    ephemeral: row.ephemeral === 1,
    coordinatorConversationId: row.coordinator_conversation_id ?? null,
    ...(row.saved_team_id ? { savedTeamId: row.saved_team_id } : {}),
  }
  if (row.owner_named === 1) bindTeamName(team)
  return team
}

function rowToMember(row: TeamMemberRow): TeamMember {
  const member: TeamMember = {
    teamId: row.team_id,
    appId: row.app_id,
    memberName: row.member_name,
    role: row.role,
    isLead: row.is_lead === 1,
    aiProvisioned: row.ai_provisioned === 1,
    isSystemCoordinator: row.is_system_coordinator === 1,
    addedAt: row.added_at,
    ownerNodeId: row.owner_node_id,
    origin: row.origin as 'local' | 'remote',
    memberIdentity: row.member_identity,
    scopeJson: row.scope_json ?? null,
    ownerDisplayName: row.owner_display_name ?? null,
    duty: row.duty ?? null,
    delegatedPolicy: parsePolicy(row.delegated_policy_json),
    acceptsChecks: row.accepts_checks !== 0,
    awaitingDecision: row.awaiting_decision === 1,
  }
  if (row.owner_named === 1) bindMemberName(member)
  return member
}

function rowToToolAudit(row: TeamToolAuditRow): TeamToolAudit {
  return {
    id: row.id,
    teamId: row.team_id,
    epochId: row.epoch_id,
    appId: row.app_id,
    actorAppId: row.actor_app_id ?? null,
    external: row.external === 1,
    toolName: row.tool_name,
    detail: row.detail,
    decision: row.decision as TeamToolAudit['decision'],
    reason: row.reason ?? null,
    createdAt: row.created_at,
  }
}

/** A policy that fails to parse is treated as unset — never as a lockout. */
function parsePolicy(json: string | null): TeamDelegatedPolicy | null {
  if (!json) return null
  try {
    return JSON.parse(json) as TeamDelegatedPolicy
  } catch {
    return null
  }
}

/**
 * `team_checks.external` holds a check's origin without a column of its own:
 * 1 stays what every older build reads as "from outside" (and is what they
 * wrote for any outside origin), so it carries the strictest kind — as does any
 * code a later build wrote that this one does not know.
 */
const CHECK_ORIGIN_BY_CODE: Readonly<Record<number, TeamRequestOrigin>> = { 1: 'guest', 2: 'colleague' }
const CHECK_ORIGIN_CODE: Readonly<Record<TeamRequestOrigin, number>> = { guest: 1, colleague: 2 }

function rowToCheck(row: TeamCheckRow): TeamCheck {
  const origin = row.external ? CHECK_ORIGIN_BY_CODE[row.external] ?? 'guest' : undefined
  return {
    id: row.id,
    teamId: row.team_id,
    epochId: row.epoch_id,
    targetAppId: row.target_app_id,
    createdByAppId: row.created_by_app_id,
    instruction: row.instruction,
    ...(origin ? { origin } : {}),
    schedule: JSON.parse(row.schedule_json) as TeamCheck['schedule'],
    runCount: row.run_count,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastRunAt: row.last_run_at,
  }
}

function rowToEdge(row: TeamEdgeRow): TeamEdge {
  return {
    teamId: row.team_id,
    fromAppId: row.from_app_id,
    toAppId: row.to_app_id,
    sync: row.sync === 1,
  }
}

function rowToTask(row: BlackboardTaskRow): BlackboardTask {
  return {
    id: row.id,
    teamId: row.team_id,
    epochId: row.epoch_id,
    title: row.title,
    assigneeAppId: row.assignee_app_id,
    status: row.status as TaskStatus,
    resultRef: row.result_ref,
    note: row.note,
    parentId: row.parent_id,
    createdByAppId: row.created_by_app_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function rowToFinding(row: BlackboardFindingRow): BlackboardFinding {
  return {
    id: row.id,
    teamId: row.team_id,
    epochId: row.epoch_id,
    authorAppId: row.author_app_id,
    body: row.body,
    ref: row.ref,
    createdAt: row.created_at,
  }
}

function rowToActivity(row: TeamActivityRow): TeamActivity {
  return {
    ...(row.failure_ignored === 2 ? { executionRecovered: true } : row.failure_ignored ? { failureIgnored: true } : {}),
    id: row.id,
    teamId: row.team_id,
    epochId: row.epoch_id,
    kind: row.kind as TeamActivity['kind'],
    actorAppId: row.actor_app_id,
    targetAppId: row.target_app_id,
    subject: row.subject,
    body: row.body,
    refId: row.ref_id,
    correlationId: row.correlation_id,
    status: (row.status as TeamActivity['status']) ?? null,
    createdAt: row.created_at,
  }
}

function rowToEpoch(row: TeamEpochRow): TeamEpoch {
  return {
    id: row.id,
    teamId: row.team_id,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    endReason: (row.end_reason as EpochEndReason | null) ?? null,
    summary: row.summary,
    lifecycle: (row.lifecycle as TeamEpoch['lifecycle'] | undefined) ?? 'run',
    chatKey: row.chat_key ?? null,
    title: row.title ?? null,
    outcome: (row.outcome as TeamEpoch['outcome'] | undefined) ?? null,
    triggerType: (row.trigger_type as TeamEpoch['triggerType'] | undefined) ?? 'manual',
    lastActivityAt: row.last_activity_at ?? row.started_at,
    firstHumanTurnAt: row.first_human_turn_at ?? null,
  }
}

function rowToTrigger(row: TeamTriggerRow): TeamTrigger {
  let config: TeamTrigger['config']
  try {
    config = JSON.parse(row.config_json) as TeamTrigger['config']
  } catch {
    config = {}
  }
  return {
    id: row.id,
    teamId: row.team_id,
    sourceType: row.source_type as TeamTrigger['sourceType'],
    config,
    enabled: row.enabled === 1,
    createdAt: row.created_at,
  }
}

const joinedOfficePurged = new Emitter<string>()
export const onJoinedOfficePurged = joinedOfficePurged.event

/**
 * Prepared-statement-based store for the Digital Team tables.
 *
 * Statements are prepared once at construction. The store keeps no in-memory
 * data beyond the prepared statements.
 */
export class TeamStore implements ITeamStore {
  // teams
  private readonly stmtInsertTeam: Database.Statement
  private readonly stmtGetTeamById: Database.Statement
  private readonly stmtListTeams: Database.Statement
  private readonly stmtListTeamsBySpace: Database.Statement
  private readonly stmtUpdateTeamStatus: Database.Statement
  private readonly stmtUpdateTeamLeadAppId: Database.Statement
  private readonly stmtUpdateTeamCurrentEpoch: Database.Statement
  private readonly stmtDeleteTeam: Database.Statement
  private readonly stmtBumpRosterRevision: Database.Statement
  private readonly stmtGetRosterRevision: Database.Statement
  // team_members
  private readonly stmtAddMember: Database.Statement
  private readonly stmtSetMemberScope: Database.Statement
  private readonly stmtRemoveMember: Database.Statement
  private readonly stmtListMembersByTeam: Database.Statement
  private readonly stmtGetMemberByName: Database.Statement
  private readonly stmtGetMember: Database.Statement
  private readonly stmtListMembersByAppId: Database.Statement
  private stmtListDirectoryMembershipsByAppIds?: Database.Statement
  private readonly stmtSetMemberLead: Database.Statement
  // team_checks
  private readonly stmtUpsertCheck: Database.Statement
  private readonly stmtGetCheckById: Database.Statement
  private readonly stmtDeleteCheck: Database.Statement
  private readonly stmtListChecksByEpoch: Database.Statement
  private readonly stmtListChecksByTeam: Database.Statement
  private readonly stmtListAllChecks: Database.Statement
  // team_edges
  private readonly stmtDeleteEdgesForTeam: Database.Statement
  private readonly stmtInsertEdge: Database.Statement
  private readonly stmtListEdgesByTeam: Database.Statement
  private readonly stmtGetEdge: Database.Statement
  // blackboard_tasks
  private readonly stmtInsertTask: Database.Statement
  private readonly stmtGetTaskById: Database.Statement
  private readonly stmtListTasksByEpoch: Database.Statement
  private readonly stmtListTasksByTeam: Database.Statement
  // blackboard_findings
  private readonly stmtInsertFinding: Database.Statement
  private readonly stmtListFindingsByEpoch: Database.Statement
  // team_activity
  private readonly stmtInsertActivity: Database.Statement
  private readonly stmtDeleteActivity: Database.Statement
  private stmtOpenExecutionFailure?: Database.Statement
  private readonly stmtListActivityByEpoch: Database.Statement
  private readonly stmtListActivityByEpochSince: Database.Statement
  private readonly stmtListRecentActivityByEpoch: Database.Statement
  private readonly stmtListActivityByTeam: Database.Statement
  private readonly stmtCountActivityByEpoch: Database.Statement
  // team_tool_audit
  private readonly stmtInsertToolAudit: Database.Statement
  private readonly stmtListToolAuditByTeam: Database.Statement
  private readonly stmtListToolAuditByApp: Database.Statement
  private readonly stmtPruneToolAudit: Database.Statement
  // team_epochs
  private readonly stmtInsertEpoch: Database.Statement
  private readonly stmtGetEpochById: Database.Statement
  private stmtTaskTitles?: Database.Statement
  private readonly stmtEndEpoch: Database.Statement
  private readonly stmtTouchEpoch: Database.Statement
  private readonly stmtMarkRunHumanTurn: Database.Statement
  private readonly stmtReopenEpoch: Database.Statement
  private readonly stmtListEpochsByTeam: Database.Statement
  private readonly stmtGetCurrentEpochForTeam: Database.Statement
  private readonly stmtGetOpenConversationEpoch: Database.Statement
  private readonly stmtListOpenConversationEpochs: Database.Statement
  private readonly stmtListOpenEpochs: Database.Statement
  private readonly stmtRenameEpoch: Database.Statement
  // team_triggers
  private readonly stmtInsertTrigger: Database.Statement
  private readonly stmtDeleteTrigger: Database.Statement
  private readonly stmtDeleteTriggersByTeam: Database.Statement
  private readonly stmtGetTriggerById: Database.Statement
  private readonly stmtListTriggersByTeam: Database.Statement
  private readonly stmtListAllEnabledTriggers: Database.Statement

  /**
   * Transient per-office runtime status projection from the last materialized
   * roster snapshot of a joined office: officeId → (appId → {status, taskTitle}).
   * Run-state is a live projection, not a persisted column, so it lives in memory
   * and the joiner's status board overlays it. Replaced wholesale per snapshot.
   */
  private readonly joinedMemberRuntime = new Map<
    string,
    Map<string, { status: TeamMemberRuntimeStatus; taskTitle?: string; busy?: RosterBusyEntry[] }>
  >()

  /** Duties of members that left a joined office, kept beside the database file. */
  private readonly disposalHolds = new Map<string, number>()
  private readonly participantRuntime = new Map<string, Map<string, { epochId?: string; status: TeamMemberRuntimeStatus; busy?: RosterBusyEntry[] }>>()
  private readonly retainedDuties: RetainedDuties
  private requestStore?: CollaborationRequests
  get requests(): CollaborationRequests { return this.requestStore ??= createCollaborationRequests(this.db) }
  private recipientFenceStore?: RecipientFences
  get recipientFences(): RecipientFences { return this.recipientFenceStore ??= createRecipientFences(this.db) }
  private sourceBindingStore?: CollaborationSourceBindings
  get sourceBindings(): CollaborationSourceBindings { return this.sourceBindingStore ??= createCollaborationSourceBindings(this.db) }
  private onWorkRemoved?: (teamId: string, epochId?: string) => void
  /** Runs inside the deletion transaction; failures must roll back the removal. */
  setWorkRemovedHandler(handler: (teamId: string, epochId?: string) => void): void { this.onWorkRemoved = handler }
  private participantIdentityLookup?: (id: string) => boolean
  setParticipantIdentityLookup(lookup: (id: string) => boolean): void { this.participantIdentityLookup = lookup }
  private participantStore?: TeamParticipants

  get participants(): TeamParticipants {
    return this.participantStore ??= createTeamParticipants(this.db, id => this.participantIdentityLookup?.(id) ?? false)
  }
  /** Per team: a renamed member's former names → its appId, so in-flight addressing still lands. */
  private readonly formerNames = new Map<string, Map<string, string>>()

  constructor(private readonly db: Database.Database) {
    this.retainedDuties = createRetainedDuties(db.memory ? null : join(dirname(db.name), RETAINED_DUTIES_FILE))

    // ── teams ─────────────────────────────────────
    this.stmtInsertTeam = db.prepare(`
      INSERT INTO teams (
        id, name, owning_space_id, goal, lead_app_id,
        member_sourcing, collab_mode, escalation_routing,
        status, current_epoch_id, created_at, updated_at, host_node_id,
        ephemeral, coordinator_conversation_id, owner_named
      ) VALUES (
        @id, @name, @owning_space_id, @goal, @lead_app_id,
        @member_sourcing, @collab_mode, @escalation_routing,
        @status, @current_epoch_id, @created_at, @updated_at, @host_node_id,
        @ephemeral, @coordinator_conversation_id, @owner_named
      )
    `)
    this.stmtGetTeamById = db.prepare(`SELECT * FROM teams WHERE id = ?`)
    this.stmtListTeams = db.prepare(`SELECT * FROM teams ORDER BY created_at DESC, id ASC`)
    this.stmtListTeamsBySpace = db.prepare(`
      SELECT * FROM teams WHERE owning_space_id = ? ORDER BY created_at DESC, id ASC
    `)
    this.stmtUpdateTeamStatus = db.prepare(`
      UPDATE teams SET status = @status, updated_at = @updated_at WHERE id = @id
    `)
    this.stmtUpdateTeamLeadAppId = db.prepare(`
      UPDATE teams SET lead_app_id = @lead_app_id, updated_at = @updated_at WHERE id = @id
    `)
    this.stmtUpdateTeamCurrentEpoch = db.prepare(`
      UPDATE teams SET current_epoch_id = @current_epoch_id, updated_at = @updated_at WHERE id = @id
    `)
    this.stmtDeleteTeam = db.prepare(`DELETE FROM teams WHERE id = ?`)
    this.stmtBumpRosterRevision = db.prepare(`
      UPDATE teams SET roster_revision = roster_revision + 1 WHERE id = ?
    `)
    this.stmtGetRosterRevision = db.prepare(`SELECT roster_revision FROM teams WHERE id = ?`)

    // ── team_members ──────────────────────────────
    this.stmtAddMember = db.prepare(`
      INSERT INTO team_members (
        team_id, app_id, member_name, role, is_lead, ai_provisioned, added_at, owner_display_name,
        owner_node_id, origin, member_identity, scope_json, duty, delegated_policy_json, accepts_checks,
        awaiting_decision, is_system_coordinator, owner_named
      ) VALUES (
        @team_id, @app_id, @member_name, @role, @is_lead, @ai_provisioned, @added_at, @owner_display_name,
        @owner_node_id, @origin, @member_identity, @scope_json, @duty, @delegated_policy_json, @accepts_checks,
        @awaiting_decision, @is_system_coordinator, @owner_named
      )
    `)
    this.stmtSetMemberScope = db.prepare(`
      UPDATE team_members SET scope_json = @scope_json WHERE team_id = @team_id AND app_id = @app_id
    `)
    this.stmtRemoveMember = db.prepare(`
      DELETE FROM team_members WHERE team_id = ? AND app_id = ?
    `)
    this.stmtListMembersByTeam = db.prepare(`
      SELECT * FROM team_members WHERE team_id = ? ORDER BY added_at ASC
    `)
    this.stmtGetMemberByName = db.prepare(`
      SELECT * FROM team_members WHERE team_id = ? AND member_name = ?
    `)
    this.stmtGetMember = db.prepare(`
      SELECT * FROM team_members WHERE team_id = ? AND app_id = ?
    `)
    this.stmtListMembersByAppId = db.prepare(`
      SELECT * FROM team_members WHERE app_id = ? ORDER BY added_at ASC
    `)
    this.stmtSetMemberLead = db.prepare(`
      UPDATE team_members SET is_lead = @is_lead WHERE team_id = @team_id AND app_id = @app_id
    `)

    // ── team_checks ───────────────────────────────
    this.stmtUpsertCheck = db.prepare(`
      INSERT INTO team_checks (
        id, team_id, epoch_id, target_app_id, created_by_app_id,
        instruction, external, schedule_json, run_count, created_at, updated_at, last_run_at
      ) VALUES (
        @id, @team_id, @epoch_id, @target_app_id, @created_by_app_id,
        @instruction, @external, @schedule_json, @run_count, @created_at, @updated_at, @last_run_at
      )
      ON CONFLICT(id) DO UPDATE SET
        epoch_id = excluded.epoch_id,
        target_app_id = excluded.target_app_id,
        created_by_app_id = excluded.created_by_app_id,
        instruction = excluded.instruction,
        external = excluded.external,
        schedule_json = excluded.schedule_json,
        run_count = excluded.run_count,
        updated_at = excluded.updated_at,
        last_run_at = excluded.last_run_at
    `)
    this.stmtGetCheckById = db.prepare(`SELECT * FROM team_checks WHERE id = ?`)
    this.stmtDeleteCheck = db.prepare(`DELETE FROM team_checks WHERE id = ?`)
    this.stmtListChecksByEpoch = db.prepare(`
      SELECT * FROM team_checks WHERE team_id = ? AND epoch_id = ? ORDER BY created_at ASC
    `)
    this.stmtListChecksByTeam = db.prepare(`
      SELECT * FROM team_checks WHERE team_id = ? ORDER BY created_at ASC
    `)
    this.stmtListAllChecks = db.prepare(`SELECT * FROM team_checks ORDER BY created_at ASC`)

    // ── team_edges ────────────────────────────────
    this.stmtDeleteEdgesForTeam = db.prepare(`DELETE FROM team_edges WHERE team_id = ?`)
    this.stmtInsertEdge = db.prepare(`
      INSERT INTO team_edges (team_id, from_app_id, to_app_id, sync)
      VALUES (@team_id, @from_app_id, @to_app_id, @sync)
    `)
    this.stmtListEdgesByTeam = db.prepare(`SELECT * FROM team_edges WHERE team_id = ?`)
    this.stmtGetEdge = db.prepare(`
      SELECT * FROM team_edges WHERE team_id = ? AND from_app_id = ? AND to_app_id = ?
    `)

    // ── blackboard_tasks ──────────────────────────
    this.stmtInsertTask = db.prepare(`
      INSERT INTO blackboard_tasks (
        id, team_id, epoch_id, title, assignee_app_id, status,
        result_ref, note, parent_id, created_by_app_id, created_at, updated_at
      ) VALUES (
        @id, @team_id, @epoch_id, @title, @assignee_app_id, @status,
        @result_ref, @note, @parent_id, @created_by_app_id, @created_at, @updated_at
      )
    `)
    this.stmtGetTaskById = db.prepare(`SELECT * FROM blackboard_tasks WHERE id = ?`)
    this.stmtListTasksByEpoch = db.prepare(`
      SELECT * FROM blackboard_tasks
      WHERE team_id = ? AND epoch_id = ?
      ORDER BY created_at ASC
    `)
    this.stmtListTasksByTeam = db.prepare(`
      SELECT * FROM blackboard_tasks WHERE team_id = ? ORDER BY created_at ASC
    `)

    // ── blackboard_findings ───────────────────────
    this.stmtInsertFinding = db.prepare(`
      INSERT INTO blackboard_findings (
        id, team_id, epoch_id, author_app_id, body, ref, created_at
      ) VALUES (
        @id, @team_id, @epoch_id, @author_app_id, @body, @ref, @created_at
      )
    `)
    this.stmtListFindingsByEpoch = db.prepare(`
      SELECT * FROM blackboard_findings
      WHERE team_id = ? AND epoch_id = ?
      ORDER BY created_at ASC, rowid ASC
    `)

    // ── team_activity ─────────────────────────────
    // OR IGNORE, not a plain insert: the same immutable row can arrive twice
    // (an author's optimistic copy echoed back by replication, or a catch-up
    // redelivery). A primary-key throw there would abort a replica apply and
    // strand the log, so a duplicate id is the no-op it logically is.
    this.stmtInsertActivity = db.prepare(`
      INSERT OR IGNORE INTO team_activity (
        id, team_id, epoch_id, kind, actor_app_id, target_app_id,
        subject, body, ref_id, correlation_id, status, created_at
      ) VALUES (
        @id, @team_id, @epoch_id, @kind, @actor_app_id, @target_app_id,
        @subject, @body, @ref_id, @correlation_id, @status, @created_at
      )
    `)
    this.stmtDeleteActivity = db.prepare(`DELETE FROM team_activity WHERE id = ?`)
    this.stmtListActivityByEpoch = db.prepare(`
      SELECT ${activityProjection} FROM team_activity a
      WHERE team_id = ? AND epoch_id = ? AND ${visibleActivity}
      ORDER BY created_at ASC, rowid ASC
    `)
    this.stmtListActivityByEpochSince = db.prepare(`
      SELECT ${activityProjection} FROM team_activity a
      WHERE team_id = ? AND epoch_id = ? AND created_at > ? AND ${visibleActivity}
      ORDER BY created_at ASC, rowid ASC
    `)
    this.stmtListRecentActivityByEpoch = db.prepare(`
      SELECT ${activityProjection} FROM team_activity a WHERE team_id = ? AND epoch_id = ? AND ${visibleActivity}
      ORDER BY created_at DESC, id DESC LIMIT ?
    `)
    this.stmtListActivityByTeam = db.prepare(`
      SELECT ${activityProjection} FROM team_activity a WHERE team_id = ? AND ${visibleActivity} ORDER BY created_at ASC, rowid ASC
    `)
    this.stmtCountActivityByEpoch = db.prepare(`
      SELECT COUNT(*) AS n FROM team_activity WHERE team_id = ? AND epoch_id = ? AND ${visibleActivity}
    `)

    // ── team_tool_audit ───────────────────────────
    this.stmtInsertToolAudit = db.prepare(`
      INSERT OR IGNORE INTO team_tool_audit (
        id, team_id, epoch_id, app_id, actor_app_id, external,
        tool_name, detail, decision, reason, created_at
      ) VALUES (
        @id, @team_id, @epoch_id, @app_id, @actor_app_id, @external,
        @tool_name, @detail, @decision, @reason, @created_at
      )
    `)
    // Newest first: this is read to answer "what has been done with my computer
    // lately", which is a question about the recent end of the list.
    this.stmtListToolAuditByTeam = db.prepare(`
      SELECT * FROM team_tool_audit
      WHERE team_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?
    `)
    this.stmtListToolAuditByApp = db.prepare(`
      SELECT * FROM team_tool_audit
      WHERE team_id = ? AND app_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?
    `)
    this.stmtPruneToolAudit = db.prepare(`
      DELETE FROM team_tool_audit WHERE created_at < ?
    `)
    // ── team_epochs ───────────────────────────────
    this.stmtInsertEpoch = db.prepare(`
      INSERT INTO team_epochs (
        id, team_id, started_at, ended_at, end_reason, summary, trigger_type, lifecycle, chat_key, title, outcome,
        last_activity_at, first_human_turn_at
      ) VALUES (
        @id, @team_id, @started_at, @ended_at, @end_reason, @summary, @trigger_type, @lifecycle, @chat_key, @title, @outcome,
        @last_activity_at, @first_human_turn_at
      )
    `)
    this.stmtGetEpochById = db.prepare(`SELECT * FROM team_epochs WHERE id = ?`)
    this.stmtEndEpoch = db.prepare(`
      UPDATE team_epochs
      SET ended_at = @ended_at, end_reason = @end_reason, summary = @summary,
          task_status = CASE WHEN @end_reason = 'ended' THEN 'completed' ELSE task_status END,
          task_updated_at = CASE WHEN @end_reason = 'ended' AND task_status IS NOT 'completed'
            THEN MAX(@ended_at, COALESCE(task_updated_at, started_at) + 1) ELSE task_updated_at END,
          outcome = COALESCE(@outcome, outcome),
          last_activity_at = MAX(COALESCE(last_activity_at, 0), @ended_at)
      WHERE id = @id
    `)
    // Monotonic: activity only moves forward, so a late-arriving stamp (a
    // replicated row, an out-of-order turn) can never pull the epoch backwards.
    this.stmtTouchEpoch = db.prepare(`
      UPDATE team_epochs
      SET last_activity_at = MAX(COALESCE(last_activity_at, 0), @at)
      WHERE id = @id
    `)
    this.stmtMarkRunHumanTurn = db.prepare(`
      UPDATE team_epochs SET first_human_turn_at = @at
      WHERE id = @id AND lifecycle = 'run' AND first_human_turn_at IS NULL
    `)
    // Reversible seal: reopen a hibernated epoch (keep summary as last snapshot).
    this.stmtReopenEpoch = db.prepare(`
      UPDATE team_epochs
      SET ended_at = NULL, end_reason = NULL
      WHERE id = ?
    `)
    this.stmtListEpochsByTeam = db.prepare(`
      SELECT * FROM team_epochs WHERE team_id = ? ORDER BY started_at DESC
    `)
    // The single active RUN epoch (the one tracked by team.currentEpochId).
    // Conversation epochs are per-chat, may be many open at once, and are looked
    // up separately via getOpenConversationEpoch — so they must not shadow this.
    this.stmtGetCurrentEpochForTeam = db.prepare(`
      SELECT * FROM team_epochs
      WHERE team_id = ? AND (ended_at IS NULL OR ${supersededManualEnd}) AND lifecycle = 'run'
      ORDER BY started_at DESC
      LIMIT 1
    `)
    // Deterministic tie-break by id: concurrent creation on two nodes can leave
    // two open epochs for one chatKey; every node must pick the SAME canonical
    // one ("later write wins", no conflict dialog).
    this.stmtGetOpenConversationEpoch = db.prepare(`
      SELECT * FROM team_epochs
      WHERE team_id = ? AND chat_key = ? AND (ended_at IS NULL OR ${supersededManualEnd}) AND lifecycle = 'conversation'
      ORDER BY started_at DESC, id DESC
      LIMIT 1
    `)
    this.stmtListOpenConversationEpochs = db.prepare(`
      SELECT * FROM team_epochs
      WHERE team_id = ? AND (ended_at IS NULL OR ${supersededManualEnd}) AND lifecycle = 'conversation'
      ORDER BY started_at DESC, id DESC
    `)
    this.stmtListOpenEpochs = db.prepare(`
      SELECT * FROM team_epochs
      WHERE team_id = ? AND (ended_at IS NULL OR ${supersededManualEnd})
      ORDER BY started_at DESC, id DESC
    `)
    this.stmtRenameEpoch = db.prepare(`UPDATE team_epochs SET title = @title WHERE id = @id`)

    // ── team_triggers ─────────────────────────────
    this.stmtInsertTrigger = db.prepare(`
      INSERT INTO team_triggers (id, team_id, source_type, config_json, enabled, created_at)
      VALUES (@id, @team_id, @source_type, @config_json, @enabled, @created_at)
    `)
    this.stmtDeleteTrigger = db.prepare(`DELETE FROM team_triggers WHERE id = ?`)
    this.stmtDeleteTriggersByTeam = db.prepare(`DELETE FROM team_triggers WHERE team_id = ?`)
    this.stmtGetTriggerById = db.prepare(`SELECT * FROM team_triggers WHERE id = ?`)
    this.stmtListTriggersByTeam = db.prepare(`
      SELECT * FROM team_triggers WHERE team_id = ? ORDER BY created_at ASC
    `)
    this.stmtListAllEnabledTriggers = db.prepare(`
      SELECT * FROM team_triggers WHERE enabled = 1 ORDER BY created_at ASC
    `)
  }

  // ── teams ───────────────────────────────────────

  insertTeam(team: Team, naming?: OwnerNaming): void {
    this.stmtInsertTeam.run({
      owner_named: naming === ownerNaming && !team.ephemeral && !team.hostNodeId ? 1 : null,
      id: team.id,
      name: team.name,
      owning_space_id: team.owningSpaceId,
      goal: team.goal,
      lead_app_id: team.leadAppId,
      member_sourcing: team.memberSourcing,
      collab_mode: team.collabMode,
      escalation_routing: team.escalationRouting,
      status: team.status,
      current_epoch_id: team.currentEpochId,
      created_at: team.createdAt,
      updated_at: team.updatedAt,
      // Default to a locally-hosted office so existing callers need not change.
      host_node_id: team.hostNodeId ?? null,
      ephemeral: team.ephemeral ? 1 : 0,
      coordinator_conversation_id: team.coordinatorConversationId ?? null,
    })
  }

  getTeamByName(spaceId: string, name: string, ephemeral?: boolean): Team | null {
    const row = (ephemeral === undefined
      ? this.db.prepare('SELECT * FROM teams WHERE owning_space_id = ? AND name = ? LIMIT 1').get(spaceId, name)
      : this.db.prepare('SELECT * FROM teams WHERE owning_space_id = ? AND name = ? AND ephemeral = ? LIMIT 1').get(spaceId, name, ephemeral ? 1 : 0)) as TeamRow | undefined
    return row ? rowToTeam(row) : null
  }


  getTeamById(teamId: string): Team | null {
    const row = this.stmtGetTeamById.get(teamId) as TeamRow | undefined
    return row ? rowToTeam(row) : null
  }

  listTeams(): Team[] {
    return (this.stmtListTeams.all() as TeamRow[]).map(rowToTeam)
  }

  listTeamsBySpace(spaceId: string): Team[] {
    return (this.stmtListTeamsBySpace.all(spaceId) as TeamRow[]).map(rowToTeam)
  }

  /**
   * Saved teams, or those of one space. A team this machine owns belongs to its
   * owning space; a team joined from elsewhere has no space of its own here, so
   * it belongs to every space holding one of the digital humans brought into it
   * (`localAppIds`: the space's installed apps) — the same rule that lists its
   * conversations there, so a joined team shows in that space before its first one.
   */
  listStandingTeams(spaceId?: string, localAppIds: readonly string[] = []): Array<Team & { hasTaskHistory?: boolean }> {
    const query = spaceId
      ? this.db.prepare(`SELECT team.*, EXISTS (
          SELECT 1 FROM team_epochs INDEXED BY idx_epochs_native_recency WHERE team_id = team.id
            AND ((lifecycle = 'conversation' AND chat_key GLOB 'native:*') OR (lifecycle = 'run' AND first_human_turn_at IS NOT NULL))
        ) AS has_tasks FROM teams team WHERE team.ephemeral = 0
          AND ((team.host_node_id IS NULL AND team.owning_space_id = @spaceId)
            OR (team.host_node_id IS NOT NULL AND EXISTS (
              SELECT 1 FROM team_members member WHERE member.team_id = team.id
                AND (member.origin != 'remote' OR member.owner_node_id = 'SELF')
                AND member.app_id IN (SELECT value FROM json_each(@appIds))
            )))
          ORDER BY team.created_at DESC, team.id ASC`).all({ spaceId, appIds: JSON.stringify(localAppIds) })
      : this.db.prepare('SELECT * FROM teams WHERE ephemeral = 0 ORDER BY created_at DESC, id ASC').all()
    return (query as Array<TeamRow & { has_tasks?: number }>).map(row =>
      spaceId ? { ...rowToTeam(row), hasTaskHistory: row.has_tasks === 1 } : rowToTeam(row))
  }

  /**
   * Patch the directly-editable team fields. Builds the SET clause from only
   * the provided keys so omitted fields are preserved. `updated_at` is always
   * bumped. No-op when no fields are supplied.
   */
  updateTeamFields(teamId: string, fields: TeamFieldUpdate, naming?: OwnerNaming): void {
    const sets: string[] = []
    const params: Record<string, unknown> = { id: teamId, updated_at: Date.now() }

    if (fields.owningSpaceId !== undefined) {
      sets.push('owning_space_id = @owning_space_id')
      params.owning_space_id = fields.owningSpaceId
    }
    if (fields.name !== undefined) {
      sets.push('name = @name', 'owner_named = CASE WHEN name = @name THEN owner_named WHEN ephemeral = 0 AND host_node_id IS NULL THEN @owner_named END')
      params.name = fields.name
      params.owner_named = naming === ownerNaming ? 1 : null
    }
    if (fields.goal !== undefined) {
      sets.push('goal = @goal')
      params.goal = fields.goal
    }
    if (fields.memberSourcing !== undefined) {
      sets.push('member_sourcing = @member_sourcing')
      params.member_sourcing = fields.memberSourcing
    }
    if (fields.collabMode !== undefined) {
      sets.push('collab_mode = @collab_mode')
      params.collab_mode = fields.collabMode
    }
    if (fields.escalationRouting !== undefined) {
      sets.push('escalation_routing = @escalation_routing')
      params.escalation_routing = fields.escalationRouting
    }
    if (sets.length === 0) return

    sets.push('updated_at = @updated_at')
    this.db.prepare(`UPDATE teams SET ${sets.join(', ')} WHERE id = @id`).run(params)
  }

  updateTeamStatus(teamId: string, status: TeamStatus): void {
    this.stmtUpdateTeamStatus.run({ id: teamId, status, updated_at: Date.now() })
  }

  updateTeamLeadAppId(teamId: string, leadAppId: string | null): void {
    this.stmtUpdateTeamLeadAppId.run({ id: teamId, lead_app_id: leadAppId, updated_at: Date.now() })
  }

  updateTeamCurrentEpoch(teamId: string, epochId: string | null): void {
    this.stmtUpdateTeamCurrentEpoch.run({ id: teamId, current_epoch_id: epochId, updated_at: Date.now() })
  }

  clearEphemeral(teamId: string): void {
    this.db
      .prepare(`UPDATE teams SET ephemeral = 0, updated_at = ? WHERE id = ?`)
      .run(Date.now(), teamId)
  }

  repairCollabLead(teamId: string, expectedLeadAppId: string, member: TeamMember, edges?: TeamEdge[]): void {
    this.db.transaction(() => {
      const team = this.getTeamById(teamId)
      if (!team || team.leadAppId !== expectedLeadAppId || member.teamId !== teamId) {
        throw new Error('The team changed while its lead was being prepared. Please try again.')
      }
      this.addMember(member)
      this.removeMember(teamId, expectedLeadAppId)
      this.updateTeamLeadAppId(teamId, member.appId)
      if (edges) this.replaceEdgesForTeam(teamId, edges)
      this.setCoordinatorConversation(teamId, null)
    })()
  }

  attachSavedTeam(sourceTeamId: string, savedTeamId: string): void {
    this.db.transaction(() => {
      const source = this.getTeamById(sourceTeamId)
      const saved = this.getTeamById(savedTeamId)
      if (!source?.ephemeral || !saved || saved.ephemeral || !saved.leadAppId ||
        (source.savedTeamId && this.getTeamById(source.savedTeamId))) {
        throw new Error('The collaboration changed while its configuration was being saved. Please try again.')
      }
      this.db.prepare(`UPDATE teams SET saved_team_id = ?, updated_at = ? WHERE id = ?`)
        .run(savedTeamId, Date.now(), sourceTeamId)
    })()
  }

  listSavedTeamSources(savedTeamId: string): Team[] {
    return (this.db.prepare('SELECT * FROM teams WHERE saved_team_id = ?').all(savedTeamId) as TeamRow[]).map(rowToTeam)
  }

  setCoordinatorConversation(teamId: string, conversationId: string | null): void {
    this.db
      .prepare(`UPDATE teams SET coordinator_conversation_id = ?, updated_at = ? WHERE id = ?`)
      .run(conversationId, Date.now(), teamId)
  }

  getCollabTeamByConversation(conversationId: string): Team | null {
    const row = this.db
      .prepare(
        `SELECT * FROM teams WHERE coordinator_conversation_id = ?
         ORDER BY created_at DESC, id ASC LIMIT 1`
      )
      .get(conversationId) as TeamRow | undefined
    return row ? rowToTeam(row) : null
  }

  listPrivateCollaborations(teamId: string, epochId?: string): Team[] {
    return (this.db.prepare(`SELECT teams.* FROM teams
      JOIN team_epochs epochs ON substr(teams.coordinator_conversation_id, 1, 9) = 'app-chat:'
        AND substr(teams.coordinator_conversation_id, -length(':team:' || epochs.team_id || ':' || epochs.id)) = ':team:' || epochs.team_id || ':' || epochs.id
      WHERE teams.ephemeral = 1 AND epochs.team_id = ? AND (? IS NULL OR epochs.id = ?)`)
      .all(teamId, epochId ?? null, epochId ?? null) as TeamRow[]).map(rowToTeam)
  }

  deleteTeam(teamId: string): boolean {
    return this.db.transaction(() => {
      const team = this.getTeamById(teamId)
      if (!team) return false
      const sources = this.db.prepare(`SELECT heads.source_key FROM collaboration_request_heads heads
        JOIN team_epochs epochs ON substr(heads.source_key, 1, 9) = 'app-chat:'
          AND substr(heads.source_key, -length(':team:' || epochs.team_id || ':' || epochs.id)) = ':team:' || epochs.team_id || ':' || epochs.id
        WHERE epochs.team_id = ?`).all(teamId) as Array<{ source_key: string }>
      const keys = new Set(sources.map(row => row.source_key))
      if (team.coordinatorConversationId) keys.add(team.coordinatorConversationId)
      for (const source of keys) {
        this.requests.cancelSource(source)
        const current = this.requests.current(source)
        if (current) this.requests.cancel(current)
        this.sourceBindings.revokeSource(source)
        this.requests.forget(source)
      }
      this.db.prepare('DELETE FROM collaboration_recipient_fences WHERE team_id = ?').run(teamId)
      this.db.prepare('DELETE FROM collaboration_recipient_epochs WHERE team_id = ?').run(teamId)
      this.db.prepare('DELETE FROM team_epoch_arrivals WHERE team_id = ?').run(teamId)
      // Legacy membership rows do not have a cascading foreign key.
      this.db.prepare('UPDATE team_members SET owner_named = NULL WHERE team_id = ? AND owner_named IS NOT NULL').run(teamId)
      const removed = this.stmtDeleteTeam.run(teamId).changes > 0
      if (removed) this.onWorkRemoved?.(teamId)
      return removed
    })()
  }

  bumpRosterRevision(teamId: string): number {
    this.stmtBumpRosterRevision.run(teamId)
    return this.getRosterRevision(teamId)
  }

  getRosterRevision(teamId: string): number {
    const row = this.stmtGetRosterRevision.get(teamId) as { roster_revision: number } | undefined
    return row?.roster_revision ?? 0
  }

  /**
   * Remove a shadow office and all of its mirrored rows (members, edges,
   * triggers) in one transaction. Used when leaving a joined office — the rows
   * are projections of a remote authority, so no orphan-app cleanup applies.
   */
  purgeJoinedOffice(officeId: string): boolean {
    const purge = this.db.transaction(() => {
      this.db.prepare(`DELETE FROM team_members WHERE team_id = ?`).run(officeId)
      this.stmtDeleteEdgesForTeam.run(officeId)
      this.deleteTriggersByTeam(officeId)
      this.db.prepare(`DELETE FROM team_checks WHERE team_id = ?`).run(officeId)
      this.db.prepare(`DELETE FROM team_activity WHERE team_id = ?`).run(officeId)
      return this.deleteTeam(officeId)
    })
    const removed = purge()
    this.joinedMemberRuntime.delete(officeId)
    if (removed) joinedOfficePurged.fire(officeId)
    return removed
  }

  /**
   * Keep the duties of members this node is taking out of a joined office, so
   * `materializeJoinedOffice` can give each back when it rejoins that office.
   * An empty duty keeps nothing and forgets one kept before. While the member
   * still has a row, its entry follows the row (`updateMemberFields`).
   */
  retainMemberDuties(teamId: string, duties: ReadonlyArray<{ appId: string; duty: string | null | undefined }>): number {
    return this.retainedDuties.keep(teamId, duties)
  }

  // ── team_members ────────────────────────────────

  /**
   * @throws If PRIMARY KEY (team_id, app_id) or the unique
   *   (team_id, member_name) index is violated.
   */
  addMember(member: TeamMember, naming?: OwnerNaming): void {
    this.stmtAddMember.run({
      owner_named: naming === ownerNaming ? 1 : null,
      team_id: member.teamId,
      app_id: member.appId,
      member_name: member.memberName,
      role: member.role,
      is_lead: member.isLead ? 1 : 0,
      ai_provisioned: member.aiProvisioned ? 1 : 0,
      is_system_coordinator: member.isSystemCoordinator ? 1 : 0,
      added_at: member.addedAt,
      // Default to a locally-owned member so existing callers need not change.
      owner_node_id: member.ownerNodeId ?? SELF_NODE_ID,
      origin: member.origin ?? 'local',
      member_identity: member.memberIdentity ?? null,
      scope_json: member.scopeJson ?? null,
      owner_display_name: member.ownerDisplayName ?? null,
      duty: member.duty ?? null,
      delegated_policy_json: member.delegatedPolicy ? JSON.stringify(member.delegatedPolicy) : null,
      accepts_checks: member.acceptsChecks === false ? 0 : 1,
      awaiting_decision: member.awaitingDecision ? 1 : 0,
    })
  }

  removeMember(teamId: string, appId: string): boolean {
    return this.stmtRemoveMember.run(teamId, appId).changes > 0
  }

  markSystemCoordinator(teamId: string, appId: string): void {
    this.db.prepare('UPDATE team_members SET is_system_coordinator = 1 WHERE team_id = ? AND app_id = ?')
      .run(teamId, appId)
  }

  setMemberScope(teamId: string, appId: string, scopeJson: string | null): void {
    this.stmtSetMemberScope.run({ team_id: teamId, app_id: appId, scope_json: scopeJson })
  }

  updateMemberFields(teamId: string, appId: string, fields: MemberFieldUpdate): void {
    const sets: string[] = []
    const params: Record<string, unknown> = { team_id: teamId, app_id: appId }
    if (fields.duty !== undefined) {
      sets.push('duty = @duty')
      params.duty = fields.duty
    }
    if (fields.delegatedPolicyJson !== undefined) {
      sets.push('delegated_policy_json = @delegated_policy_json')
      params.delegated_policy_json = fields.delegatedPolicyJson
    }
    if (fields.acceptsChecks !== undefined) {
      sets.push('accepts_checks = @accepts_checks')
      params.accepts_checks = fields.acceptsChecks ? 1 : 0
    }
    if (fields.awaitingDecision !== undefined) {
      sets.push('awaiting_decision = @awaiting_decision')
      params.awaiting_decision = fields.awaitingDecision ? 1 : 0
    }
    if (sets.length === 0) return
    const { changes } = this.db
      .prepare(`UPDATE team_members SET ${sets.join(', ')} WHERE team_id = @team_id AND app_id = @app_id`)
      .run(params)
    // A duty kept for a member that has not left yet (its removal is on the
    // way, or never arrived) must not hand back an older text than the row's.
    if (fields.duty !== undefined && changes > 0) this.retainedDuties.follow(teamId, appId, fields.duty)
  }

  /** Flip a member's lead flag (used when an existing member is named lead). */
  setMemberLead(teamId: string, appId: string, isLead: boolean): void {
    this.stmtSetMemberLead.run({ team_id: teamId, app_id: appId, is_lead: isLead ? 1 : 0 })
  }

  listMembersByTeam(teamId: string, epochId?: string): TeamMember[] {
    if (epochId) return listWorkMembers(this, teamId, epochId)
    return (this.stmtListMembersByTeam.all(teamId) as TeamMemberRow[]).map(rowToMember)
  }

  getMemberByName(teamId: string, memberName: string, epochId?: string): TeamMember | null {
    if (epochId) return findWorkMember(this, teamId, epochId, memberName)
    const row = this.stmtGetMemberByName.get(teamId, memberName) as TeamMemberRow | undefined
    if (row) return rowToMember(row)
    const formerOwner = this.formerNames.get(teamId)?.get(memberName)
    return formerOwner ? this.getMember(teamId, formerOwner) : null
  }

  renameMember(teamId: string, appId: string, memberName: string, naming?: OwnerNaming): boolean {
    const current = this.getMember(teamId, appId)
    if (!current || current.memberName === memberName) return false
    this.db.prepare(`UPDATE team_members SET member_name = ?, owner_named = ? WHERE team_id = ? AND app_id = ?`)
      .run(memberName, naming === ownerNaming ? 1 : null, teamId, appId)
    this.rememberFormerName(teamId, appId, current.memberName, memberName)
    return true
  }

  private rememberFormerName(teamId: string, appId: string, former: string, current: string): void {
    let names = this.formerNames.get(teamId)
    if (!names) this.formerNames.set(teamId, names = new Map())
    names.delete(current)
    names.set(former, appId)
  }

  getMember(teamId: string, appId: string, epochId?: string): TeamMember | null {
    if (epochId) return getWorkMember(this, teamId, epochId, appId)
    const row = this.stmtGetMember.get(teamId, appId) as TeamMemberRow | undefined
    return row ? rowToMember(row) : null
  }

  /** Cross-team lookup: every membership for an app (one app may join many teams). */
  listDirectoryMemberships(): import('../../../shared/apps/people-directory').DirectoryMembership[] {
    const rows = this.db.prepare(`SELECT m.app_id AS appId, m.team_id AS teamId, t.name AS teamName,
      m.is_system_coordinator AS coordinator, t.ephemeral AS ephemeral
      FROM team_members m JOIN teams t ON t.id = m.team_id`)
      .all() as Array<{ appId: string; teamId: string; teamName: string; coordinator: number; ephemeral: number }>
    return rows.map(({ coordinator, ephemeral, ...row }) => ({
      ...row,
      isSystemCoordinator: coordinator === 1,
      ephemeral: ephemeral === 1,
    }))
  }

  listDirectoryMembershipsByAppIds(appIds: readonly string[]): Array<Pick<DirectoryMembership, 'appId' | 'ephemeral'>> {
    if (appIds.length === 0) return []
    const statement = this.stmtListDirectoryMembershipsByAppIds ??= this.db.prepare(`
      SELECT m.app_id AS appId, t.ephemeral
      FROM team_members m JOIN teams t ON t.id = m.team_id
      WHERE m.app_id IN (SELECT value FROM json_each(?))
    `)
    const rows = statement.all(JSON.stringify(appIds)) as Array<{ appId: string; ephemeral: number }>
    return rows.map(({ appId, ephemeral }) => ({ appId, ephemeral: ephemeral === 1 }))
  }

  listMembersByAppId(appId: string): TeamMember[] {
    return (this.stmtListMembersByAppId.all(appId) as TeamMemberRow[]).map(rowToMember)
  }

  /**
   * Mirror a host-driven roster into the local store as a joined ("shadow")
   * office. Idempotent: the team row is upserted in place and the member set is
   * replaced wholesale (the office is a host projection, so a whole-roster
   * replace matches the single-writer model and sidesteps every unique-index
   * collision on re-apply).
   *
   * SELF-relativity: wire owner node ids are ABSOLUTE; here each member's owner
   * is remapped to local-relative — a member owned by THIS node (ownerNodeId ===
   * selfNodeId) is stored as SELF/origin=local so this node's RelayCapture sees
   * it as its own; every other member is stored remote with the absolute owner.
   *
   * A member of this node that (re)enters the office takes back the duty
   * retained when it left (`retainMemberDuties`); those whose duty that changes
   * are returned so the caller can tell the office. One in `departed` has not
   * re-entered: the roster listing it is behind.
   */
  materializeJoinedOffice(input: {
    hostNodeId: string
    selfNodeId: string
    snapshot: JoinedOfficeSnapshot
    departed?: ReadonlySet<string>
  }): { dutiesRestored: string[]; rosterChanged: boolean } {
    const { hostNodeId, selfNodeId, snapshot, departed } = input
    const officeId = snapshot.team.id
    const now = Date.now()
    const dutiesRestored: string[] = []
    const reentered: string[] = []

    // The transient runtime-status overlay for this office, rebuilt from the
    // snapshot and published after the row apply succeeds (so a failed apply does
    // not leave a stale-but-confident overlay).
    const runtime = new Map<
      string,
      { status: TeamMemberRuntimeStatus; taskTitle?: string; busy?: RosterBusyEntry[] }
    >()

    const apply = this.db.transaction(() => {
      const existing = this.stmtGetTeamById.get(officeId) as TeamRow | undefined
      if (existing) {
        this.db
          .prepare(
            `UPDATE teams
               SET name = @name, owner_named = NULL, goal = @goal, lead_app_id = @lead_app_id,
                   collab_mode = @collab_mode, host_node_id = @host_node_id,
                   current_epoch_id = @current_epoch_id, status = @status,
                   updated_at = @updated_at
             WHERE id = @id`
          )
          .run({
            id: officeId,
            name: snapshot.team.name,
            goal: snapshot.team.goal,
            lead_app_id: snapshot.team.leadAppId,
            collab_mode: snapshot.team.collabMode,
            host_node_id: hostNodeId,
            // The host's currently-open run epoch, so the joiner can bind the
            // live run from its store; null when no run is open.
            current_epoch_id: snapshot.team.epochId ?? null,
            // The host's live run status so the joiner's run banner goes "running"
            // at run-start; default idle when the host did not stamp one.
            status: snapshot.team.status ?? 'idle',
            updated_at: now,
          })
      } else {
        // owning_space_id = officeId: a synthetic, non-colliding value that
        // satisfies NOT NULL + unique(owning_space_id, name) without clashing
        // with any real local team (whose space ids are real space uuids).
        this.stmtInsertTeam.run({
          id: officeId,
          name: snapshot.team.name,
          owner_named: null,
          owning_space_id: officeId,
          goal: snapshot.team.goal,
          lead_app_id: snapshot.team.leadAppId,
          member_sourcing: 'manual',
          collab_mode: snapshot.team.collabMode,
          escalation_routing: 'user',
          status: snapshot.team.status ?? 'idle',
          current_epoch_id: snapshot.team.epochId ?? null,
          created_at: now,
          updated_at: now,
          host_node_id: hostNodeId,
          ephemeral: 0,
          coordinator_conversation_id: null,
        })
      }

      // Shadow the host's open run epoch as a local team_epochs row so the
      // joiner's message bus can route a 1:1 reply: completeTurn treats a missing
      // epoch row as sealed and drops the reply, and noteEpochTurn needs a row
      // to reopen. Without this, chatting a HOST-owned member would silently fail
      // ("sent, no reply"). Idempotent — only inserted when absent; a host-
      // generated epoch id never collides.
      const hostEpochId = snapshot.team.epochId ?? null
      if (hostEpochId) {
        const epochRow = this.stmtGetEpochById.get(hostEpochId) as TeamEpochRow | undefined
        if (!epochRow) {
          this.stmtInsertEpoch.run({
            id: hostEpochId,
            team_id: officeId,
            started_at: now,
            ended_at: null,
            end_reason: null,
            summary: null,
            trigger_type: 'manual',
            lifecycle: 'run',
            chat_key: null,
            title: null,
            outcome: null,
            last_activity_at: now,
            first_human_turn_at: null,
          })
        }
      }

      // The authority is the single writer for the roster, so the member set is
      // replaced wholesale. Two fields are exempt for members THIS node owns:
      // their duty and delegated policy are authored here, and a snapshot taken
      // before the owner's latest edit reached the authority must not undo it.
      const previous = new Map<string, TeamMemberRow>()
      for (const row of this.stmtListMembersByTeam.all(officeId) as TeamMemberRow[]) previous.set(row.app_id, row)
      let rosterChanged = !existing || existing.host_node_id !== hostNodeId || existing.name !== snapshot.team.name ||
        existing.lead_app_id !== snapshot.team.leadAppId || previous.size !== snapshot.members.length
      for (const m of snapshot.members) {
        const prior = previous.get(m.appId)
        const owner = m.ownerNodeId === selfNodeId ? SELF_NODE_ID : m.ownerNodeId
        if (!prior || prior.owner_node_id !== owner || prior.member_name !== m.memberName ||
            !!prior.is_lead !== m.isLead || prior.role !== m.role) rosterChanged = true
        if (prior?.member_name && prior.member_name !== m.memberName) this.rememberFormerName(officeId, m.appId, prior.member_name, m.memberName)
      }

      this.db.prepare(`DELETE FROM team_members WHERE team_id = ?`).run(officeId)
      for (const m of snapshot.members) {
        const ownedHere = m.ownerNodeId === selfNodeId
        const prior = previous.get(m.appId)
        const mine = ownedHere && prior?.owner_node_id === SELF_NODE_ID ? prior : undefined
        let duty = mine ? mine.duty : m.duty ?? null
        if (ownedHere && !mine && !departed?.has(m.appId)) {
          reentered.push(m.appId)
          // Only this node writes its members' duties and the kept copy followed
          // the row until it left, so a copy the office still holds is never newer.
          const retained = this.retainedDuties.peek(officeId, m.appId)
          if (retained && retained !== duty) {
            duty = retained
            dutiesRestored.push(m.appId)
          }
        }
        if ((m.status && m.status !== 'idle') || (m.busy && m.busy.length > 0)) {
          runtime.set(m.appId, {
            status: m.status ?? 'idle',
            ...(m.currentTaskTitle ? { taskTitle: m.currentTaskTitle } : {}),
            ...(m.busy && m.busy.length > 0 ? { busy: m.busy } : {}),
          })
        }
        this.stmtAddMember.run({
          team_id: officeId,
          app_id: m.appId,
          member_name: m.memberName,
          owner_named: null,
          role: m.role,
          is_lead: m.isLead ? 1 : 0,
          ai_provisioned: 0,
          is_system_coordinator: mine?.is_system_coordinator ?? 0,
          added_at: now,
          owner_node_id: ownedHere ? SELF_NODE_ID : m.ownerNodeId,
          origin: ownedHere ? 'local' : 'remote',
          member_identity: ownedHere ? null : m.memberIdentity,
          scope_json: null,
          owner_display_name: ownedHere ? null : m.ownerDisplayName ?? null,
          duty,
          delegated_policy_json: mine ? mine.delegated_policy_json : ownedHere ? JOINED_MEMBER_POLICY_JSON : null,
          accepts_checks: mine ? mine.accepts_checks : m.acceptsChecks === false ? 0 : 1,
          // Only this machine can answer its own members, so its own bit is the
          // truth; for everyone else's members the live status in the roster
          // snapshot carries the same fact and this row stays clear.
          awaiting_decision: mine ? mine.awaiting_decision : 0,
        })
      }

      this.stmtDeleteEdgesForTeam.run(officeId)
      for (const edge of snapshot.edges) {
        this.stmtInsertEdge.run({
          team_id: officeId,
          from_app_id: edge.fromAppId,
          to_app_id: edge.toAppId,
          sync: 0,
        })
      }
      return rosterChanged
    })
    const rosterChanged = apply()
    this.joinedMemberRuntime.set(officeId, runtime)
    if (reentered.length > 0) this.retainedDuties.release(officeId, reentered)
    return { dutiesRestored, rosterChanged }
  }

  applyParticipantStatuses(teamId: string, members: Array<{ appId: string; epochId?: string; status: TeamMemberRuntimeStatus; busy?: RosterBusyEntry[] }>): void {
    if (members.length === 0) { this.participantRuntime.delete(teamId); return }
    this.participantRuntime.set(teamId, new Map(members.map(member => [member.appId, { epochId: member.epochId, status: member.status, busy: member.busy }])))
  }

  getParticipantWorkStates(teamId: string): Map<string, { active: boolean; waitingAppIds: string[] }> {
    const result = new Map<string, { active: boolean; waitingAppIds: string[] }>()
    for (const [appId, state] of this.participantRuntime.get(teamId) ?? []) {
      if (!state.epochId) continue
      const work = result.get(state.epochId) ?? { active: false, waitingAppIds: [] }
      if (state.status === 'working') work.active = true
      if (state.status === 'waiting_user') work.waitingAppIds.push(appId)
      result.set(state.epochId, work)
    }
    return result
  }

  getParticipantStatus(teamId: string, appId: string): TeamMemberRuntimeStatus | null {
    return this.participantRuntime.get(teamId)?.get(appId)?.status ?? null
  }

  getJoinedMemberStatuses(teamId: string): Map<string, TeamMemberRuntimeStatus> {
    const runtime = this.joinedMemberRuntime.get(teamId)
    const out = new Map<string, TeamMemberRuntimeStatus>()
    if (runtime) for (const [appId, v] of runtime) out.set(appId, v.status)
    for (const [appId, value] of this.participantRuntime.get(teamId) ?? []) out.set(appId, value.status)
    return out
  }

  getJoinedMemberTaskTitle(teamId: string, appId: string): string | undefined {
    return this.joinedMemberRuntime.get(teamId)?.get(appId)?.taskTitle
  }

  /** Live busy assignments from the last snapshot of a joined office. */
  getJoinedMemberBusy(teamId: string, appId: string): RosterBusyEntry[] {
    return this.participantRuntime.get(teamId)?.get(appId)?.busy ?? this.joinedMemberRuntime.get(teamId)?.get(appId)?.busy ?? []
  }

  applyJoinedMemberStatus(
    teamId: string,
    change: {
      status?: TeamStatus
      members: Array<{ appId: string; status: TeamMemberRuntimeStatus; currentTaskTitle?: string; busy?: RosterBusyEntry[] }>
    }
  ): void {
    let runtime = this.joinedMemberRuntime.get(teamId)
    if (!runtime) {
      runtime = new Map()
      this.joinedMemberRuntime.set(teamId, runtime)
    }
    for (const m of change.members) {
      const busy = m.busy && m.busy.length > 0 ? m.busy : undefined
      if (m.status === 'idle' && !busy) {
        runtime.delete(m.appId)
        continue
      }
      runtime.set(m.appId, {
        status: m.status,
        ...(m.currentTaskTitle ? { taskTitle: m.currentTaskTitle } : {}),
        ...(busy ? { busy } : {}),
      })
    }
    if (change.status !== undefined) {
      this.updateTeamStatus(teamId, change.status)
    }
  }

  // ── team_edges ──────────────────────────────────

  /**
   * Replace the full adjacency set for a team. Edges are recomputed wholesale
   * when collaboration structure changes, so this clears then re-inserts inside
   * a single transaction to keep the topology consistent.
   */
  replaceEdgesForTeam(teamId: string, edges: TeamEdge[]): void {
    const replace = this.db.transaction((list: TeamEdge[]) => {
      this.stmtDeleteEdgesForTeam.run(teamId)
      for (const edge of list) {
        this.stmtInsertEdge.run({
          team_id: teamId,
          from_app_id: edge.fromAppId,
          to_app_id: edge.toAppId,
          sync: edge.sync ? 1 : 0,
        })
      }
    })
    replace(edges)
  }

  listEdgesByTeam(teamId: string): TeamEdge[] {
    return (this.stmtListEdgesByTeam.all(teamId) as TeamEdgeRow[]).map(rowToEdge)
  }

  /** True when a directed edge from→to exists for the team (structured-mode permission). */
  isEdgeAllowed(teamId: string, fromAppId: string, toAppId: string): boolean {
    return this.stmtGetEdge.get(teamId, fromAppId, toAppId) !== undefined
  }

  // ── blackboard_tasks ────────────────────────────

  insertTask(task: BlackboardTask): void {
    this.stmtInsertTask.run({
      id: task.id,
      team_id: task.teamId,
      epoch_id: task.epochId,
      title: task.title,
      assignee_app_id: task.assigneeAppId,
      status: task.status,
      result_ref: task.resultRef,
      note: task.note,
      parent_id: task.parentId,
      created_by_app_id: task.createdByAppId,
      created_at: task.createdAt,
      updated_at: task.updatedAt,
    })
  }

  findTaskIdsByPrefix(teamId: string, epochId: string, prefix: string): string[] {
    return this.db.prepare(`SELECT id FROM blackboard_tasks
      WHERE team_id = ? AND epoch_id = ? AND id GLOB ? LIMIT 2`)
      .pluck().all(teamId, epochId, `${prefix}-????-????-????-????????????`) as string[]
  }

  getTaskById(taskId: string): BlackboardTask | null {
    const row = this.stmtGetTaskById.get(taskId) as BlackboardTaskRow | undefined
    return row ? rowToTask(row) : null
  }

  /**
   * Patch a single task by id. Only the provided fields are written; `updatedAt`
   * is always set. No-op when the patch carries no fields.
   */
  updateTask(taskId: string, patch: TaskPatch, updatedAt: number): void {
    const sets: string[] = []
    const params: Record<string, unknown> = { id: taskId, updated_at: updatedAt }

    if (patch.status !== undefined) {
      sets.push('status = @status')
      params.status = patch.status
    }
    if (patch.assigneeAppId !== undefined) {
      sets.push('assignee_app_id = @assignee_app_id')
      params.assignee_app_id = patch.assigneeAppId
    }
    if (patch.resultRef !== undefined) {
      sets.push('result_ref = @result_ref')
      params.result_ref = patch.resultRef
    }
    if (patch.note !== undefined) {
      sets.push('note = @note')
      params.note = patch.note
    }
    if (sets.length === 0) return

    sets.push('updated_at = @updated_at')
    this.db.prepare(`UPDATE blackboard_tasks SET ${sets.join(', ')} WHERE id = @id`).run(params)
  }

  deleteTask(taskId: string): void {
    this.db.prepare(`DELETE FROM blackboard_tasks WHERE id = ?`).run(taskId)
  }

  listTasksByEpoch(teamId: string, epochId: string): BlackboardTask[] {
    return (this.stmtListTasksByEpoch.all(teamId, epochId) as BlackboardTaskRow[]).map(rowToTask)
  }

  listTasksByTeam(teamId: string): BlackboardTask[] {
    return (this.stmtListTasksByTeam.all(teamId) as BlackboardTaskRow[]).map(rowToTask)
  }

  /**
   * The epoch id of the most recently written task or finding for a team, or null
   * when the board is empty. Used by a JOINED (shadow) office to bind its activity
   * feed directly to replicated data when the run-epoch pointer (current_epoch_id)
   * has not yet been materialized from a roster snapshot — so the feed populates
   * the instant tasks/findings replicate, independent of roster-refresh timing.
   */
  getLatestBoardEpochId(teamId: string): string | null {
    const row = this.db
      .prepare(
        `SELECT epoch_id, MAX(ts) AS ts FROM (
           SELECT epoch_id, updated_at AS ts FROM blackboard_tasks WHERE team_id = @teamId
           UNION ALL
           SELECT epoch_id, created_at AS ts FROM blackboard_findings WHERE team_id = @teamId
         )`
      )
      .get({ teamId }) as { epoch_id: string | null; ts: number | null } | undefined
    return row?.epoch_id ?? null
  }

  // ── blackboard_findings ─────────────────────────

  /** Append-only: findings are never updated or deleted. */
  insertFinding(finding: BlackboardFinding): void {
    this.stmtInsertFinding.run({
      id: finding.id,
      team_id: finding.teamId,
      epoch_id: finding.epochId,
      author_app_id: finding.authorAppId,
      body: finding.body,
      ref: finding.ref,
      created_at: finding.createdAt,
    })
  }

  deleteFinding(findingId: string): void {
    this.db.prepare(`DELETE FROM blackboard_findings WHERE id = ?`).run(findingId)
  }

  listFindingsByTeam(teamId: string): BlackboardFinding[] {
    return (this.db.prepare('SELECT * FROM blackboard_findings WHERE team_id = ?').all(teamId) as BlackboardFindingRow[]).map(rowToFinding)
  }

  listFindingsByEpoch(teamId: string, epochId: string): BlackboardFinding[] {
    return (this.stmtListFindingsByEpoch.all(teamId, epochId) as BlackboardFindingRow[]).map(rowToFinding)
  }

  // ── team_activity ───────────────────────────────

  /** Append-only and idempotent by id (see the prepared statement's note). */
  insertActivity(activity: TeamActivity): void {
    this.stmtInsertActivity.run({
      id: activity.id,
      team_id: activity.teamId,
      epoch_id: activity.epochId,
      kind: activity.kind,
      actor_app_id: activity.actorAppId,
      target_app_id: activity.targetAppId,
      subject: activity.subject,
      body: activity.body,
      ref_id: activity.refId,
      correlation_id: activity.correlationId,
      status: activity.status,
      created_at: activity.createdAt,
    })
  }

  deleteActivity(activityId: string): void {
    this.stmtDeleteActivity.run(activityId)
  }

  listActivityByEpoch(teamId: string, epochId: string): TeamActivity[] {
    return (this.stmtListActivityByEpoch.all(teamId, epochId) as TeamActivityRow[]).map(rowToActivity)
  }

  listActivityByEpochSince(teamId: string, epochId: string, sinceCreatedAt: number): TeamActivity[] {
    return (this.stmtListActivityByEpochSince.all(teamId, epochId, sinceCreatedAt) as TeamActivityRow[]).map(rowToActivity)
  }

  getOpenExecutionFailure(teamId: string, epochId: string, appId: string): string | undefined {
    this.stmtOpenExecutionFailure ??= this.db.prepare(`SELECT a.id FROM team_activity a INDEXED BY idx_activity_failed_tasks
      WHERE a.team_id = ? AND a.epoch_id = ? AND a.actor_app_id = ? AND a.kind = 'reply'
        AND ${failureTarget} AND a.status <> 'undelivered' AND NOT ${ignoredFailure}
      ORDER BY a.created_at DESC, a.rowid DESC LIMIT 1`).pluck()
    return this.stmtOpenExecutionFailure.get(teamId, epochId, appId) as string | undefined
  }

  getFailureMember(teamId: string, epochId: string, activityId: string, action: 'dismiss' | 'recover' = 'dismiss'): string | null {
    if (![teamId, epochId, activityId].every(id => typeof id === 'string' && id.length > 0)) return null
    const team = this.getTeamById(teamId)
    const epoch = this.getEpochById(epochId)
    if (!team || !epoch || epoch.teamId !== teamId || isReadonlyCollaboration(team, epoch)) return null
    if (action === 'dismiss' && isImTeamConversation(epoch)) return null
    const row = this.db.prepare(`SELECT ${failedMember} AS member FROM team_activity a
      WHERE a.id = ? AND a.team_id = ? AND a.epoch_id = ? AND ${failureTarget}
        ${action === 'recover' ? "AND a.status IN ('error', 'timeout')" : ''}`)
      .get(activityId, teamId, epochId) as { member: string } | undefined
    return row?.member ?? null
  }

  listFailureIgnores(teamId: string, epochId: string): TeamActivity[] {
    const rows = this.db.prepare(`WITH decisions AS (
      SELECT * FROM team_activity WHERE team_id = ? AND epoch_id = ? AND ${ignoreRecord}
    ), ranked AS (
      SELECT d.id AS decision, a.id AS failure, ROW_NUMBER() OVER (
        PARTITION BY d.actor_app_id, d.correlation_id = '${EXECUTION_RECOVERY_PREFIX}' || d.ref_id
        ORDER BY a.created_at DESC, a.id DESC, d.id DESC
      ) AS position FROM decisions d JOIN team_activity a ON a.id = d.ref_id
      WHERE a.team_id = d.team_id AND a.epoch_id = d.epoch_id AND ${failureTarget} AND (${failedMember}) = d.actor_app_id
    ) SELECT * FROM team_activity WHERE id IN (
      SELECT decision FROM ranked WHERE position = 1 UNION ALL SELECT failure FROM ranked WHERE position = 1
    )`).all(teamId, epochId) as TeamActivityRow[]
    return rows.map(rowToActivity)
  }

  listActivityOfFailedEpochs(teamId: string, epochIds: string[]): Array<TeamActivity & { localParticipant?: boolean }> {
    if (!epochIds.length) return []
    return (this.db.prepare(`WITH ranked AS (
        SELECT a.rowid AS rid, ROW_NUMBER() OVER (
          PARTITION BY a.epoch_id, ${failedMember} ORDER BY a.created_at DESC, a.rowid DESC
        ) AS position
        FROM team_activity a INDEXED BY idx_activity_failed_tasks
        WHERE a.team_id = @teamId AND a.epoch_id IN (SELECT value FROM json_each(@epochIds)) AND ${openFailure}
      )
      SELECT id, team_id, epoch_id, kind, actor_app_id, target_app_id, subject, NULL AS body, ref_id, correlation_id, status, created_at,
        EXISTS (SELECT 1 FROM team_participants p WHERE p.app_id = (${failedMember}) AND p.team_id = a.team_id
          AND p.epoch_id = a.epoch_id AND p.origin = 'local' AND p.owner_node_id = 'SELF') AS local_participant
      FROM team_activity a WHERE rowid IN (SELECT rid FROM ranked WHERE position = 1)
      ORDER BY created_at ASC, rowid ASC`).all({ teamId, epochIds: JSON.stringify(epochIds) }) as Array<TeamActivityRow & { local_participant: number }>)
      .map(row => row.local_participant ? { ...rowToActivity(row), localParticipant: true } : rowToActivity(row))
  }

  listRecentActivityByEpoch(teamId: string, epochId: string, limit: number): TeamActivity[] {
    const rows = this.stmtListRecentActivityByEpoch.all(teamId, epochId, limit) as TeamActivityRow[]
    return rows.reverse().map(rowToActivity)
  }

  private nativeTaskTeams(spaceId: string, localAppIds: string[]): string[] {
    const bindings = { spaceId, appIds: JSON.stringify(localAppIds) }
    return this.db.prepare(`SELECT team.id FROM teams team WHERE ${nativeTeam}`).pluck().all(bindings) as string[]
  }

  inspectNativeTasks(spaceId: string, localAppIds: string[], tasks: { teamId: string; epochId: string }[],
    pending: { teamId: string; epochId: string; appId: string }[]) {
    return this.db.prepare(`WITH waiting AS MATERIALIZED (${waitingTasks})
      SELECT candidate.team_id AS teamId, candidate.id AS epochId, waiting.epoch_id IS NOT NULL AS waitingForMe
      FROM json_each(@tasks) requested CROSS JOIN team_epochs candidate
        ON candidate.id = json_extract(requested.value, '$.epochId') AND candidate.team_id = json_extract(requested.value, '$.teamId')
      CROSS JOIN teams team ON team.id = candidate.team_id
      LEFT JOIN waiting ON waiting.team_id = candidate.team_id AND waiting.epoch_id = candidate.id
      WHERE ${visibleTask}`)
      .all({ spaceId, appIds: JSON.stringify(localAppIds), tasks: JSON.stringify(tasks), pending: JSON.stringify(pending) }) as
      { teamId: string; epochId: string; waitingForMe: number }[]
  }

  listOrganizationTaskWindows(spaceId: string, organizationOwner: string, localAppIds: string[],
    pending: { teamId: string; epochId: string; appId: string }[], limits: Record<string, number>, since?: number) {
    // Start with personal rows, not the team's history. Each filed task competes in two independent windows.
    return this.db.prepare(`WITH waiting AS MATERIALIZED (${waitingTasks}), organized AS (${organizedTeamRows}),
      visible AS MATERIALIZED (
        SELECT candidate.team_id AS teamId, candidate.id AS epochId, category_id, pinned, hidden,
          COALESCE(candidate.last_activity_at, candidate.started_at) AS at,
          waiting.epoch_id IS NOT NULL AS pending,
          CASE WHEN end_reason IN ('completed', 'ended') AND (${supersededManualEnd}) IS NOT TRUE THEN ended_at END AS finished,
          candidate.task_status, candidate.end_reason
        FROM organized CROSS JOIN team_epochs candidate
          ON candidate.id = organized.conversation_id AND candidate.team_id = organized.source_id
        CROSS JOIN teams team ON team.id = candidate.team_id
        LEFT JOIN waiting ON waiting.team_id = candidate.team_id AND waiting.epoch_id = candidate.id
        WHERE ${visibleTask}
      ), grouped AS (
        SELECT *, (CASE WHEN hidden THEN 'hidden:team:' ELSE 'location:team:' END) || teamId AS bucket FROM visible
        UNION ALL
        SELECT *, 'category:' || category_id FROM visible WHERE category_id IS NOT NULL
      ), ranked AS (
        SELECT *, ROW_NUMBER() OVER w AS position, COUNT(*) OVER w AS total
        FROM grouped WINDOW w AS (PARTITION BY bucket ORDER BY pinned DESC, at DESC, teamId, epochId
          ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING)
      ), depths AS MATERIALIZED (SELECT key, value FROM json_each(@limits))
      SELECT teamId, epochId, bucket, total, position <= COALESCE(depths.value, 10) OR pinned OR pending OR
        (category_id IS NOT NULL AND bucket = 'category:' || category_id AND (
          ((task_status = 'completed' OR finished IS NOT NULL) AND MAX(at, COALESCE(finished, 0)) > @since)
          OR (task_status IS NOT 'completed' AND finished IS NULL AND end_reason IS NOT 'cleared' AND EXISTS (
            SELECT 1 FROM team_activity a INDEXED BY idx_activity_failed_tasks
            WHERE a.team_id = ranked.teamId AND a.epoch_id = ranked.epochId AND ${openFailure}
          ))
        )) AS includeRef
      FROM ranked LEFT JOIN depths ON depths.key = bucket
      WHERE position = 1 OR includeRef`)
      .all({ spaceId, organizationOwner, appIds: JSON.stringify(localAppIds), pending: JSON.stringify(pending),
        limits: JSON.stringify(limits), since: since ?? null }) as
      { teamId: string; epochId: string; bucket: string; total: number; includeRef: number }[]
  }

  private nativeTaskScope(scope?: NativeTaskScope) {
    const scopeFilter = scope ? `AND (
            (@viewer IS NOT NULL AND candidate.task_created_by = @viewer)
            OR candidate.id IN (SELECT value FROM json_each(@attention))
            OR (candidate.task_created_by IS NULL AND NOT EXISTS (
              SELECT 1 FROM team_members other WHERE other.team_id = candidate.team_id
                AND other.origin = 'remote' AND other.owner_node_id != 'SELF'))
            OR (COALESCE(candidate.last_activity_at, candidate.started_at) >= @involvedSince AND (
              EXISTS (SELECT 1 FROM team_activity act WHERE act.team_id = candidate.team_id AND act.epoch_id = candidate.id AND ${visibleActivity}
                AND (act.actor_app_id IN (SELECT value FROM json_each(@involved)) OR act.target_app_id IN (SELECT value FROM json_each(@involved))))
              OR EXISTS (SELECT 1 FROM blackboard_tasks task WHERE task.team_id = candidate.team_id AND task.epoch_id = candidate.id
                AND (task.created_by_app_id IN (SELECT value FROM json_each(@involved)) OR task.assignee_app_id IN (SELECT value FROM json_each(@involved)))))))` : ''
    const bindings = scope ? { viewer: scope.viewer, involvedSince: scope.involvedSince, attention: JSON.stringify(scope.attentionEpochIds), involved: JSON.stringify(scope.involvedAppIds) } : {}
    return { scopeFilter, bindings }
  }

  listTaskSources(...[input, localAppIds, scope, live, limit, cursor, organizationOwner]: Parameters<ITeamStore['listTaskSources']>): ReturnType<ITeamStore['listTaskSources']> {
    const { source } = input
    const result: ReturnType<ITeamStore['listTaskSources']> = { sources: [], epochs: [] }
    const { scopeFilter, bindings } = this.nativeTaskScope(scope)
    const requested = input.sidebarTeamIds && new Set(input.sidebarTeamIds)
    const teams = this.nativeTaskTeams(input.spaceId, localAppIds).filter(id => !requested || requested.has(id))
    const hasSources = this.db.prepare(`SELECT 1 FROM team_epochs candidate INDEXED BY idx_epochs_sidebar_sources
      WHERE candidate.team_id = ? AND (${sidebarSources}) LIMIT 1`)
    // Keep the aggregate and page on the same selection. Only page IDs go through full projection.
    const query = this.db.prepare(`WITH seen AS MATERIALIZED (SELECT key AS epoch_id, value AS read_at FROM json_each(@seen)),
      selected AS (
        SELECT candidate.id, lifecycle, COALESCE(last_activity_at, started_at) AS at,
          CASE WHEN end_reason IN ('completed', 'ended') AND (${supersededManualEnd}) IS NOT TRUE THEN ended_at END AS finished,
          end_reason, task_ended_by, task_status, read_at,
          candidate.id IN (SELECT value FROM json_each(@active)) AS active
        FROM team_epochs candidate INDEXED BY idx_epochs_sidebar_sources LEFT JOIN seen ON seen.epoch_id = candidate.id
        WHERE candidate.team_id = @teamId AND (${sidebarSources}) ${scopeFilter}
          ${source ? 'AND lifecycle = @lifecycle' : ''}
          AND candidate.id NOT IN (SELECT value FROM json_each(@excluded))
          ${organizationOwner ? `AND candidate.id NOT IN (${organizedTeamEpochIds})` : ''}
      ), ranked AS (
        SELECT id, lifecycle, at, CASE
          WHEN task_status IS NOT 'completed' AND finished IS NULL AND end_reason IS NOT 'cleared' AND (
            id IN (SELECT value FROM json_each(@stuck)) OR (NOT active AND id IN (
              SELECT a.epoch_id FROM team_activity a INDEXED BY idx_activity_failed_tasks WHERE a.team_id = @teamId AND ${openFailure}
            ))) THEN 1
          WHEN id IN (SELECT value FROM json_each(@waiting)) THEN 0
          WHEN id IN (SELECT value FROM json_each(@others)) THEN 4
          WHEN task_status = 'completed' OR finished IS NOT NULL THEN CASE
            WHEN end_reason = 'ended' AND task_ended_by = @owner THEN 5
            WHEN MAX(at, COALESCE(finished, 0)) > MAX(@baseline, COALESCE(read_at, 0)) THEN 2 ELSE 5 END
          WHEN active THEN 3 ELSE 5 END AS priority
        FROM selected
      ) ${source ? `SELECT id, MIN(priority, 3) AS rank FROM ranked
        ${cursor ? 'WHERE (-MIN(priority, 3), at, id) < (-@rank, @at, @id)' : ''}
        ORDER BY rank, at DESC, id DESC LIMIT @limit` : `SELECT lifecycle, COUNT(*) AS count, MAX(at) AS lastActivityAt, MIN(priority) AS priority
        FROM ranked GROUP BY lifecycle`}`)
    const common = { ...bindings, seen: JSON.stringify(input.sidebarSeen ?? {}), baseline: input.sidebarSince ?? 0,
      excluded: JSON.stringify(input.sidebarExclude ?? []), owner: scope?.viewer ?? null,
      ...(organizationOwner ? { spaceId: input.spaceId, organizationOwner } : {}) }
    for (const teamId of teams) {
      if ((source && source.teamId !== teamId) || !hasSources.get(teamId)) continue
      const { active, stuck, waiting, others } = live(teamId)
      const params = { ...common, teamId, active: JSON.stringify(active), stuck: JSON.stringify(stuck), waiting: JSON.stringify(waiting), others: JSON.stringify(others) }
      if (source) {
        const ids = query.all({ ...params, ...cursor, lifecycle: source.source === 'im' ? 'conversation' : 'run', limit: limit + 1 }) as { id: string; rank: number }[]
        const epochs = new Map(this.listEpochsById(teamId, ids.map(row => row.id)).map(epoch => [epoch.id, epoch]))
        result.epochs = ids.map(row => epochs.get(row.id)!)
        result.lastRank = ids[limit - 1]?.rank
      } else {
        const rows = query.all(params) as { lifecycle: string; count: number; lastActivityAt: number; priority: number }[]
        for (const row of rows) result.sources.push({ teamId, source: row.lifecycle === 'run' ? 'schedule' : 'im',
          count: row.count, lastActivityAt: row.lastActivityAt, state: sidebarStates[row.priority] })
      }
    }
    return result
  }

  listNativeTaskEpochs(spaceId: string, localAppIds: string[], limit: number, cursor?: { at: number; id: string }, epochIds?: string[], scope?: NativeTaskScope, sidebar?: boolean): TeamEpoch[] {
    const teamIds = this.nativeTaskTeams(spaceId, localAppIds)
    const { scopeFilter, bindings } = this.nativeTaskScope(scope)
    // Filter inside each team's index walk so unrelated work cannot crowd out a page.
    const attention = scope?.attentionSince !== undefined
    const pendingRun = attention || (scope && epochIds !== undefined)
      ? `OR (candidate.lifecycle = 'run' AND candidate.id IN (SELECT value FROM json_each(@attention)))` : ''
    const candidates = attention ? `
      SELECT value AS id FROM json_each(@attention)
      UNION SELECT value FROM json_each(@busy)
      UNION SELECT epoch_id FROM team_epoch_arrivals WHERE team_id = @teamId AND arrived_at > @since
      UNION SELECT e.id FROM team_epochs e INDEXED BY idx_epochs_unfinished
        WHERE e.team_id = @teamId AND e.task_status IS NOT 'completed' AND e.end_reason IS NOT 'completed'
          AND e.end_reason IS NOT 'ended' AND e.end_reason IS NOT 'cleared'
          AND EXISTS (SELECT 1 FROM team_activity a INDEXED BY idx_activity_failed_tasks
            WHERE a.team_id = e.team_id AND a.epoch_id = e.id AND ${openFailure})
      UNION SELECT id FROM team_epochs WHERE team_id = @teamId AND end_reason IN ('completed', 'ended') AND ended_at > @since
      UNION SELECT id FROM team_epochs INDEXED BY idx_epochs_native_recency WHERE team_id = @teamId
        AND ((lifecycle = 'conversation' AND chat_key GLOB 'native:*') OR (lifecycle = 'run' AND first_human_turn_at IS NOT NULL))
        AND COALESCE(last_activity_at, started_at) > @since
    ` : epochIds !== undefined ? 'SELECT DISTINCT value AS id FROM json_each(@epochIds)' : ''
    // CROSS JOIN keeps SQLite from walking every epoch in the team to test ID membership.
    const source = candidates
      ? `(${candidates}) ids CROSS JOIN team_epochs candidate ON candidate.id = ids.id`
      : 'team_epochs candidate INDEXED BY idx_epochs_native_recency'
    // The source index orders by lifecycle before time. Bound each walk before merging by recency.
    const selection = scope?.sidebarCandidates
      ? `team_epochs candidate INDEXED BY idx_epochs_sidebar_sources
         WHERE candidate.team_id = @teamId AND candidate.lifecycle = @lifecycle AND (${sidebarSources})`
      : `${source} WHERE candidate.team_id = @teamId
         AND (${homeTask} ${pendingRun} ${sidebar && epochIds ? `OR (${sidebarSources})` : ''})
         ${sidebar && !epochIds ? "AND NOT (candidate.lifecycle = 'run' AND candidate.trigger_type = 'schedule')" : ''}`
    const walk = this.db.prepare(`SELECT candidate.* FROM ${selection}
        ${scopeFilter}
        ${cursor ? 'AND (COALESCE(candidate.last_activity_at, candidate.started_at), candidate.id) < (@at, @id)' : ''}
      ORDER BY COALESCE(candidate.last_activity_at, candidate.started_at) DESC, candidate.id DESC
      LIMIT @limit`)
    const extra = {
      ...(cursor ? { at: cursor.at, id: cursor.id } : {}),
      ...(epochIds !== undefined ? { epochIds: JSON.stringify(epochIds) } : {}),
      ...bindings,
    }
    const selectedTeams = scope?.attentionTeamId ? teamIds.filter(id => id === scope.attentionTeamId) : teamIds
    const rows = selectedTeams.flatMap(teamId => {
      const params = { ...extra, teamId, limit }
      if (scope?.sidebarCandidates) return ['run', 'conversation'].flatMap(lifecycle => walk.all({ ...params, lifecycle }) as TeamEpochRow[])
      return walk.all({ ...params,
        ...(attention ? { since: scope.attentionSince, busy: JSON.stringify(scope.busyEpochIds?.(teamId) ?? []) } : {}),
      }) as TeamEpochRow[]
    })
    const activityOf = (row: TeamEpochRow) => row.last_activity_at ?? row.started_at
    rows.sort((left, right) => activityOf(right) - activityOf(left) || (left.id < right.id ? 1 : left.id > right.id ? -1 : 0))
    rows.length = Math.min(rows.length, limit)
    return rows.map(row => this.hydrateEpoch(row))
  }

  listNativeTaskParticipation(teamId: string, epochIds: string[], appIds: string[]): NativeTaskParticipation[] {
    if (epochIds.length === 0 || appIds.length === 0) return []
    const rows = this.db.prepare(`SELECT epoch_id, app_id, MAX(at) AS last_at FROM (
        SELECT epoch_id, actor_app_id AS app_id, created_at AS at FROM team_activity
          WHERE team_id = @teamId AND ${visibleActivity} AND epoch_id IN (SELECT value FROM json_each(@epochs)) AND actor_app_id IN (SELECT value FROM json_each(@apps))
        UNION ALL SELECT epoch_id, target_app_id, created_at FROM team_activity
          WHERE team_id = @teamId AND ${visibleActivity} AND epoch_id IN (SELECT value FROM json_each(@epochs)) AND target_app_id IN (SELECT value FROM json_each(@apps))
        UNION ALL SELECT epoch_id, created_by_app_id, updated_at FROM blackboard_tasks
          WHERE team_id = @teamId AND epoch_id IN (SELECT value FROM json_each(@epochs)) AND created_by_app_id IN (SELECT value FROM json_each(@apps))
        UNION ALL SELECT epoch_id, assignee_app_id, updated_at FROM blackboard_tasks
          WHERE team_id = @teamId AND epoch_id IN (SELECT value FROM json_each(@epochs)) AND assignee_app_id IN (SELECT value FROM json_each(@apps))
      ) GROUP BY epoch_id, app_id ORDER BY last_at DESC, app_id ASC`)
      .all({ teamId, epochs: JSON.stringify(epochIds), apps: JSON.stringify(appIds) }) as { epoch_id: string; app_id: string; last_at: number }[]
    return rows.map(row => ({ epochId: row.epoch_id, appId: row.app_id, lastAt: row.last_at }))
  }

  listUnansweredDecisionMembers(teamId: string, epochIds?: string[]): Map<string, string[]> {
    const scope = epochIds === undefined ? '' : 'AND request.epoch_id IN (SELECT value FROM json_each(@epochs))'
    const bindings = { teamId, ...(epochIds === undefined ? {} : { epochs: JSON.stringify(epochIds) }) }
    const waiting = this.db.prepare(`SELECT DISTINCT request.epoch_id, request.actor_app_id
      FROM team_activity request
      JOIN team_members member ON member.team_id = request.team_id AND member.app_id = request.actor_app_id
      JOIN team_epochs epoch ON epoch.team_id = request.team_id AND epoch.id = request.epoch_id
      WHERE request.team_id = @teamId ${scope} AND request.kind = 'decision' AND request.status = 'escalation'
        AND request.ref_id IS NOT NULL
        AND COALESCE(epoch.task_status, 'open') = 'open'
        AND NOT EXISTS (
          SELECT 1 FROM team_activity answer
          WHERE answer.team_id = request.team_id AND answer.epoch_id = request.epoch_id
            AND answer.kind = 'decision' AND answer.status = 'ok' AND answer.ref_id = request.ref_id
        )
      ORDER BY request.epoch_id, request.actor_app_id`).all(bindings) as { epoch_id: string; actor_app_id: string }[]
    const members = new Map<string, string[]>()
    for (const row of waiting) members.set(row.epoch_id, [...(members.get(row.epoch_id) ?? []), row.actor_app_id])
    return members
  }

  getConversationStats(teamId: string, ownAppIds: string[], epochIds?: string[], detailed = true): {
    involved: Set<string>
    outputCounts: Map<string, number>
    unansweredDecisionMembers: Map<string, string[]>
    subtasks: Map<string, { done: number; open: number }>
    teamwork: Set<string>
  } {
    const scope = epochIds === undefined ? '' : ' AND epoch_id IN (SELECT value FROM json_each(@epochs))'
    const bindings = { teamId, own: JSON.stringify(ownAppIds), ...(epochIds === undefined ? {} : { epochs: JSON.stringify(epochIds) }) }
    const involved = ownAppIds.length ? this.db.prepare(`SELECT DISTINCT epoch_id FROM team_activity
      WHERE team_id = @teamId ${scope} AND ${visibleActivity} AND (actor_app_id IN (SELECT value FROM json_each(@own)) OR target_app_id IN (SELECT value FROM json_each(@own)))
      UNION SELECT DISTINCT epoch_id FROM blackboard_tasks WHERE team_id = @teamId ${scope}
      AND (created_by_app_id IN (SELECT value FROM json_each(@own)) OR assignee_app_id IN (SELECT value FROM json_each(@own)))`).all(bindings) as { epoch_id: string }[] : []
    const counts = detailed ? this.db.prepare(`SELECT epoch_id, COUNT(*) AS count FROM (
      SELECT epoch_id, ref FROM blackboard_findings WHERE team_id = @teamId ${scope} AND ref IS NOT NULL AND ref != ''
      UNION SELECT epoch_id, result_ref AS ref FROM blackboard_tasks WHERE team_id = @teamId ${scope} AND result_ref IS NOT NULL AND result_ref != ''
    ) GROUP BY epoch_id`).all(bindings) as { epoch_id: string; count: number }[] : []
    const unansweredDecisionMembers = this.listUnansweredDecisionMembers(teamId, epochIds)
    return {
      involved: new Set(involved.map(row => row.epoch_id)),
      outputCounts: new Map(counts.map(row => [row.epoch_id, row.count])),
      unansweredDecisionMembers,
      ...this.getSubtaskStats(teamId, epochIds),
    }
  }

  getSubtaskStats(teamId: string, epochIds?: string[]): { subtasks: Map<string, { done: number; open: number }>; teamwork: Set<string> } {
    const scope = epochIds === undefined ? '' : ' AND epoch_id IN (SELECT value FROM json_each(@epochs))'
    const bindings = { teamId, ...(epochIds === undefined ? {} : { epochs: JSON.stringify(epochIds) }) }
    const subtasks = this.db.prepare(`SELECT epoch_id, SUM(status = 'done') AS done, SUM(status IN ('pending', 'in_progress', 'blocked')) AS open
      FROM blackboard_tasks WHERE team_id = @teamId ${scope} GROUP BY epoch_id`).all(bindings) as { epoch_id: string; done: number; open: number }[]
    const teamwork = this.db.prepare(`SELECT DISTINCT epoch_id FROM team_activity
      WHERE team_id = @teamId ${scope} AND ${visibleActivity} AND kind IN ('message', 'reply')
        AND (actor_app_id NOT IN (SELECT app_id FROM team_members WHERE team_id = @teamId AND is_lead = 1)
          OR target_app_id NOT IN (SELECT app_id FROM team_members WHERE team_id = @teamId AND is_lead = 1))`).all(bindings) as { epoch_id: string }[]
    return {
      subtasks: new Map(subtasks.map(row => [row.epoch_id, { done: row.done, open: row.open }])),
      teamwork: new Set(teamwork.map(row => row.epoch_id)),
    }
  }

  listOutputRefs(teamId: string, page: { offset: number; limit: number; producers?: string[] } & TeamOutputFilter): {
    rows: Array<{ epochId: string; appId: string; ref: string; at: number }>
    total: number
  } {
    const only = (column: string) => page.producers ? ` AND ${column} IN (SELECT value FROM json_each(@producers))` : ''
    // One row per (run, ref); SQLite takes the bare columns from the latest declaration.
    const declared = `SELECT epoch_id, ref, app_id, MAX(at) AS at FROM (
      SELECT epoch_id, ref, author_app_id AS app_id, created_at AS at FROM blackboard_findings
        WHERE team_id = @teamId AND ref IS NOT NULL AND ref != ''${only('author_app_id')}
      UNION ALL SELECT epoch_id, result_ref, assignee_app_id, updated_at FROM blackboard_tasks
        WHERE team_id = @teamId AND result_ref IS NOT NULL AND result_ref != '' AND assignee_app_id IS NOT NULL${only('assignee_app_id')}
    ) GROUP BY epoch_id, ref`
    const conditions: string[] = []
    if (page.since !== undefined) conditions.push('at >= @since')
    if (page.text) {
      // The file name is what follows the last separator of the ref.
      const name = `substr(ref, length(rtrim(ref, replace(replace(replace(ref, '/', ''), '\\', ''), ':', ''))) + 1)`
      const byTask = page.textEpochIds?.length ? ' OR epoch_id IN (SELECT value FROM json_each(@textEpochs))' : ''
      conditions.push(`(${name} LIKE @text ESCAPE '\\' OR app_id IN (SELECT app_id FROM team_members WHERE team_id = @teamId AND member_name LIKE @text ESCAPE '\\')${byTask})`)
    }
    const matched = conditions.length ? `SELECT * FROM (${declared}) WHERE ${conditions.join(' AND ')}` : declared
    const bindings = {
      teamId,
      ...(page.producers ? { producers: JSON.stringify(page.producers) } : {}),
      ...(page.since !== undefined ? { since: page.since } : {}),
      ...(page.text ? { text: `%${page.text.replace(/[\\%_]/g, '\\$&')}%` } : {}),
      ...(page.text && page.textEpochIds?.length ? { textEpochs: JSON.stringify(page.textEpochIds) } : {}),
    }
    // Keep the count even when an older page has disappeared since the last read.
    const rows = this.db.prepare(`WITH matches AS MATERIALIZED (${matched}),
        page AS (SELECT * FROM matches ORDER BY at DESC, epoch_id, ref LIMIT @limit OFFSET @offset)
      SELECT page.*, counts.total FROM (SELECT COUNT(*) AS total FROM matches) counts LEFT JOIN page ON 1
      ORDER BY at DESC, epoch_id, ref`)
      .all({ ...bindings, limit: page.limit, offset: page.offset }) as Array<{ epoch_id: string | null; ref: string; app_id: string; at: number; total: number }>
    return { rows: rows.flatMap(row => row.epoch_id === null ? [] : [{ epochId: row.epoch_id, appId: row.app_id, ref: row.ref, at: row.at }]), total: rows[0].total }
  }

  listActivityByTeam(teamId: string): TeamActivity[] {
    return (this.stmtListActivityByTeam.all(teamId) as TeamActivityRow[]).map(rowToActivity)
  }

  countActivityByEpoch(teamId: string, epochId: string): number {
    return (this.stmtCountActivityByEpoch.get(teamId, epochId) as { n: number }).n
  }

  // ── team_tool_audit ─────────────────────────────

  insertToolAudit(entry: TeamToolAudit): void {
    this.stmtInsertToolAudit.run({
      id: entry.id,
      team_id: entry.teamId,
      epoch_id: entry.epochId,
      app_id: entry.appId,
      actor_app_id: entry.actorAppId,
      external: entry.external ? 1 : 0,
      tool_name: entry.toolName,
      detail: entry.detail,
      decision: entry.decision,
      reason: entry.reason,
      created_at: entry.createdAt,
    })
  }

  /** Newest first. `appId` narrows to one member; omit for the whole office. */
  listToolAudit(teamId: string, options?: { appId?: string; limit?: number }): TeamToolAudit[] {
    const limit = options?.limit ?? 200
    const rows = options?.appId
      ? (this.stmtListToolAuditByApp.all(teamId, options.appId, limit) as TeamToolAuditRow[])
      : (this.stmtListToolAuditByTeam.all(teamId, limit) as TeamToolAuditRow[])
    return rows.map(rowToToolAudit)
  }

  /** Drop rows older than a cutoff. The record is for review, not forever. */
  pruneToolAudit(olderThan: number): number {
    return this.stmtPruneToolAudit.run(olderThan).changes
  }

  // ── team_epochs ─────────────────────────────────

  private hydrateEpoch(row: TeamEpochRow): TeamEpoch {
    const epoch = rowToEpoch(row)
    if (row.task_status === 'open' && row.end_reason === 'ended' && row.ended_at !== null &&
        row.task_updated_at != null && row.task_updated_at > row.ended_at) {
      epoch.endedAt = null
      epoch.endReason = null
    }
    return { ...epoch, workItem: workItemFromRow(row) }
  }

  updateWorkItem(epochId: string, patch: Partial<Pick<TeamWorkItem, 'title' | 'status' | 'createdBy' | 'entryAppId' | 'endedBy'>>): void {
    updateWorkItem(this.db, epochId, patch)
  }

  beginDisposal(teamId: string): () => void {
    this.disposalHolds.set(teamId, (this.disposalHolds.get(teamId) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const remaining = (this.disposalHolds.get(teamId) ?? 1) - 1
      if (remaining > 0) this.disposalHolds.set(teamId, remaining)
      else this.disposalHolds.delete(teamId)
    }
  }

  insertEpoch(epoch: TeamEpoch, triggerType: TeamRunTriggerType = 'manual'): void {
    if (this.disposalHolds.has(epoch.teamId)) throw new Error('This team is being removed; new work cannot be created.')
    this.db.transaction(() => this.insertEpochRecord(epoch, triggerType))()
  }

  private insertEpochRecord(epoch: TeamEpoch, triggerType: TeamRunTriggerType): void {
    this.stmtInsertEpoch.run({
      id: epoch.id,
      team_id: epoch.teamId,
      started_at: epoch.startedAt,
      ended_at: epoch.endedAt,
      end_reason: epoch.endReason,
      summary: epoch.summary,
      trigger_type: triggerType,
      lifecycle: epoch.lifecycle ?? 'run',
      chat_key: epoch.chatKey ?? null,
      title: epoch.title ?? null,
      outcome: epoch.outcome ?? null,
      last_activity_at: epoch.lastActivityAt ?? epoch.startedAt,
      first_human_turn_at: epoch.firstHumanTurnAt ?? null,
    })
    applyWorkItem(this.db, epoch)
  }

  /** Stamp a turn entering this epoch, so a list of work can sort by recency. */
  touchEpoch(epochId: string, at: number): void {
    this.stmtTouchEpoch.run({ id: epochId, at })
  }

  markRunHumanTurn(epochId: string, at: number): boolean {
    return this.stmtMarkRunHumanTurn.run({ id: epochId, at }).changes > 0
  }

  getTaskTitles(tasks: readonly { teamId: string; epochId: string }[]): (string | undefined)[] {
    const titles = new Array<string | undefined>(tasks.length).fill(undefined)
    if (!tasks.length) return titles
    const statement = this.stmtTaskTitles ??= this.db.prepare(`
      SELECT ref.key AS position, substr(COALESCE(NULLIF(trim(e.task_title), ''), e.title), 1, 256) AS title
      FROM json_each(?) ref CROSS JOIN team_epochs e ON e.id = json_extract(ref.value, '$.epochId')
        AND e.team_id = json_extract(ref.value, '$.teamId') JOIN teams t ON t.id = e.team_id
    `)
    for (const row of statement.iterate(JSON.stringify(tasks)) as Iterable<{ position: number; title: string | null }>) {
      if (!this.disposalHolds.has(tasks[row.position].teamId)) titles[row.position] = row.title?.trim() || undefined
    }
    return titles
  }

  getEpochById(epochId: string): TeamEpoch | null {
    const row = this.stmtGetEpochById.get(epochId) as TeamEpochRow | undefined
    return row ? this.hydrateEpoch(row) : null
  }

  /** Seal an epoch: stamp its end time, reason, archival summary, and outcome. */
  endEpoch(
    epochId: string,
    endedAt: number,
    endReason: EpochEndReason,
    summary: string | null,
    outcome?: EpochOutcome | null
  ): void {
    this.stmtEndEpoch.run({
      id: epochId,
      ended_at: endedAt,
      end_reason: endReason,
      summary,
      outcome: outcome ?? null,
    })
  }

  /** Rename a conversation epoch (null clears the title back to a derived label). */
  renameEpoch(epochId: string, title: string | null): void {
    this.stmtRenameEpoch.run({ id: epochId, title })
    updateWorkItem(this.db, epochId, { title })
  }

  // Compare the merged state, not a snapshot that may omit or carry stale work metadata.
  private rememberArrival(epoch: TeamEpoch, previous?: TeamEpochRow): void {
    const row = this.stmtGetEpochById.get(epoch.id) as TeamEpochRow
    if (row.lifecycle === 'run' ? row.first_human_turn_at == null : !row.chat_key?.startsWith('native:')) return
    if (previous && previous.ended_at === row.ended_at && previous.end_reason === row.end_reason &&
        (previous.last_activity_at ?? previous.started_at) === (row.last_activity_at ?? row.started_at) &&
        previous.task_status === row.task_status && previous.task_created_by === row.task_created_by &&
        previous.lifecycle === row.lifecycle && previous.chat_key === row.chat_key &&
        (previous.first_human_turn_at == null) === (row.first_human_turn_at == null)) return
    this.db.prepare(`INSERT INTO team_epoch_arrivals (epoch_id, team_id, arrived_at) VALUES (?, ?, ?)
      ON CONFLICT(epoch_id) DO UPDATE SET arrived_at = excluded.arrived_at`).run(row.id, row.team_id, Date.now())
  }

  /**
   * Idempotent whole-row apply of a replicated epoch. Insert when absent;
   * otherwise overwrite the mutable fields so a re-delivered or later write
   * converges (single writer = the office authority; later write wins).
   */
  upsertEpoch(epoch: TeamEpoch, triggerType?: TeamRunTriggerType): void {
    this.db.transaction(() => this.upsertEpochRecord(epoch, triggerType))()
  }

  private upsertEpochRecord(epoch: TeamEpoch, triggerType?: TeamRunTriggerType): void {
    const existing = this.stmtGetEpochById.get(epoch.id) as TeamEpochRow | undefined
    if (!existing) {
      this.insertEpoch(epoch, triggerType ?? epoch.triggerType ?? 'manual')
      this.rememberArrival(epoch)
      return
    }
    if (existing.team_id !== epoch.teamId) {
      console.warn('[TeamStore] Ignored epoch write for a different team', { teamId: epoch.teamId, epochId: epoch.id })
      return
    }
    // Clearing is an irreversible context boundary, unlike completing a task.
    if (existing.end_reason === 'cleared' && epoch.endReason !== 'cleared') {
      console.warn('[TeamStore] Ignored stale epoch write after clear', { teamId: epoch.teamId, epochId: epoch.id })
      return
    }
    // Older peers can rename a closed task without knowing who ended it.
    if (existing.task_status === 'completed' && epoch.workItem?.status === 'completed' &&
        existing.end_reason === 'ended' && epoch.endReason === 'ended' &&
        existing.ended_at !== null && existing.ended_at === epoch.endedAt && epoch.workItem.endedBy == null) {
      epoch = { ...epoch, workItem: { ...epoch.workItem, endedBy: workItemFromRow(existing)?.endedBy ?? null } }
    }
    // Task closure and its seal share a version. Execution-only pauses and finishes do not.
    const applied = applyWorkItem(this.db, epoch)
    const staleEnd = applied === 'stale' && epoch.endReason !== 'cleared' &&
      (existing.task_status === 'completed' || epoch.workItem?.status === 'completed')
    this.db
      .prepare(
        `UPDATE team_epochs
           SET started_at = MIN(started_at, COALESCE(@started_at, started_at)),
               ended_at = @ended_at, end_reason = @end_reason, summary = @summary,
               title = @title, outcome = @outcome, chat_key = @chat_key,
               lifecycle = @lifecycle,
               last_activity_at = MAX(COALESCE(last_activity_at, 0), @last_activity_at),
               first_human_turn_at = MIN(COALESCE(first_human_turn_at, @first_human_turn_at), COALESCE(@first_human_turn_at, first_human_turn_at))
         WHERE id = @id`
      )
      .run({
        id: epoch.id,
        // A joiner shadows the host's open epoch with its arrival time, and either side may send its row on; the earliest start is the real one.
        // Under MIN a bad start from a peer would stick for good, so only a real time counts.
        started_at: Number.isFinite(epoch.startedAt) && epoch.startedAt > 0 ? epoch.startedAt : null,
        ended_at: staleEnd ? existing.ended_at : epoch.endedAt,
        end_reason: staleEnd ? existing.end_reason : epoch.endReason,
        summary: staleEnd ? existing.summary : epoch.summary,
        title: epoch.title ?? null,
        outcome: staleEnd ? existing.outcome ?? null : epoch.outcome ?? null,
        chat_key: epoch.chatKey ?? null,
        lifecycle: epoch.lifecycle ?? 'run',
        // Every other field is "later write wins", but activity is monotonic and
        // both sides stamp it: a node serving its own member's turn must not have
        // that erased by an authority row that predates it.
        last_activity_at: epoch.lastActivityAt ?? epoch.startedAt,
        // Both sides may stamp a person's first turn; the earliest stands and a
        // null from a peer never clears it.
        first_human_turn_at: epoch.firstHumanTurnAt ?? null,
      })
    this.rememberArrival(epoch, existing)
  }

  /** Reopen a sealed epoch (reversible-seal wake): clear ended_at/end_reason, keep summary. */
  reopenEpoch(epochId: string): void {
    this.stmtReopenEpoch.run(epochId)
  }

  getEpochSummaryStats(teamId: string): Map<string, { taskCount: number; doneCount: number; lastActivityAt: number }> {
    const rows = this.db.prepare(`SELECT epoch_id, SUM(task_count) AS taskCount,
      SUM(done_count) AS doneCount, MAX(last_activity_at) AS lastActivityAt FROM (
      SELECT epoch_id, COUNT(*) AS task_count, SUM(status = 'done') AS done_count,
        MAX(updated_at) AS last_activity_at FROM blackboard_tasks WHERE team_id = ? GROUP BY epoch_id
      UNION ALL SELECT epoch_id, 0, 0, MAX(created_at) FROM blackboard_findings WHERE team_id = ? GROUP BY epoch_id
    ) GROUP BY epoch_id`).all(teamId, teamId) as { epoch_id: string; taskCount: number; doneCount: number; lastActivityAt: number }[]
    return new Map(rows.map(row => [row.epoch_id, row]))
  }

  getLatestEpochForTeam(teamId: string): TeamEpoch | null {
    const row = this.db.prepare('SELECT * FROM team_epochs WHERE team_id = ? ORDER BY started_at DESC, id DESC LIMIT 1').get(teamId) as TeamEpochRow | undefined
    return row ? this.hydrateEpoch(row) : null
  }

  listEpochsById(teamId: string, epochIds: string[]): TeamEpoch[] {
    if (!epochIds.length) return []
    const rows = this.db.prepare(`SELECT e.* FROM json_each(?) ids CROSS JOIN team_epochs e ON e.id = ids.value
      WHERE e.team_id = ? ORDER BY e.started_at DESC, e.rowid`).all(JSON.stringify([...new Set(epochIds)]), teamId) as TeamEpochRow[]
    return rows.map(row => this.hydrateEpoch(row))
  }

  listEpochPage(teamId: string, limit: number, before?: { at: number; id: string }): TeamEpoch[] {
    const rows = this.db.prepare(`SELECT * FROM team_epochs WHERE team_id = @teamId
      ${before ? 'AND (COALESCE(last_activity_at, started_at), id) < (@at, @id)' : ''}
      ORDER BY COALESCE(last_activity_at, started_at) DESC, id DESC LIMIT @limit`)
      .all({ teamId, limit, ...before }) as TeamEpochRow[]
    return rows.map(row => this.hydrateEpoch(row))
  }

  listEpochsByTeam(teamId: string): TeamEpoch[] {
    return (this.stmtListEpochsByTeam.all(teamId) as TeamEpochRow[]).map(row => this.hydrateEpoch(row))
  }

  /** The team's open (not-yet-sealed) epoch, or null when idle. */
  getCurrentEpochForTeam(teamId: string): TeamEpoch | null {
    const row = this.stmtGetCurrentEpochForTeam.get(teamId) as TeamEpochRow | undefined
    return row ? this.hydrateEpoch(row) : null
  }

  /** The open 'conversation' epoch for a (team, chat), or null. */
  getLatestConversationEpoch(teamId: string, chatKey: string): TeamEpoch | null {
    const row = this.db.prepare(`SELECT * FROM team_epochs WHERE team_id = ? AND chat_key = ? AND lifecycle = 'conversation' ORDER BY started_at DESC, id DESC LIMIT 1`).get(teamId, chatKey) as TeamEpochRow | undefined
    return row ? this.hydrateEpoch(row) : null
  }

  getOpenConversationEpoch(teamId: string, chatKey: string): TeamEpoch | null {
    const row = this.stmtGetOpenConversationEpoch.get(teamId, chatKey) as TeamEpochRow | undefined
    return row ? this.hydrateEpoch(row) : null
  }

  /** All open 'conversation' epochs of a team, newest first. */
  listOpenConversationEpochs(teamId: string): TeamEpoch[] {
    return (this.stmtListOpenConversationEpochs.all(teamId) as TeamEpochRow[]).map(row => this.hydrateEpoch(row))
  }

  /** All open epochs (run + conversation) of a team, newest first. */
  listOpenEpochs(teamId: string): TeamEpoch[] {
    return (this.stmtListOpenEpochs.all(teamId) as TeamEpochRow[]).map(row => this.hydrateEpoch(row))
  }

  // ── team_checks ─────────────────────────────────

  upsertCheck(check: TeamCheck): void {
    this.stmtUpsertCheck.run({
      id: check.id,
      team_id: check.teamId,
      epoch_id: check.epochId,
      target_app_id: check.targetAppId,
      created_by_app_id: check.createdByAppId,
      instruction: check.instruction,
      external: check.origin ? CHECK_ORIGIN_CODE[check.origin] : 0,
      schedule_json: JSON.stringify(check.schedule),
      run_count: check.runCount,
      created_at: check.createdAt,
      updated_at: check.updatedAt,
      last_run_at: check.lastRunAt,
    })
  }

  getCheckById(checkId: string): TeamCheck | null {
    const row = this.stmtGetCheckById.get(checkId) as TeamCheckRow | undefined
    return row ? rowToCheck(row) : null
  }

  deleteCheck(checkId: string): boolean {
    return this.stmtDeleteCheck.run(checkId).changes > 0
  }

  listChecksByEpoch(teamId: string, epochId: string): TeamCheck[] {
    return (this.stmtListChecksByEpoch.all(teamId, epochId) as TeamCheckRow[]).map(rowToCheck)
  }

  countChecksByEpochs(teamId: string, epochIds: string[]): Map<string, number> {
    const rows = this.db.prepare(`SELECT epoch_id, COUNT(*) AS count FROM team_checks
      WHERE team_id = ? AND epoch_id IN (SELECT value FROM json_each(?)) GROUP BY epoch_id`)
      .all(teamId, JSON.stringify(epochIds)) as Array<{ epoch_id: string; count: number }>
    return new Map(rows.map(row => [row.epoch_id, row.count]))
  }

  listChecksByTeam(teamId: string): TeamCheck[] {
    return (this.stmtListChecksByTeam.all(teamId) as TeamCheckRow[]).map(rowToCheck)
  }

  listAllChecks(): TeamCheck[] {
    return (this.stmtListAllChecks.all() as TeamCheckRow[]).map(rowToCheck)
  }

  /** Returns the removed rows so the caller can tear down their alarms. */
  deleteChecksByEpoch(teamId: string, epochId: string): TeamCheck[] {
    const removed = this.listChecksByEpoch(teamId, epochId)
    if (removed.length > 0) {
      this.db.prepare(`DELETE FROM team_checks WHERE team_id = ? AND epoch_id = ?`).run(teamId, epochId)
    }
    return removed
  }

  // ── team_triggers ───────────────────────────────

  insertTrigger(trigger: TeamTrigger): void {
    this.stmtInsertTrigger.run({
      id: trigger.id,
      team_id: trigger.teamId,
      source_type: trigger.sourceType,
      config_json: JSON.stringify(trigger.config ?? {}),
      enabled: trigger.enabled ? 1 : 0,
      created_at: trigger.createdAt,
    })
  }

  updateTrigger(id: string, patch: { config?: TeamTrigger['config']; enabled?: boolean }): void {
    const sets: string[] = []
    const params: Record<string, unknown> = { id }
    if (patch.config !== undefined) {
      sets.push('config_json = @config_json')
      params.config_json = JSON.stringify(patch.config)
    }
    if (patch.enabled !== undefined) {
      sets.push('enabled = @enabled')
      params.enabled = patch.enabled ? 1 : 0
    }
    if (sets.length === 0) return
    this.db.prepare(`UPDATE team_triggers SET ${sets.join(', ')} WHERE id = @id`).run(params)
  }

  deleteTrigger(id: string): boolean {
    return this.stmtDeleteTrigger.run(id).changes > 0
  }

  deleteTriggersByTeam(teamId: string): void {
    this.stmtDeleteTriggersByTeam.run(teamId)
  }

  getTriggerById(id: string): TeamTrigger | null {
    const row = this.stmtGetTriggerById.get(id) as TeamTriggerRow | undefined
    return row ? rowToTrigger(row) : null
  }

  listTriggersByTeam(teamId: string): TeamTrigger[] {
    return (this.stmtListTriggersByTeam.all(teamId) as TeamTriggerRow[]).map(rowToTrigger)
  }

  listAllEnabledTriggers(): TeamTrigger[] {
    return (this.stmtListAllEnabledTriggers.all() as TeamTriggerRow[]).map(rowToTrigger)
  }
}
