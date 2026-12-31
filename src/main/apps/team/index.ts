/**
 * apps/team -- Public API
 *
 * Persistence + service layer for Digital Teams. Owns team tables, store
 * singleton, and service singleton; re-exports types for consumers.
 */

import type { DatabaseManager } from '../../platform/store'
import { TeamStore } from './store'
import { MIGRATION_NAMESPACE, migrations } from './migrations'
import { createTeamService, proposeMembersViaSdk } from './service'
import { reconcileCoordinatorIdentity } from './coordinator-identity'
import { reportableTeamName } from './reporting-name'
import type { TeamService, TeamServiceDeps } from './service'
import type { AppManagerService } from '../manager'
import type { TeamRuntime } from '../runtime/team'

// Re-exports for consumers.
export type {
  TeamStore,
  Team,
  TeamMember,
  TeamEdge,
  BlackboardTask,
  BlackboardFinding,
  TeamEpoch,
  TeamStatus,
  TaskStatus,
  EpochEndReason,
  MemberSourcing,
  CollabMode,
  EscalationRouting,
  TeamFieldUpdate,
  MemberFieldUpdate,
  TaskPatch,
  TeamCheck,
  TeamCheckSchedule,
  TeamCheckView,
  TeamDelegatedPolicy,
  UpdateTeamMemberInput,
} from './types'

export type { TeamService, TeamServiceDeps } from './service'
// Only dissolution proves deletion; leaving a joined office also purges its local replica.
export { onTeamDissolved } from './service'
export { onJoinedOfficePurged } from './store'
export type { TeamParticipants, ParticipantExecution } from './participants'
export type { ParticipantService, ParticipantSource, CollaborationCaller, ParticipantMaintenance, ParticipantMaintenanceScope } from './participant-service'
export { participantName } from './participant-names'
export { reportableTeamName }
// One persisted member policy for local delivery, HTTP and the office authority.
export { createScopeGate, parseOfficeScope, type ScopeGate } from './scope-gate'
export type { CollaborationSourceBinding, CollaborationSourceBindings } from './source-bindings'
export type { TeamParticipant } from '../../../shared/apps/team-types'
export { getWorkMember, findWorkMember, listWorkMembers, isWorkEdgeAllowed, workMemberPrincipalId } from './work-members'
export type { WorkMember } from './work-members'
export type { TeamArtifactGroup, TeamArtifact } from '../../../shared/apps/team-types'

export { MIGRATION_NAMESPACE, migrations } from './migrations'
export { collabReportOwnership, releaseCollaboration, releaseCollaborationsOfApp, releaseRunCollaboration } from './collab-binding'

// ── Module State ──

let storeInstance: TeamStore | null = null
let serviceInstance: TeamService | null = null
let unsubscribeAppRenamed: (() => void) | null = null

export function getTeamStore(): TeamStore | null {
  return storeInstance
}

export function getTeamService(): TeamService | null {
  return serviceInstance
}

/**
 * Name safe to attach to team usage events: formal teams only. A temporary
 * collaboration's display name is derived from its delegation text, so it must
 * not leave the process through telemetry. Reporting failures stay out of the
 * business path.
 */
export function reportingTeamName(teamId: string): string | undefined {
  try {
    return storeInstance ? reportableTeamName(storeInstance.getTeamById(teamId)) : undefined
  } catch (error) {
    console.warn('[Team] Could not read a team name for usage reporting:', error)
    return undefined
  }
}

/**
 * How long the owner's record of borrowed work is kept.
 *
 * Long enough to answer "what has this team been doing with my computer" after
 * a break — a month covers a holiday — and short enough that an office running
 * for years does not carry every command it ever ran.
 */
const TOOL_AUDIT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000

// ── Initialization ──

interface InitTeamStoreDeps {
  db: DatabaseManager
}

export function initTeamStore(deps: InitTeamStoreDeps): TeamStore {
  const start = performance.now()
  console.log('[TeamStore] Initializing...')

  const appDb = deps.db.getAppDatabase()
  deps.db.runMigrations(appDb, MIGRATION_NAMESPACE, migrations)

  const store = new TeamStore(appDb)
  storeInstance = store

  // The record of borrowed work is for review, not for keeping. Pruned once at
  // startup rather than on every write: it is read by a person opening a panel,
  // so nothing depends on the cutoff being exact, and a periodic sweep would
  // buy precision nobody can perceive at the cost of a timer that runs forever.
  try {
    const dropped = store.pruneToolAudit(Date.now() - TOOL_AUDIT_RETENTION_MS)
    if (dropped > 0) console.log(`[TeamStore] Pruned ${dropped} tool-audit rows past retention`)
  } catch (error) {
    // A record that cannot be trimmed is still a usable record.
    console.error('[TeamStore] Tool-audit prune failed:', (error as Error).message)
  }

  const duration = performance.now() - start
  console.log(`[TeamStore] Initialized in ${duration.toFixed(1)}ms`)

  return store
}

export function shutdownTeamStore(): void {
  storeInstance = null
  console.log('[TeamStore] Shutdown complete')
}

// ── Team Service Initialization ──

interface InitTeamServiceDeps {
  store: TeamStore
  appManager: AppManagerService
  getRuntime: () => TeamRuntime | null
  spaces: TeamServiceDeps['spaces']
  listArtifacts: TeamServiceDeps['listArtifacts']
  openArtifact?: TeamServiceDeps['openArtifact']
  proposeMembersFromGoal?: TeamServiceDeps['proposeMembersFromGoal']
  getTriggerSync?: TeamServiceDeps['getTriggerSync']
  reportRoster?: TeamServiceDeps['reportRoster']
  captureDissolvedRoster?: TeamServiceDeps['captureDissolvedRoster']
  onTeamDeleted?: TeamServiceDeps['onTeamDeleted']
  // Federation egress hooks: roster/membership/lifecycle mutations are projected
  // to office peers by the injected federation layer (the service itself imports
  // no federation). Optional — absent in a non-federated build.
  onRosterMutated?: TeamServiceDeps['onRosterMutated']
  onParticipantCreated?: TeamServiceDeps['onParticipantCreated']
  onMemberProfileChanged?: TeamServiceDeps['onMemberProfileChanged']
  onMemberRenamed?: TeamServiceDeps['onMemberRenamed']
  onRunStateChanged?: TeamServiceDeps['onRunStateChanged']
  onMemberRemoved?: TeamServiceDeps['onMemberRemoved']
  onOfficeDissolved?: TeamServiceDeps['onOfficeDissolved']
  hasIssuedInvite?: TeamServiceDeps['hasIssuedInvite']
  onOfficeViewed?: TeamServiceDeps['onOfficeViewed']
  getPendingEscalations?: TeamServiceDeps['getPendingEscalations']
  describeChatKey?: TeamServiceDeps['describeChatKey']
  getViewerIdentity?: TeamServiceDeps['getViewerIdentity']
  getOrganizationOwner?: TeamServiceDeps['getOrganizationOwner']
  checkLocalModel?: TeamServiceDeps['checkLocalModel']
  getConversationMember?: TeamServiceDeps['getConversationMember']
  isConversationBusy?: TeamServiceDeps['isConversationBusy']
}

export function initTeamService(deps: InitTeamServiceDeps): TeamService {
  const start = performance.now()
  console.log('[TeamService] Initializing...')

  const service = createTeamService({
    store: deps.store,
    appManager: deps.appManager,
    getRuntime: deps.getRuntime,
    spaces: deps.spaces,
    listArtifacts: deps.listArtifacts,
    openArtifact: deps.openArtifact,
    proposeMembersFromGoal: deps.proposeMembersFromGoal ?? proposeMembersViaSdk,
    getTriggerSync: deps.getTriggerSync,
    reportRoster: deps.reportRoster,
    captureDissolvedRoster: deps.captureDissolvedRoster,
    onTeamDeleted: deps.onTeamDeleted,
    onRosterMutated: deps.onRosterMutated,
    onParticipantCreated: deps.onParticipantCreated,
    onMemberProfileChanged: deps.onMemberProfileChanged,
    onMemberRenamed: deps.onMemberRenamed,
    onRunStateChanged: deps.onRunStateChanged,
    onMemberRemoved: deps.onMemberRemoved,
    onOfficeDissolved: deps.onOfficeDissolved,
    hasIssuedInvite: deps.hasIssuedInvite,
    onOfficeViewed: deps.onOfficeViewed,
    getPendingEscalations: deps.getPendingEscalations,
    describeChatKey: deps.describeChatKey,
    getViewerIdentity: deps.getViewerIdentity,
    getOrganizationOwner: deps.getOrganizationOwner,
    checkLocalModel: deps.checkLocalModel,
    getConversationMember: deps.getConversationMember,
    isConversationBusy: deps.isConversationBusy,
  })
  serviceInstance = service
  unsubscribeAppRenamed = deps.appManager.onAppRenamed((appId, previousName, name, naming) =>
    service.followAppRename(appId, previousName, name, naming))
  reconcileCoordinatorIdentity(deps.store, deps.appManager)

  const duration = performance.now() - start
  console.log(`[TeamService] Initialized in ${duration.toFixed(1)}ms`)
  return service
}

export function shutdownTeamService(): void {
  unsubscribeAppRenamed?.()
  unsubscribeAppRenamed = null
  serviceInstance = null
  console.log('[TeamService] Shutdown complete')
}



export type { RecipientAddress, RecipientFences } from './recipient-fences'

export { releaseParticipantWorkspaces } from './participant-resources'
