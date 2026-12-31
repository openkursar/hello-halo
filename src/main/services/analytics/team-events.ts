/**
 * Team usage telemetry — event contract shared by roster, run and communication
 * collection points. Identity/name fields are ordinary sensitive keys, gated by
 * the enterprise variant's `allowedSensitiveFields`.
 */

import { analytics } from './analytics.service'
import { analyticsEventId as teamEventId } from './event-id'
import { AnalyticsEvents } from './types'
import { hasRecipientName, hasTeamName } from './reporting-names'

export { teamEventId }
export const TEAM_REPORTING_SCHEMA_VERSION = 1

export type TeamRosterStatus = 'active' | 'dissolved'
export type TeamRosterChangeReason = 'created' | 'updated' | 'dissolved'
export type TeamRosterMemberType = 'digital_human' | 'system_coordinator'

export interface TeamRosterMember {
  appId: string
  memberName?: string
  isLead: boolean
  memberType: TeamRosterMemberType
}

export interface TeamRosterSnapshotInput {
  teamId: string
  teamName?: string
  teamCreatedAt: number
  teamStatus: TeamRosterStatus
  changeReason: TeamRosterChangeReason
  authorityTerm: number
  rosterRevision: number
  pageIndex: number
  pageCount: number
  /** Safe summary counts for channels that cannot receive member identities. */
  memberCount: number
  leadCount: number
  systemCoordinatorCount: number
  members: readonly TeamRosterMember[]
}

export type TeamMemberRunTriggerType =
  | 'human_message'
  | 'manual_task'
  | 'agent_message'
  | 'schedule'
  | 'event'
  | 'system'
  | 'unknown'

export type TeamMemberRunStatus =
  | 'completed'
  | 'waiting_for_human'
  | 'failed'
  | 'stopped'
  | 'timed_out'

interface TeamMemberRunIdentity {
  teamId: string
  /** Team name at the time of the run; sensitive and optional when unknown. */
  teamName?: string
  appId: string
  runId: string
  epochId?: string
  teamTaskId?: string
  activityId?: string
}

export interface TeamMemberRunStartedInput extends TeamMemberRunIdentity {
  triggerType: TeamMemberRunTriggerType
}

export interface TeamMemberRunFinishedInput extends TeamMemberRunIdentity {
  status: TeamMemberRunStatus
  durationMs: number
}

export type CommunicationScope = 'team' | 'standalone'
export type CommunicationSenderType = 'human' | 'digital_human' | 'api_client'
export type CommunicationRecipientType = 'human' | 'digital_human'
export type CommunicationChannel =
  | 'desktop'
  | 'remote_web'
  | 'mobile_app'
  | 'im'
  | 'http_api'
  | 'team_internal'
  | 'unknown'
export type CommunicationMessageKind = 'message' | 'reply' | 'question' | 'decision'

export interface DigitalHumanCommunicationInput {
  messageId: string
  scope: CommunicationScope
  teamId?: string
  /** Team name at the time of the message; sensitive and team-scope only. */
  teamName?: string
  senderType: CommunicationSenderType
  recipientType: CommunicationRecipientType
  senderAppId?: string
  recipientAppId?: string
  recipientAppName?: string
  channel: CommunicationChannel
  imProvider?: string
  messageKind: CommunicationMessageKind
}

let lastTrackingFailureAt = 0

function warnTrackingFailure(error: unknown): void {
  const now = Date.now()
  if (now - lastTrackingFailureAt < 30_000) return
  lastTrackingFailureAt = now
  console.warn('[Analytics/Team] Event could not be queued:', error)
}

/** Telemetry must never reach a business path; a persistent fault is logged rarely. */
function track(name: string, properties: Record<string, unknown>): void {
  try {
    if (!hasTeamName(properties)) delete properties.teamName
    if (!hasRecipientName(properties) || (properties.scope === 'team' && !properties.teamName)) delete properties.recipientAppName
    void analytics.track(name, properties).catch(warnTrackingFailure)
  } catch (error) {
    warnTrackingFailure(error)
  }
}

export function trackTeamRosterSnapshot(input: TeamRosterSnapshotInput): void {
  track(AnalyticsEvents.TEAM_ROSTER_SNAPSHOT, {
    schemaVersion: TEAM_REPORTING_SCHEMA_VERSION,
    eventId: teamEventId(
      AnalyticsEvents.TEAM_ROSTER_SNAPSHOT,
      input.teamId,
      input.authorityTerm,
      input.rosterRevision,
      input.changeReason,
      input.pageIndex
    ),
    ...input,
  })
}

export function trackTeamMemberRunStarted(input: TeamMemberRunStartedInput): void {
  track(AnalyticsEvents.TEAM_MEMBER_RUN_STARTED, {
    schemaVersion: TEAM_REPORTING_SCHEMA_VERSION,
    eventId: teamEventId(
      AnalyticsEvents.TEAM_MEMBER_RUN_STARTED,
      input.teamId,
      input.appId,
      input.runId
    ),
    ...input,
  })
}

export function trackTeamMemberRunFinished(input: TeamMemberRunFinishedInput): void {
  track(AnalyticsEvents.TEAM_MEMBER_RUN_FINISHED, {
    schemaVersion: TEAM_REPORTING_SCHEMA_VERSION,
    eventId: teamEventId(
      AnalyticsEvents.TEAM_MEMBER_RUN_FINISHED,
      input.teamId,
      input.appId,
      input.runId
    ),
    ...input,
  })
}

export function trackDigitalHumanCommunication(input: DigitalHumanCommunicationInput): void {
  track(AnalyticsEvents.DIGITAL_HUMAN_COMMUNICATION, {
    schemaVersion: TEAM_REPORTING_SCHEMA_VERSION,
    eventId: teamEventId(
      AnalyticsEvents.DIGITAL_HUMAN_COMMUNICATION,
      input.scope,
      input.teamId,
      input.messageId
    ),
    ...input,
  })
}
