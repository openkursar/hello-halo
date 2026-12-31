import type { UsageFact } from '../facts'

export interface FactRow {
  source_run?: string | null; source_seq?: number | null
  seq: number; event_id: string; kind: UsageFact['kind']; v: number
  occurred_at: number; observed_at: number; tz_offset_min: number; time_zone?: string | null
  activity_id: string | null; segment_id: string | null; request_id: string | null
  attempt: number | null; dispatch: number | null; tool_call_id: string | null
  app_dim: number; team_dim: number; workspace_dim: number
  context: string | null; payload: string
}

export function decodeFact(row: FactRow): UsageFact {
  return {
    sourceRun: row.source_run ?? undefined, sourceSeq: row.source_seq ?? undefined,
    eventId: row.event_id, kind: row.kind, v: row.v,
    occurredAt: row.occurred_at, observedAt: row.observed_at, tzOffsetMin: row.tz_offset_min,
    ...(row.time_zone ? { timeZone: row.time_zone } : {}),
    activityId: row.activity_id ?? undefined, segmentId: row.segment_id ?? undefined, requestId: row.request_id ?? undefined,
    attempt: row.attempt ?? undefined, dispatch: row.dispatch ?? undefined, toolCallId: row.tool_call_id ?? undefined,
    context: row.context ? JSON.parse(row.context) : undefined, payload: JSON.parse(row.payload),
  } as UsageFact
}
