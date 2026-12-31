import type Database from 'better-sqlite3'
import type { UsageComponents } from '../../../../shared/types/usage'
import { activityCacheValues, activityTokenTotals, compositionParameters, compositionValues, tokenTotals } from './token-totals'
import type { UsageFact, UsageInterval } from '../facts'
import { localDay, localDaySlices, measureUsage, recordedDayAt, subtractIntervals } from '../metrics'
import { usageCallBucket } from './call-bucket'
import { hostSourceKeys } from '../input-profile'
import { markUsageTokenDayChanged, markWorkDayChanged } from './history-changes'

export interface Dimensions { app: number; team: number; workspace: number }

interface CountedModel {
  seq: number; activity_id: string | null; segment_id: string | null; day: string; work_kind: string; model_dim: number
  app_dim: number; team_dim: number; workspace_dim: number; attempt: number; dispatch: number
  tokens: number; estimated: number; coverage: string; outcome: string; ended_at: number
}

type SqlValue = string | number | null
type ActivityDelta = Partial<Record<'started' | 'failed' | 'workMs' | 'added' | 'removed' | 'decisions' | 'unknownLines', number>>
type ActivityTime = UsageInterval & { zone: string | null; offset: number; workspace: number }

const addDailyTokens = `INSERT INTO p_daily_tokens VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${compositionParameters})
  ON CONFLICT DO UPDATE SET ${tokenTotals}`
const addActivityTokens = `INSERT INTO p_activity_tokens VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT DO UPDATE SET ${activityTokenTotals}`

export function createProjector(db: Database.Database) {
  let hostNames: Map<string, string> | undefined
  const statements = new Map<string, Database.Statement>()
  const statement = (sql: string) => {
    let compiled = statements.get(sql)
    if (!compiled) { compiled = db.prepare(sql); statements.set(sql, compiled) }
    return compiled
  }
  const run = (sql: string, ...parameters: SqlValue[]) => statement(sql).run(...parameters)

  function addActivityDay(day: string, work: string, dims: Dimensions, activity: string | null, at: number, delta: ActivityDelta) {
    markWorkDayChanged(db, day)
    const measures = [delta.started ?? 0, delta.failed ?? 0, delta.workMs ?? 0, delta.added ?? 0, delta.removed ?? 0,
      delta.decisions ?? 0, delta.unknownLines ?? 0]
    const accumulate = `started = started + excluded.started, failed = failed + excluded.failed, work_ms = work_ms + excluded.work_ms,
      added = added + excluded.added, removed = removed + excluded.removed, decisions = decisions + excluded.decisions,
      unknown_lines = unknown_lines + excluded.unknown_lines`
    run(`INSERT INTO p_daily_activity VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET ${accumulate}`,
      day, work, dims.app, dims.team, dims.workspace, ...measures)
    if (activity) run(`INSERT INTO p_activity_day VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET
      occurred_at = MAX(occurred_at, excluded.occurred_at), ${accumulate}`, day, activity, dims.workspace, at, ...measures)
  }

  function setFailure(activity: string | null, failed: boolean) {
    const first = statement(`SELECT d.day, d.occurred_at, d.failed, a.work_kind, a.app_dim, a.team_dim, d.workspace_dim
      FROM p_activity_day d JOIN p_activity a USING(activity_id) WHERE d.activity_id = ? AND d.started = 1`)
      .get(activity) as { day: string; occurred_at: number; failed: number; work_kind: string; app_dim: number; team_dim: number; workspace_dim: number } | undefined
    if (!first || Boolean(first.failed) === failed) return
    addActivityDay(first.day, first.work_kind, { app: first.app_dim, team: first.team_dim, workspace: first.workspace_dim },
      activity, first.occurred_at, { failed: failed ? 1 : -1 })
  }

  function overlapping(activity: string, blocking: boolean, { startedAt, endedAt }: UsageInterval) {
    const previous = statement(`SELECT started_at AS startedAt, ended_at AS endedAt, time_zone AS zone, tz_offset_min AS offset, workspace_dim AS workspace
      FROM p_activity_time WHERE activity_id = ? AND blocking = ? AND started_at <= ?
      ORDER BY started_at DESC LIMIT 1`).get(activity, Number(blocking), startedAt) as ActivityTime | undefined
    const ranges = statement(`SELECT started_at AS startedAt, ended_at AS endedAt, time_zone AS zone, tz_offset_min AS offset, workspace_dim AS workspace
      FROM p_activity_time WHERE activity_id = ? AND blocking = ? AND started_at > ? AND started_at < ?
      ORDER BY started_at`).all(activity, Number(blocking), startedAt, endedAt) as ActivityTime[]
    if (previous && previous.endedAt > startedAt) ranges.unshift(previous)
    return ranges
  }

  function applyTime(activity: string, range: ActivityTime, blocking: boolean, work: string, dims: Omit<Dimensions, 'workspace'>) {
    if (range.endedAt <= range.startedAt) return
    const first = !statement('SELECT 1 FROM p_activity_time WHERE activity_id = ? LIMIT 1').get(activity)
    const intervals = first ? [range] : subtractIntervals([range], overlapping(activity, blocking, range))
    for (const uncovered of intervals) {
      run('INSERT INTO p_activity_time VALUES (?, ?, ?, ?, ?, ?, ?)', activity, Number(blocking), uncovered.startedAt, uncovered.endedAt, range.offset, range.zone, range.workspace)
      const opposite = first ? [] : overlapping(activity, !blocking, uncovered)
      const changes = blocking ? opposite.map(segment => ({ ...segment,
        startedAt: Math.max(segment.startedAt, uncovered.startedAt), endedAt: Math.min(segment.endedAt, uncovered.endedAt),
      })) : subtractIntervals([uncovered], opposite).map(part => ({ ...range, ...part }))
      let total = 0
      for (const change of changes) {
        for (const slice of localDaySlices(change, change.offset, change.zone)) {
          const amount = blocking ? -slice.durationMs : slice.durationMs
          // A late wait can cover a segment from before a workspace move.
          addActivityDay(slice.day, work, { ...dims, workspace: change.workspace }, activity, slice.startedAt, { workMs: amount })
          total += amount
        }
      }
      if (total) run('UPDATE p_activity SET work_ms = work_ms + ? WHERE activity_id = ?', total, activity)
    }
  }

  function applyActivityTime(activity: string, range: ActivityTime, blocking: boolean) {
    const scope = statement('SELECT work_kind, app_dim, team_dim FROM p_activity WHERE activity_id = ?').get(activity) as
      { work_kind: string; app_dim: number; team_dim: number } | undefined
    if (scope) applyTime(activity, range, blocking, scope.work_kind, { app: scope.app_dim, team: scope.team_dim })
  }

  function earlierDecision(eventId: string, kind: 'decision_opened' | 'decision_closed', seq: number) {
    return statement('SELECT activity_id, occurred_at, day, workspace_dim FROM fact WHERE event_id = ? AND kind = ? AND seq < ?')
      .get(eventId, kind, seq) as { activity_id: string | null; occurred_at: number; day: string; workspace_dim: number } | undefined
  }

  function closeDecision(activity: string, startedAt: number, endedAt: number, day: string, workspace: number) {
    run(`UPDATE p_activity SET open_decisions = MAX(0, open_decisions - 1),
      status = CASE WHEN ended_at IS NULL AND open_decisions <= 1 THEN 'running' ELSE status END WHERE activity_id = ?`, activity)
    touchActivity(activity, day, endedAt, workspace)
    applyActivityTime(activity, { startedAt, endedAt, zone: null, offset: 0, workspace }, true)
  }

  function priorUsage(seq: number): UsageComponents {
    // Only a correction needs the original counters. The live path already has them in memory.
    const usage = statement("SELECT json_extract(payload, '$.usage') FROM fact WHERE seq = ?").pluck().get(seq)
    return JSON.parse(usage as string) as UsageComponents
  }

  function countModel(row: CountedModel, usage: UsageComponents, sign: 1 | -1, representsAttempt = true) {
    markUsageTokenDayChanged(db, row.day)
    const complete = row.coverage === 'complete' ? sign : 0
    const partial = row.coverage === 'partial' ? sign : 0
    const missing = row.coverage === 'none' && row.outcome === 'succeeded' ? sign : 0
    const measures = [sign * row.tokens, sign * row.estimated, complete, partial, missing]
    const composition = compositionValues(usage, sign)
    run(addDailyTokens, row.day, row.work_kind, row.app_dim, row.team_dim, row.workspace_dim, row.model_dim, ...measures,
      representsAttempt ? sign : 0, representsAttempt && row.attempt > 1 ? sign : 0,
      representsAttempt && row.outcome === 'failed' ? sign : 0, ...composition)
    run(addActivityTokens, row.day, row.activity_id ?? '', row.workspace_dim, row.model_dim, ...measures, ...activityCacheValues(composition))
    if (row.activity_id) run(`UPDATE p_activity SET tokens = tokens + ?, estimated = estimated + ?,
      complete = complete + ?, partial = partial + ?, missing = missing + ? WHERE activity_id = ?`,
    ...measures, row.activity_id)
  }

  function touchActivity(activity: string, day: string, at: number, workspace: number, starting = false) {
    markWorkDayChanged(db, day)
    run(`INSERT INTO p_activity_day (day, activity_id, workspace_dim, occurred_at) VALUES (?, ?, ?, ?)
      ON CONFLICT DO UPDATE SET occurred_at = excluded.occurred_at WHERE excluded.occurred_at > occurred_at`, day, activity, workspace, at)
    if (!starting) run('UPDATE p_activity SET last_fact_at = ? WHERE activity_id = ? AND last_fact_at < ?', at, activity, at)
  }

  function project(fact: UsageFact, seq: number, dims: Dimensions, modelDim: number,
    day = localDay(fact.occurredAt, fact.tzOffsetMin), previous?: UsageFact) {
    const activity = fact.activityId ?? null
    const segment = fact.segmentId ?? null
    const ctx = fact.context
    const work = ctx?.workKind ?? 'unattributed'
    // Several facts can describe the same instant. Only a preceding write in this transaction can cover the touch.
    const sameTime = previous?.occurredAt === fact.occurredAt && previous.tzOffsetMin === fact.tzOffsetMin
    if (activity && fact.kind !== 'recording_gap' && (!sameTime || previous.activityId !== activity ||
        previous.kind === 'recording_gap' || previous.context?.workspace?.key !== ctx?.workspace?.key)) {
      touchActivity(activity, day, fact.occurredAt, dims.workspace, fact.kind === 'activity_started')
    }
    if (segment && fact.kind !== 'segment_started' && fact.kind !== 'activity_started' && fact.kind !== 'segment_ended' && (!sameTime || previous.segmentId !== segment)) {
      run('UPDATE p_segment SET last_fact_at = ? WHERE segment_id = ? AND last_fact_at < ?', fact.occurredAt, segment, fact.occurredAt)
    }
    if (fact.kind === 'activity_resumed' || fact.kind === 'team_task') markWorkDayChanged(db)
    if (fact.kind === 'segment_started' && (ctx?.epochId || ctx?.parentActivityId)) {
      markWorkDayChanged(db)
      run(`UPDATE p_activity SET epoch_id = COALESCE(epoch_id, ?), parent_activity = COALESCE(parent_activity, ?),
        root_activity = COALESCE(root_activity, ?), parent_execution = COALESCE(parent_execution, ?) WHERE activity_id = ?`,
      ctx.epochId ?? null, ctx.parentActivityId ?? null, ctx.rootActivityId ?? null, ctx.parentExecutionId ?? null, activity)
    }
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
            moved = moved OR workspace_dim <> excluded.workspace_dim,
            ended_at = NULL, ended_by = NULL, status = 'running', trigger = excluded.trigger`, activity, fact.payload.executionId, seq, fact.payload.acceptedAt, fact.occurredAt,
        work, ctx?.feature ?? null, ctx?.trigger ?? 'system', ctx?.initiator ?? null, ctx?.channel ?? null,
        ctx?.runId ?? null, ctx?.conversationId ?? null, dims.app, dims.team, dims.workspace)
        break
      case 'segment_started': {
        const fresh = previous?.kind === 'activity_started' && previous.activityId === activity && previous.context === ctx
        const initial = fresh ? undefined : statement('SELECT first_started_at, status, work_kind, app_dim, team_dim, workspace_dim FROM p_activity WHERE activity_id = ?').get(activity) as
          { first_started_at: number | null; status: string; work_kind: string; app_dim: number; team_dim: number; workspace_dim: number } | undefined
        if (initial?.status === 'failed') setFailure(activity, false)
        const workspace = dims.workspace || initial?.workspace_dim || 0
        run(`INSERT INTO p_segment (segment_id, activity_id, execution_id, start_seq, started_at, last_fact_at, tz_offset_min, time_zone, workspace_dim)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, segment, activity, fact.payload.executionId, seq, fact.occurredAt, fact.occurredAt, fact.tzOffsetMin, fact.timeZone ?? null, workspace)
        run(`UPDATE p_activity SET first_started_at = COALESCE(first_started_at, ?), ended_at = NULL, ended_by = NULL,
          status = 'running', execution_id = ?, execution_seq = ? WHERE activity_id = ?`, fact.occurredAt, fact.payload.executionId, seq, activity)
        if (fresh) addActivityDay(day, work, dims, activity, fact.occurredAt, { started: 1 })
        else if (initial?.first_started_at === null) addActivityDay(day, initial.work_kind,
          { app: initial.app_dim, team: initial.team_dim, workspace }, activity, fact.occurredAt, { started: 1 })
        break
      }
      case 'segment_ended': {
        const open = statement(`SELECT activity_id, started_at, tz_offset_min, time_zone, workspace_dim FROM p_segment
          WHERE segment_id = ? AND ended_at IS NULL`).get(segment) as
          { activity_id: string; started_at: number; tz_offset_min: number; time_zone: string | null; workspace_dim: number } | undefined
        if (!open) break
        const end = Math.max(open.started_at, fact.occurredAt)
        run('UPDATE p_segment SET ended_at = ?, last_fact_at = MAX(last_fact_at, ?) WHERE segment_id = ?', end, end, segment)
        applyActivityTime(open.activity_id, { startedAt: open.started_at, endedAt: end, zone: open.time_zone, offset: open.tz_offset_min, workspace: open.workspace_dim }, false)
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
          run('UPDATE p_model SET counted = 0, superseded_seq = ?, attempt_tokens = NULL, attempt_started_at = NULL WHERE seq = ?', seq, attributedAttempt.seq)
          countModel(attributedAttempt, priorUsage(attributedAttempt.seq), -1)
        }
        // Only the final observed dispatch for this model carries the attempt rollup; token accounting keeps every dispatch.
        const previous = dispatch > 0 ? statement(`${lookup} AND model_dim = ? AND attempt_tokens IS NOT NULL LIMIT 1`)
          .get(request, attempt, modelDim) as (CountedModel & { attempt_tokens: number; attempt_started_at: number | null }) | undefined : undefined
        const representsAttempt = !previous || dispatch > previous.dispatch
        const startedAt = fact.payload.startedAt
        const firstStart = previous?.attempt_started_at == null ? startedAt : startedAt === null ? previous.attempt_started_at : Math.min(previous.attempt_started_at, startedAt)
        const attemptTokens = measured.total + (previous?.attempt_tokens ?? 0)
        const routed = dispatch === 0 ? statement(`${lookup} AND dispatch > 0 ORDER BY dispatch DESC LIMIT 1`).get(request, attempt) as CountedModel | undefined : undefined
        const alreadyDispatched = Boolean(routed)
        if (attributedAttempt && attributedAttempt.model_dim !== modelDim && !statement(`${lookup} AND dispatch > ? LIMIT 1`).get(request, attempt, dispatch)) {
          run('UPDATE p_model SET model_dim = ? WHERE seq = ?', modelDim, attributedAttempt.seq)
        }
        const counted = alreadyDispatched || (dispatch === 0 && fact.payload.route === 'routed') ? 0 : 1
        const profile = fact.payload.inputProfile
        if (profile?.version === 1 && profile.estimatorVersion === 1) {
          let remainder = profile.categories.reduce((sum, [, tokens]) => sum + tokens, 0)
          for (const [category, ref, carried, repeated, first, unknown] of profile.sources) {
            run('INSERT INTO p_input_source VALUES (?, ?, ?, ?, ?, ?, ?)', seq, category, ref, carried, repeated, first, unknown)
            remainder -= carried
            hostNames ??= new Map(Array.from(hostSourceKeys(), ([id, key]) => [key, `host:${id}`]))
            const host = hostNames.get(ref)
            if (host) run('INSERT OR IGNORE INTO p_input_name VALUES (?, ?)', ref, host)
          }
          run('INSERT INTO p_input_profile VALUES (?, ?, ?, ?, ?)', seq, profile.basis, profile.estimatorVersion, remainder,
            Number(profile.coverage === 'complete' && !profile.flags.includes('overflow')))
        }
        const row: CountedModel = {
          seq, activity_id: activity ?? attributedAttempt?.activity_id ?? null, segment_id: segment ?? attributedAttempt?.segment_id ?? null,
          day, work_kind: activity ? work : attributedAttempt?.work_kind ?? work,
          model_dim: modelDim, app_dim: activity ? dims.app : attributedAttempt?.app_dim ?? dims.app,
          team_dim: activity ? dims.team : attributedAttempt?.team_dim ?? dims.team,
          workspace_dim: activity ? dims.workspace : attributedAttempt?.workspace_dim ?? dims.workspace,
          attempt, dispatch, tokens: measured.total, estimated: measured.estimated, coverage: measured.coverage,
          outcome: fact.payload.outcome, ended_at: fact.payload.endedAt,
        }
        run(`INSERT INTO p_model VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)`, seq, row.activity_id, row.segment_id,
          request, attempt, dispatch, row.work_kind, row.app_dim, row.team_dim, row.workspace_dim, routed?.model_dim ?? modelDim, day,
          fact.payload.endedAt, counted, row.outcome, row.tokens, row.estimated, row.coverage,
          counted && representsAttempt ? attemptTokens : null, counted && representsAttempt ? firstStart : null, startedAt)
        if (previous) run('UPDATE p_model SET attempt_tokens = ?, attempt_started_at = ? WHERE seq = ?',
          representsAttempt ? null : attemptTokens, representsAttempt ? null : firstStart, previous.seq)
        if (counted) {
          if (previous && representsAttempt) {
            run(`UPDATE p_daily_tokens SET attempts = attempts - 1, retries = retries - ?, failed = failed - ?
              WHERE day = ? AND work_kind = ? AND app_dim = ? AND team_dim = ? AND workspace_dim = ? AND model_dim = ?`,
            Number(previous.attempt > 1), Number(previous.outcome === 'failed'), previous.day, previous.work_kind,
            previous.app_dim, previous.team_dim, previous.workspace_dim, previous.model_dim)
          }
          countModel(row, fact.payload.usage, 1, representsAttempt)
        }
        if (alreadyDispatched && activity) {
          const unmatched = statement(`${lookup} AND dispatch > 0 AND counted = 1 AND activity_id IS NULL`).all(request, attempt) as
            (CountedModel & { attempt_tokens: number | null })[]
          for (const previous of unmatched) {
            const representsAttempt = previous.attempt_tokens !== null
            const usage = priorUsage(previous.seq)
            countModel(previous, usage, -1, representsAttempt)
            const associated = { ...previous, activity_id: activity, segment_id: segment, work_kind: work,
              app_dim: dims.app, team_dim: dims.team, workspace_dim: dims.workspace }
            run(`UPDATE p_model SET activity_id = ?, segment_id = ?, work_kind = ?, app_dim = ?, team_dim = ?, workspace_dim = ?, assigned_seq = ? WHERE seq = ?`,
              associated.activity_id, associated.segment_id, associated.work_kind, associated.app_dim, associated.team_dim, associated.workspace_dim, seq, previous.seq)
            countModel(associated, usage, 1, representsAttempt)
            touchActivity(activity, previous.day, previous.ended_at, associated.workspace_dim)
          }
        }
        if (row.activity_id && row.activity_id !== activity) touchActivity(row.activity_id, day, fact.occurredAt, row.workspace_dim)
        break
      }
      case 'tool_call':
      case 'skill_load': {
        if (fact.kind === 'tool_call' && fact.payload.excludedFromTotal) break
        const call = usageCallBucket(fact)
        if (fact.payload.sourceRef) {
          const label = call.server ? `${call.server} · ${call.name ?? call.key}` : call.name ?? call.key
          run('INSERT OR IGNORE INTO p_input_name VALUES (?, ?)', fact.payload.sourceRef, label)
        }
        run(`INSERT INTO p_daily_call VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT DO UPDATE SET calls = calls + 1, succeeded = succeeded + excluded.succeeded,
          failed = failed + excluded.failed, rejected = rejected + excluded.rejected, cancelled = cancelled + excluded.cancelled,
          unfinished = unfinished + excluded.unfinished, commands = commands + excluded.commands, agent_tools = agent_tools + excluded.agent_tools`,
        day, work, dims.app, dims.team, dims.workspace, call.category, call.key, call.name, call.server, call.scope,
        call.bucket, call.succeeded, call.failed, call.rejected, call.cancelled, call.unfinished, call.commands, call.agentTools)
        if (fact.kind === 'tool_call') run('UPDATE p_activity SET tool_calls = tool_calls + 1 WHERE activity_id = ?', activity)
        break
      }
      case 'recording_gap': {
        const { dayAt } = recordedDayAt(fact.tzOffsetMin, fact.timeZone)
        const { from, to } = fact.payload
        run('INSERT INTO p_gap VALUES (?, ?, ?)', seq, dayAt(from), dayAt(Math.max(from, to - 1)))
        markUsageTokenDayChanged(db)
        break
      }
      case 'file_change': {
        const { fileKey, added, removed } = fact.payload
        run('INSERT INTO p_daily_file VALUES (?, ?, ?, ?, ?, ?, ?, 1) ON CONFLICT DO UPDATE SET changes = changes + 1', day, fileKey,
          activity ?? '', work, dims.app, dims.team, dims.workspace)
        addActivityDay(day, work, dims, activity, fact.occurredAt,
          added == null || removed == null ? { unknownLines: 1 } : { added, removed })
        break
      }
      case 'interval':
        if (activity && fact.payload.blocking) applyActivityTime(activity, { ...fact.payload, zone: null, offset: 0, workspace: dims.workspace }, true)
        break
      case 'decision_opened': {
        run(`UPDATE p_activity SET decision_count = decision_count + 1, open_decisions = open_decisions + 1,
          status = CASE WHEN ended_at IS NULL THEN 'awaiting' ELSE status END WHERE activity_id = ?`, activity)
        addActivityDay(day, work, dims, activity, fact.occurredAt, { decisions: 1 })
        const closed = earlierDecision(`dc:${fact.payload.decisionId}`, 'decision_closed', seq)
        if (activity && closed && (!closed.activity_id || closed.activity_id === activity)) {
          closeDecision(activity, fact.occurredAt, closed.occurred_at, closed.day, dims.workspace)
        }
        break
      }
      case 'decision_closed': {
        const opened = earlierDecision(`do:${fact.payload.decisionId}`, 'decision_opened', seq)
        if (opened?.activity_id && (!activity || activity === opened.activity_id)) {
          closeDecision(opened.activity_id, opened.occurred_at, fact.occurredAt, day, opened.workspace_dim)
        }
        break
      }
      default:
        break
    }
  }
  return Object.assign(project, { countModel, addActivityDay })
}
