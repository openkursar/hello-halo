import type Database from 'better-sqlite3'
import type { ActivityStatus, RunUsageSummary, UsageTotal } from '../../../../shared/types/usage'
import { usageId } from './period'
import { totals } from './scope'

type Counts = { total: number; estimated: number; complete: number; partial: number; missing: number }
export const MAX_ACTIVITIES = 2_048

// Archive markers predate the loss table. Only inspect segments when some were actually archived.
export const archivedActivity = `CASE
  WHEN EXISTS(SELECT 1 FROM archive_tokens t WHERE t.activity_id = a.activity_id) THEN 1
  WHEN EXISTS(SELECT 1 FROM archive_segment) THEN EXISTS(SELECT 1 FROM p_segment s JOIN archive_segment USING(segment_id)
    WHERE s.activity_id = a.activity_id)
  ELSE 0 END`
export const ownHistoryLoss = `EXISTS(SELECT 1 FROM usage_history_loss h WHERE h.activity_id = a.activity_id AND h.own)`
export const delegateHistoryLoss = `EXISTS(SELECT 1 FROM usage_history_loss h WHERE h.activity_id = a.activity_id AND h.delegates)`
export const activityMeasures = `a.tokens AS total, a.estimated, a.complete, a.partial,
  a.missing + (${ownHistoryLoss} OR ${archivedActivity}) AS missing, ${delegateHistoryLoss} AS lost_delegates`

// Walk the parent index lazily so even one exceptionally wide branch cannot enqueue unbounded work.
export function usageFamily(db: Database.Database, roots: string[], root: Counts, lostDelegates: boolean, endedAt: number | null) {
  const children = db.prepare<[string], Counts & { id: string; lost_delegates: number; ended_at: number | null }>(
    `SELECT a.activity_id AS id, ${activityMeasures}, a.ended_at FROM p_activity a WHERE a.parent_activity = ?`)
  const seen = new Set(roots)
  const family = { ...root, missing: root.missing + Number(lostDelegates) }
  let end = lostDelegates ? null : endedAt
  for (const parent of seen) {
    for (const child of children.iterate(parent)) {
      if (seen.has(child.id)) continue
      if (seen.size >= MAX_ACTIVITIES) {
        console.warn('[Usage] Collaborator count exceeded the activity limit; showing partial usage', { limit: MAX_ACTIVITIES })
        family.missing++
        return { includingDelegates: totals(family), endedAt: null }
      }
      seen.add(child.id)
      if (end !== null) end = child.ended_at === null || child.lost_delegates ? null : Math.max(end, child.ended_at)
      family.total += child.total
      family.estimated += child.estimated
      family.complete += child.complete
      family.partial += child.partial
      family.missing += child.missing + child.lost_delegates
    }
  }
  return { includingDelegates: seen.size > roots.length || lostDelegates ? totals(family) : undefined, endedAt: end }
}

export function includingDelegates(db: Database.Database, activityId: string, root: Counts, lostDelegates: boolean): UsageTotal | undefined {
  return usageFamily(db, [activityId], root, lostDelegates, null).includingDelegates
}

export function runSummary(db: Database.Database, input: { runId: string }): RunUsageSummary | null {
  const activityId = `run:${usageId(input?.runId)}`
  const run = db.prepare<[string], Counts & { status: ActivityStatus; lost_delegates: number }>(`
    SELECT ${activityMeasures}, a.status FROM p_activity a WHERE a.activity_id = ? AND a.work_kind = 'automation'`).get(activityId)
  if (!run) return null
  return { status: run.status, own: totals(run), includingDelegates: includingDelegates(db, activityId, run, !!run.lost_delegates) }
}
