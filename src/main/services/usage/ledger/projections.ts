import type Database from 'better-sqlite3'
import type { UsageFact, UsageInterval } from '../facts'
import { localDay, localDaySlices, measureUsage, recordedDayAt, subtractIntervals } from '../metrics'
import { markUsageTokenDayChanged } from './history-changes'

export interface Dimensions { app: number; team: number; workspace: number }

interface CountedModel {
  seq: number; activity_id: string | null; segment_id: string | null; day: string; work_kind: string; model_dim: number
  app_dim: number; team_dim: number; workspace_dim: number; attempt: number; dispatch: number
  tokens: number; estimated: number; coverage: string; outcome: string; ended_at: number
}

type SqlValue = string | number | null
type ActivityDelta = Partial<Record<'started' | 'failed' | 'workMs' | 'added' | 'removed' | 'decisions', number>>
type ActivityTime = UsageInterval & { zone: string | null; offset: number }

export function createProjector(db: Database.Database) {
  const statements = new Map<string, Database.Statement>()
  const statement = (sql: string) => {
    let compiled = statements.get(sql)
    if (!compiled) { compiled = db.prepare(sql); statements.set(sql, compiled) }
    return compiled
  }
  const run = (sql: string, ...parameters: SqlValue[]) => statement(sql).run(...parameters)

  function addActivityDay(day: string, work: string, dims: Dimensions, activity: string | null, at: number, delta: ActivityDelta) {
    const measures = [delta.started ?? 0, delta.failed ?? 0, delta.workMs ?? 0, delta.added ?? 0, delta.removed ?? 0, delta.decisions ?? 0]
    const accumulate = `started = started + excluded.started, failed = failed + excluded.failed, work_ms = work_ms + excluded.work_ms,
      added = added + excluded.added, removed = removed + excluded.removed, decisions = decisions + excluded.decisions`
    run(`INSERT INTO p_daily_activity VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET ${accumulate}`,
      day, work, dims.app, dims.team, dims.workspace, ...measures)
    if (activity) run(`INSERT INTO p_activity_day VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET
      occurred_at = MAX(occurred_at, excluded.occurred_at), ${accumulate}`, day, activity, at, ...measures)
  }

  function setFailure(activity: string | null, failed: boolean) {
    const first = statement(`SELECT d.day, d.occurred_at, d.failed, a.work_kind, a.app_dim, a.team_dim, a.workspace_dim
      FROM p_activity_day d JOIN p_activity a USING(activity_id) WHERE d.activity_id = ? AND d.started = 1`)
      .get(activity) as { day: string; occurred_at: number; failed: number; work_kind: string; app_dim: number; team_dim: number; workspace_dim: number } | undefined
    if (!first || Boolean(first.failed) === failed) return
    addActivityDay(first.day, first.work_kind, { app: first.app_dim, team: first.team_dim, workspace: first.workspace_dim },
      activity, first.occurred_at, { failed: failed ? 1 : -1 })
  }

  function overlapping(activity: string, blocking: boolean, { startedAt, endedAt }: UsageInterval) {
    const previous = statement(`SELECT started_at AS startedAt, ended_at AS endedAt, time_zone AS zone, tz_offset_min AS offset
      FROM p_activity_time WHERE activity_id = ? AND blocking = ? AND started_at <= ?
      ORDER BY started_at DESC LIMIT 1`).get(activity, Number(blocking), startedAt) as ActivityTime | undefined
    const ranges = statement(`SELECT started_at AS startedAt, ended_at AS endedAt, time_zone AS zone, tz_offset_min AS offset
      FROM p_activity_time WHERE activity_id = ? AND blocking = ? AND started_at > ? AND started_at < ?
      ORDER BY started_at`).all(activity, Number(blocking), startedAt, endedAt) as ActivityTime[]
    if (previous && previous.endedAt > startedAt) ranges.unshift(previous)
    return ranges
  }

  function applyTime(activity: string, range: ActivityTime, blocking: boolean, work: string, dims: Dimensions) {
    if (range.endedAt <= range.startedAt) return
    for (const uncovered of subtractIntervals([range], overlapping(activity, blocking, range))) {
      run('INSERT INTO p_activity_time VALUES (?, ?, ?, ?, ?, ?)', activity, Number(blocking), uncovered.startedAt, uncovered.endedAt, range.offset, range.zone)
      const opposite = overlapping(activity, !blocking, uncovered)
      const changes = blocking ? opposite.map(segment => ({ ...segment,
        startedAt: Math.max(segment.startedAt, uncovered.startedAt), endedAt: Math.min(segment.endedAt, uncovered.endedAt),
      })) : subtractIntervals([uncovered], opposite).map(part => ({ ...range, ...part }))
      let total = 0
      for (const change of changes) {
        for (const slice of localDaySlices(change, change.offset, change.zone)) {
          const amount = blocking ? -slice.durationMs : slice.durationMs
          addActivityDay(slice.day, work, dims, activity, slice.startedAt, { workMs: amount })
          total += amount
        }
      }
      if (total) run('UPDATE p_activity SET work_ms = work_ms + ? WHERE activity_id = ?', total, activity)
    }
  }

  function applyActivityTime(activity: string, range: ActivityTime, blocking: boolean) {
    const scope = statement('SELECT work_kind, app_dim, team_dim, workspace_dim FROM p_activity WHERE activity_id = ?').get(activity) as
      { work_kind: string; app_dim: number; team_dim: number; workspace_dim: number } | undefined
    if (scope) applyTime(activity, range, blocking, scope.work_kind, { app: scope.app_dim, team: scope.team_dim, workspace: scope.workspace_dim })
  }

  function earlierDecision(eventId: string, kind: 'decision_opened' | 'decision_closed', seq: number) {
    return statement('SELECT activity_id, occurred_at, day FROM fact WHERE event_id = ? AND kind = ? AND seq < ?')
      .get(eventId, kind, seq) as { activity_id: string | null; occurred_at: number; day: string } | undefined
  }

  function closeDecision(activity: string, startedAt: number, endedAt: number, day: string) {
    run(`UPDATE p_activity SET open_decisions = MAX(0, open_decisions - 1),
      status = CASE WHEN ended_at IS NULL AND open_decisions <= 1 THEN 'running' ELSE status END WHERE activity_id = ?`, activity)
    touchActivity(activity, day, endedAt)
    applyActivityTime(activity, { startedAt, endedAt, zone: null, offset: 0 }, true)
  }

  function countModel(row: CountedModel, sign: 1 | -1, representsAttempt = true) {
    markUsageTokenDayChanged(db, row.day)
    const complete = row.coverage === 'complete' ? sign : 0
    const partial = row.coverage === 'partial' ? sign : 0
    const missing = row.coverage === 'none' && row.outcome === 'succeeded' ? sign : 0
    run(`INSERT INTO p_daily_tokens VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT DO UPDATE SET total = total + excluded.total, estimated = estimated + excluded.estimated,
      complete = complete + excluded.complete, partial = partial + excluded.partial, missing = missing + excluded.missing,
      attempts = attempts + excluded.attempts, retries = retries + excluded.retries, failed = failed + excluded.failed`,
    row.day, row.work_kind, row.app_dim, row.team_dim, row.workspace_dim, row.model_dim, sign * row.tokens,
    sign * row.estimated, complete, partial, missing, representsAttempt ? sign : 0,
    representsAttempt && row.attempt > 1 ? sign : 0, representsAttempt && row.outcome === 'failed' ? sign : 0)
    if (row.activity_id) run(`UPDATE p_activity SET tokens = tokens + ?, estimated = estimated + ?,
      complete = complete + ?, partial = partial + ?, missing = missing + ? WHERE activity_id = ?`,
    sign * row.tokens, sign * row.estimated, complete, partial, missing, row.activity_id)
  }

  function touchActivity(activity: string, day: string, at: number) {
    run(`INSERT INTO p_activity_day (day, activity_id, occurred_at) VALUES (?, ?, ?)
      ON CONFLICT DO UPDATE SET occurred_at = excluded.occurred_at WHERE excluded.occurred_at > occurred_at`, day, activity, at)
    run('UPDATE p_activity SET last_fact_at = ? WHERE activity_id = ? AND last_fact_at < ?', at, activity, at)
  }

  return (fact: UsageFact, seq: number, dims: Dimensions, modelDim: number) => {
    const activity = fact.activityId ?? null
    const segment = fact.segmentId ?? null
    const day = localDay(fact.occurredAt, fact.tzOffsetMin)
    const ctx = fact.context
    const work = ctx?.workKind ?? 'unattributed'
    if (activity && fact.kind !== 'recording_gap') touchActivity(activity, day, fact.occurredAt)
    if (segment) run('UPDATE p_segment SET last_fact_at = ? WHERE segment_id = ? AND last_fact_at < ?', fact.occurredAt, segment, fact.occurredAt)
    switch (fact.kind) {
      case 'activity_started':
        run(`INSERT INTO p_activity (activity_id, execution_id, execution_seq, accepted_at, last_fact_at, work_kind, feature, trigger,
          initiator, channel, run_id, conversation_id, app_dim, team_dim, workspace_dim, status)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running')`, activity, fact.payload.executionId ?? null, seq, fact.payload.acceptedAt, fact.occurredAt,
        work, ctx?.feature ?? null, ctx?.trigger ?? 'system', ctx?.initiator ?? null, ctx?.channel ?? null,
        ctx?.runId ?? null, ctx?.conversationId ?? null, dims.app, dims.team, dims.workspace)
        break
      case 'activity_resumed':
        setFailure(activity, false)
        run(`INSERT INTO p_activity (activity_id, execution_id, execution_seq, accepted_at, last_fact_at, work_kind, feature, trigger,
          initiator, channel, run_id, conversation_id, app_dim, team_dim, workspace_dim, status)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running')
          ON CONFLICT(activity_id) DO UPDATE SET execution_id = excluded.execution_id, execution_seq = excluded.execution_seq,
            ended_at = NULL, ended_by = NULL, status = 'running', trigger = excluded.trigger`, activity, fact.payload.executionId, seq, fact.payload.acceptedAt, fact.occurredAt,
        work, ctx?.feature ?? null, ctx?.trigger ?? 'system', ctx?.initiator ?? null, ctx?.channel ?? null,
        ctx?.runId ?? null, ctx?.conversationId ?? null, dims.app, dims.team, dims.workspace)
        break
      case 'segment_started': {
        const initial = statement('SELECT first_started_at, status, work_kind, app_dim, team_dim, workspace_dim FROM p_activity WHERE activity_id = ?').get(activity) as
          { first_started_at: number | null; status: string; work_kind: string; app_dim: number; team_dim: number; workspace_dim: number } | undefined
        if (initial?.status === 'failed') setFailure(activity, false)
        run(`INSERT INTO p_segment (segment_id, activity_id, execution_id, start_seq, started_at, last_fact_at, tz_offset_min, time_zone)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, segment, activity, fact.payload.executionId, seq, fact.occurredAt, fact.occurredAt, fact.tzOffsetMin, fact.timeZone ?? null)
        run(`UPDATE p_activity SET first_started_at = COALESCE(first_started_at, ?), ended_at = NULL, ended_by = NULL,
          status = 'running', execution_id = ?, execution_seq = ? WHERE activity_id = ?`, fact.occurredAt, fact.payload.executionId, seq, activity)
        if (initial?.first_started_at === null) addActivityDay(day, initial.work_kind,
          { app: initial.app_dim, team: initial.team_dim, workspace: initial.workspace_dim }, activity, fact.occurredAt, { started: 1 })
        break
      }
      case 'segment_ended': {
        const open = statement(`SELECT activity_id, started_at, tz_offset_min, time_zone FROM p_segment
          WHERE segment_id = ? AND ended_at IS NULL`).get(segment) as
          { activity_id: string; started_at: number; tz_offset_min: number; time_zone: string | null } | undefined
        if (!open) break
        const end = Math.max(open.started_at, fact.occurredAt)
        run('UPDATE p_segment SET ended_at = ? WHERE segment_id = ?', end, segment)
        applyActivityTime(open.activity_id, { startedAt: open.started_at, endedAt: end, zone: open.time_zone, offset: open.tz_offset_min }, false)
        break
      }
      case 'activity_ended': {
        const changed = run(`UPDATE p_activity SET ended_at = ?, status = ?, ended_by = ?, execution_id = ?
          WHERE activity_id = ? AND ended_at IS NULL AND (execution_id IS NULL OR execution_id = ?)`,
        fact.occurredAt, fact.payload.outcome, fact.payload.endedBy, fact.payload.executionId, activity, fact.payload.executionId)
        if (changed.changes && fact.payload.outcome === 'failed') setFailure(activity, true)
        break
      }
      case 'activity_linked':
        run('INSERT OR IGNORE INTO p_message VALUES (?, ?, ?)', fact.payload.conversationId, fact.payload.messageId, segment)
        run('UPDATE p_activity SET link_seq = ? WHERE activity_id = ?', seq, activity)
        break
      case 'model_attempt':
      case 'model_dispatch': {
        const request = fact.requestId!
        const attempt = fact.attempt!
        const dispatch = fact.kind === 'model_attempt' ? 0 : fact.dispatch!
        const measured = measureUsage(fact.payload.usage)
        const lookup = 'SELECT * FROM p_model WHERE request_id = ? AND attempt = ?'
        const attributedAttempt = dispatch > 0 ? statement(`${lookup} AND dispatch = 0`).get(request, attempt) as
          (CountedModel & { counted: number }) | undefined : undefined
        if (attributedAttempt?.counted) {
          run('UPDATE p_model SET counted = 0, attempt_tokens = NULL, attempt_started_at = NULL WHERE seq = ?', attributedAttempt.seq)
          countModel(attributedAttempt, -1)
        }
        // Only the final observed dispatch for this model carries the attempt rollup; token accounting keeps every dispatch.
        const previous = dispatch > 0 ? statement(`${lookup} AND model_dim = ? AND attempt_tokens IS NOT NULL LIMIT 1`)
          .get(request, attempt, modelDim) as (CountedModel & { attempt_tokens: number; attempt_started_at: number | null }) | undefined : undefined
        const representsAttempt = !previous || dispatch > previous.dispatch
        const startedAt = fact.payload.startedAt
        const firstStart = previous?.attempt_started_at == null ? startedAt : startedAt === null ? previous.attempt_started_at : Math.min(previous.attempt_started_at, startedAt)
        const attemptTokens = measured.total + (previous?.attempt_tokens ?? 0)
        const alreadyDispatched = dispatch === 0 && Boolean(statement(`${lookup} AND dispatch > 0 LIMIT 1`).get(request, attempt))
        const counted = alreadyDispatched ? 0 : 1
        const row: CountedModel = {
          seq, activity_id: activity ?? attributedAttempt?.activity_id ?? null, segment_id: segment ?? attributedAttempt?.segment_id ?? null,
          day, work_kind: activity ? work : attributedAttempt?.work_kind ?? work,
          model_dim: modelDim, app_dim: activity ? dims.app : attributedAttempt?.app_dim ?? dims.app,
          team_dim: activity ? dims.team : attributedAttempt?.team_dim ?? dims.team,
          workspace_dim: activity ? dims.workspace : attributedAttempt?.workspace_dim ?? dims.workspace,
          attempt, dispatch, tokens: measured.total, estimated: measured.estimated, coverage: measured.coverage,
          outcome: fact.payload.outcome, ended_at: fact.payload.endedAt,
        }
        run(`INSERT INTO p_model VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, seq, row.activity_id, row.segment_id,
          request, attempt, dispatch, row.work_kind, row.app_dim, row.team_dim, row.workspace_dim, modelDim, day,
          fact.payload.endedAt, counted, row.outcome, row.tokens, row.estimated, row.coverage,
          counted && representsAttempt ? attemptTokens : null, counted && representsAttempt ? firstStart : null)
        if (previous) run('UPDATE p_model SET attempt_tokens = ?, attempt_started_at = ? WHERE seq = ?',
          representsAttempt ? null : attemptTokens, representsAttempt ? null : firstStart, previous.seq)
        if (counted) {
          if (previous && representsAttempt) {
            run(`UPDATE p_daily_tokens SET attempts = attempts - 1, retries = retries - ?, failed = failed - ?
              WHERE day = ? AND work_kind = ? AND app_dim = ? AND team_dim = ? AND workspace_dim = ? AND model_dim = ?`,
            Number(previous.attempt > 1), Number(previous.outcome === 'failed'), previous.day, previous.work_kind,
            previous.app_dim, previous.team_dim, previous.workspace_dim, previous.model_dim)
          }
          countModel(row, 1, representsAttempt)
        }
        if (alreadyDispatched && activity) {
          const unmatched = statement(`${lookup} AND dispatch > 0 AND counted = 1 AND activity_id IS NULL`).all(request, attempt) as
            (CountedModel & { attempt_tokens: number | null })[]
          for (const previous of unmatched) {
            const representsAttempt = previous.attempt_tokens !== null
            countModel(previous, -1, representsAttempt)
            const associated = { ...previous, activity_id: activity, segment_id: segment, work_kind: work,
              app_dim: dims.app, team_dim: dims.team, workspace_dim: dims.workspace }
            run(`UPDATE p_model SET activity_id = ?, segment_id = ?, work_kind = ?, app_dim = ?, team_dim = ?, workspace_dim = ? WHERE seq = ?`,
              associated.activity_id, associated.segment_id, associated.work_kind, associated.app_dim, associated.team_dim, associated.workspace_dim, previous.seq)
            countModel(associated, 1, representsAttempt)
            touchActivity(activity, previous.day, previous.ended_at)
          }
        }
        if (row.activity_id && row.activity_id !== activity) touchActivity(row.activity_id, day, fact.occurredAt)
        break
      }
      case 'tool_call':
      case 'skill_load': {
        if (fact.kind === 'tool_call' && fact.payload.excludedFromTotal) break
        const tool = fact.kind === 'tool_call' ? fact.payload : undefined
        const skill = fact.kind === 'skill_load' ? fact.payload : undefined
        const category = tool?.toolKind ?? 'skill'
        const name = tool?.tool ?? skill!.skill
        const elapsed = tool?.startedAt == null ? null : Math.max(0, tool.endedAt - tool.startedAt)
        const bucket = elapsed === null ? -1 : Math.min(23, Math.floor(Math.log2(Math.max(1, elapsed))))
        const outcome = fact.payload.outcome
        run(`INSERT INTO p_daily_call VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT DO UPDATE SET calls = calls + 1, succeeded = succeeded + excluded.succeeded,
          failed = failed + excluded.failed, rejected = rejected + excluded.rejected, cancelled = cancelled + excluded.cancelled,
          unfinished = unfinished + excluded.unfinished, commands = commands + excluded.commands, agent_tools = agent_tools + excluded.agent_tools`,
        day, work, dims.app, dims.team, dims.workspace, category, name.key, name.name ?? null, tool?.mcpServer?.key ?? '',
        skill?.scope ?? null, bucket, Number(outcome === 'succeeded' || outcome === 'loaded'), Number(['failed','denied','not_found'].includes(outcome)),
        Number(outcome === 'rejected'), Number(outcome === 'cancelled'), Number(outcome === 'unknown'),
        Number(skill?.entryMode === 'user_command'), Number(skill?.entryMode === 'agent_tool'))
        if (tool) run('UPDATE p_activity SET tool_calls = tool_calls + 1 WHERE activity_id = ?', activity)
        break
      }
      case 'recording_gap': {
        const { dayAt } = recordedDayAt(fact.tzOffsetMin, fact.timeZone)
        const { from, to } = fact.payload
        run('INSERT INTO p_gap VALUES (?, ?, ?)', seq, dayAt(from), dayAt(Math.max(from, to - 1)))
        markUsageTokenDayChanged(db)
        break
      }
      case 'file_change':
        run('INSERT OR IGNORE INTO p_daily_file VALUES (?, ?, ?, ?, ?, ?, ?)', day, fact.payload.fileKey,
          activity ?? '', work, dims.app, dims.team, dims.workspace)
        addActivityDay(day, work, dims, activity, fact.occurredAt, { added: fact.payload.added, removed: fact.payload.removed })
        break
      case 'interval':
        if (activity && fact.payload.blocking) applyActivityTime(activity, { ...fact.payload, zone: null, offset: 0 }, true)
        break
      case 'decision_opened': {
        run(`UPDATE p_activity SET decision_count = decision_count + 1, open_decisions = open_decisions + 1,
          status = CASE WHEN ended_at IS NULL THEN 'awaiting' ELSE status END WHERE activity_id = ?`, activity)
        addActivityDay(day, work, dims, activity, fact.occurredAt, { decisions: 1 })
        const closed = earlierDecision(`dc:${fact.payload.decisionId}`, 'decision_closed', seq)
        if (activity && closed && (!closed.activity_id || closed.activity_id === activity)) {
          closeDecision(activity, fact.occurredAt, closed.occurred_at, closed.day)
        }
        break
      }
      case 'decision_closed': {
        const opened = earlierDecision(`do:${fact.payload.decisionId}`, 'decision_opened', seq)
        if (opened?.activity_id && (!activity || activity === opened.activity_id)) {
          closeDecision(opened.activity_id, opened.occurred_at, fact.occurredAt, day)
        }
        break
      }
      default:
        break
    }
  }
}
