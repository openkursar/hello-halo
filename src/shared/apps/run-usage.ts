import type { AppStatus } from './app-types'
import type { ActivityOutcome, UsageEndedBy, UsageTrigger } from '../types/usage'

export interface RunUsageResult {
  outcome: Extract<ActivityOutcome, 'succeeded' | 'failed' | 'cancelled' | 'never_ran' | 'unknown'> | 'awaiting'
  endedBy: UsageEndedBy
  reasonCode?: 'missing_connections' | 'setup_failed' | 'stopped_before_send'
  at: number
}

export type RunUsageObservation = {
  appId: string
  appName?: string
  appNameLocalOnly?: boolean
  workspaceId?: string
  trigger?: UsageTrigger
  conversationId?: string
  workKind?: 'team' | 'human_chat'
  teamId?: string
  teamName?: string
  epochId?: string
  teamTaskId?: string
  at: number
} & (
  { kind: 'execution_admitted'; runId: string; executionId: string; resumed: boolean }
  | { kind: 'trigger'; triggerId: string; runId?: string; decision: 'accepted' | 'rejected' | 'skipped' | 'merged'; reasonCode?: string }
  | { kind: 'decision_opened'; runId: string; decisionId: string; questionCount: number }
  | { kind: 'decision_closed'; runId: string; decisionId: string; reason: 'answered' | 'expired' | 'cancelled' | 'superseded' }
  | { kind: 'mid_turn_input'; runId: string; disposition: 'merged' | 'queued' | 'dropped' | 'new_activity' }
  | { kind: 'app_state_changed'; from: AppStatus; to: AppStatus }
)

type EngineResult = Record<string, unknown>

/** Claude Code identifies a stop by its terminal reason; Halo SDK identifies it in its errors. */
export function isStopAcknowledgement(frame: EngineResult): boolean {
  if (frame.subtype !== 'error_during_execution') return false
  if (frame.terminal_reason === 'aborted_streaming' || frame.terminal_reason === 'aborted_tools') return true
  return frame.result === 'Operation was aborted' && Array.isArray(frame.errors)
    && frame.errors.length === 1 && frame.errors[0] === frame.result
}

export function runResultFailed(frame: EngineResult): boolean {
  return frame.is_error === true && frame.subtype !== 'error_max_turns' && frame.subtype !== 'error_interrupted' && !isStopAcknowledgement(frame)
}

/** Only admission returns a receipt; settling it does not depend on a live engine session. */
export type RunUsageObserver = (event: RunUsageObservation) => ((result: RunUsageResult) => void) | void
