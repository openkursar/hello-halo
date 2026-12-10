import type { MemberTurnFate, TeamTurnEndReport } from './team-types'
import type { TranscriptProvenanceMetadata } from '../types/transcript'

export const TEAM_TURN_TIMEOUT_ERROR = 'This team member reached the time limit for one turn.'

export const OWNER_RECEIPT_ACTIVITY_PREFIX = 'owner-receipt:'
export function isOwnerReceiptActivityId(id: string): boolean {
  return id.startsWith(OWNER_RECEIPT_ACTIVITY_PREFIX) && /^[0-9a-f]{64}$/.test(id.slice(OWNER_RECEIPT_ACTIVITY_PREFIX.length))
}

export function validTimeoutMs(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

export type TeamTimeoutNotice = Pick<TranscriptProvenanceMetadata, 'teamTurnTimeouts' | 'teamTurnReceiptWaits' | 'teamTurnOtherEndings'>
export interface SerializedTeamTimeoutNotice extends TeamTimeoutNotice {
  source: 'team-message'
  teamTriggerKind: 'member_stopped'
  fromMemberName: null
}

export function serializeTeamTimeoutNotice(source: unknown, raw: unknown): SerializedTeamTimeoutNotice | undefined {
  const facts = readTeamTimeoutNotice(source, raw)
  return facts ? { source: 'team-message', teamTriggerKind: 'member_stopped', fromMemberName: null, ...facts } : undefined
}

/** Only system-authored turn-end records carry these facts. */
export function readTeamTimeoutNotice(source: unknown, raw: unknown): TeamTimeoutNotice | undefined {
  if (source !== 'team-message' || !raw || typeof raw !== 'object') return undefined
  const meta = raw as Record<string, unknown>
  if (meta.teamTriggerKind !== 'member_stopped' || meta.fromMemberName !== null) return undefined
  const { teamTurnTimeouts = [], teamTurnReceiptWaits = [], teamTurnOtherEndings = [] } = meta
  if (!Array.isArray(teamTurnTimeouts) || !Array.isArray(teamTurnReceiptWaits) || !Array.isArray(teamTurnOtherEndings)
    || !(teamTurnTimeouts.length || teamTurnReceiptWaits.length)
    || teamTurnTimeouts.length + teamTurnReceiptWaits.length + teamTurnOtherEndings.length > 12) return undefined
  const name = (value: unknown): value is string => typeof value === 'string' && !!value.trim() && value.length <= 256
  const result: TeamTimeoutNotice = {}
  for (const fact of teamTurnTimeouts) {
    if (!name(fact?.memberName) || (fact.timeoutMs !== undefined && !validTimeoutMs(fact.timeoutMs))) return undefined
    ;(result.teamTurnTimeouts ??= []).push({ memberName: fact.memberName, ...(fact.timeoutMs !== undefined ? { timeoutMs: fact.timeoutMs } : {}) })
  }
  for (const fact of teamTurnReceiptWaits) {
    if (!name(fact?.memberName) || !validTimeoutMs(fact.receiptWaitMs)) return undefined
    ;(result.teamTurnReceiptWaits ??= []).push({ memberName: fact.memberName, receiptWaitMs: fact.receiptWaitMs })
  }
  for (const fact of teamTurnOtherEndings) {
    if (!name(fact?.memberName) || !['stopped', 'error', 'ended', 'never_ran'].includes(fact.kind)) return undefined
    ;(result.teamTurnOtherEndings ??= []).push({ memberName: fact.memberName, kind: fact.kind })
  }
  return result
}

export function hasTeamDeadline(fate: MemberTurnFate): boolean {
  return fate.kind === 'timeout' || (fate.kind === 'error' && validTimeoutMs(fate.receiptWaitMs))
}

export function teamTimeoutNotice(report?: TeamTurnEndReport | null): TeamTimeoutNotice | undefined {
  if (!report || !report.receiptWaits?.length && !report.endings.some(({ fate }) => hasTeamDeadline(fate))) return undefined
  const result: TeamTimeoutNotice = report.receiptWaits?.length ? { teamTurnReceiptWaits: report.receiptWaits } : {}
  for (const { memberName, fate } of report.endings) {
    if (fate.kind === 'timeout') (result.teamTurnTimeouts ??= []).push({ memberName, ...(validTimeoutMs(fate.timeoutMs) ? { timeoutMs: fate.timeoutMs } : {}) })
    else if (fate.kind === 'error' && validTimeoutMs(fate.receiptWaitMs)) (result.teamTurnReceiptWaits ??= []).push({ memberName, receiptWaitMs: fate.receiptWaitMs })
    else (result.teamTurnOtherEndings ??= []).push({ memberName, kind: fate.kind })
  }
  return result
}
