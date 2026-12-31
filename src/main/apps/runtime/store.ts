/**
 * apps/runtime -- Activity Store
 *
 * SQLite CRUD operations for automation_runs and activity_entries.
 * All methods are synchronous (better-sqlite3 is synchronous).
 */

import type Database from 'better-sqlite3'
import { buildLocalSessionKey } from '../../../shared/apps/im-keys'
import type {
  AutomationRun,
  AutomationRunWithSummary,
  ExecutionEnvironment,
  EscalationContinuation,
  ActivityEntry,
  ActivityEntryContent,
  ActivityEntryType,
  ActivityQueryOptions,
  PendingDecisionQuery,
  ParticipantActivityActor,
  EscalationResponse,
  RunCompletion,
  RunQueryOptions,
  RunStats,
  RunStatus,
  TriggerType,
} from './types'
import type { AppStatus } from '../manager'
import { Emitter } from '../../platform/event'
import { BLOCKED_STATUSES, blockedReason } from './app-state'
import { EscalationAnswerValidationError } from './errors'
import type { EscalationAnswer, EscalationAnswerPayload, RunTokenUsage, WorkspaceNoticeKind } from '../../../shared/apps/app-types'
import { addRunTokenUsage, getEscalationAnswers, getEscalationQuestions } from '../../../shared/apps/app-types'

const teamDecisionAdded = new Emitter<{ teamId: string; epochId: string }>()
export const onTeamDecisionAdded = teamDecisionAdded.event

// ============================================
// Internal Row Types (flat DB shape)
// ============================================

interface RunRow {
  run_id: string
  app_id: string
  session_key: string
  status: string
  trigger_type: string
  trigger_data_json: string | null
  started_at: number
  finished_at: number | null
  duration_ms: number | null
  tokens_used: number | null
  error_message: string | null
  session_id: string | null
  environment_json: string | null
  transcript_cleared_at: number | null
}

interface RunRowWithSummary extends RunRow {
  last_entry_content_json: string | null
}

interface RunCompletionRow extends Omit<RunCompletion, 'stopped' | 'errorMessage'> {
  stopped: number | null
  errorMessage: string | null
}

interface RunStatsRow {
  total: number
  ok: number
  error: number
  skipped: number
  totalTokens: number | null
  avgDurationMs: number | null
}

interface EntryRow {
  id: string
  app_id: string
  run_id: string
  type: string
  ts: number
  session_key: string | null
  content_json: string
  user_response_json: string | null
}

// ============================================
// Row <-> Domain Conversions
// ============================================

function rowToRun(row: RunRow): AutomationRun {
  return {
    runId: row.run_id,
    appId: row.app_id,
    sessionKey: row.session_key,
    status: row.status as RunStatus,
    triggerType: row.trigger_type as TriggerType,
    triggerData: row.trigger_data_json ? JSON.parse(row.trigger_data_json) : undefined,
    startedAt: row.started_at,
    finishedAt: row.finished_at ?? undefined,
    durationMs: row.duration_ms ?? undefined,
    tokensUsed: row.tokens_used ?? undefined,
    errorMessage: row.error_message ?? undefined,
    sessionId: row.session_id ?? undefined,
    environment: row.environment_json ? JSON.parse(row.environment_json) : undefined,
    transcriptClearedAt: row.transcript_cleared_at ?? undefined,
  }
}

function rowToRunWithSummary(row: RunRowWithSummary): AutomationRunWithSummary {
  const run = rowToRun(row)
  if (!row.last_entry_content_json) return run
  try {
    const content = JSON.parse(row.last_entry_content_json) as ActivityEntryContent
    return { ...run, summary: content.summary }
  } catch {
    return run
  }
}

function rowToEntry(row: EntryRow): ActivityEntry {
  return {
    id: row.id,
    appId: row.app_id,
    runId: row.run_id,
    type: row.type as ActivityEntryType,
    ts: row.ts,
    sessionKey: row.session_key ?? undefined,
    content: JSON.parse(row.content_json) as ActivityEntryContent,
    userResponse: row.user_response_json
      ? (JSON.parse(row.user_response_json) as EscalationResponse)
      : undefined,
  }
}

function validateDecisionResponse(response: unknown, content: ActivityEntryContent): asserts response is EscalationAnswerPayload {
  function validateAnswer(value: unknown): asserts value is EscalationAnswer {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('Decision answers must be objects')
    }
    const answer = value as Record<string, unknown>
    for (const field of ['choice', 'text']) {
      const text = answer[field]
      if (text === undefined) continue
      if (typeof text !== 'string') throw new Error('Decision choice and text must be strings')
      const trimmed = text.trim()
      if (trimmed === '<exact choice selected by the owner>' || trimmed === '<the owner’s answer>') {
        throw new Error('Replace the answer template with the owner’s answer')
      }
    }
  }

  validateAnswer(response)
  const payload = response as Record<string, unknown>
  if (payload.answers !== undefined) {
    if (!Array.isArray(payload.answers) || payload.answers.length === 0) {
      throw new Error('Decision answers must be a non-empty array')
    }
    for (const answer of payload.answers) validateAnswer(answer)
  }

  const answers = getEscalationAnswers(response as EscalationAnswerPayload)
  const questions = getEscalationQuestions(content)
  if (answers.length !== questions.length || answers.some(answer => !answer.choice?.trim() && !answer.text?.trim())) {
    throw new Error('Answer every question before submitting')
  }
  if ((response.choice?.trim() && !questions[0].choices?.includes(response.choice)) ||
      answers.some((answer, index) => answer.choice?.trim() && !questions[index].choices?.includes(answer.choice))) {
    throw new Error('Decision choice must exactly match an offered choice; use text for a free-form answer')
  }
}

// ============================================
// Activity Store
// ============================================

/** Default retention period: 1 year in milliseconds */
const DEFAULT_RETENTION_MS = 365 * 24 * 60 * 60 * 1000

/** Rows whose pinned environment belongs to the space bound as `@spaceId`. */
const PINNED_IN_SPACE = `json_extract(environment_json, '$.spaceId') = @spaceId`

/**
 * SQLite store for automation runs and activity entries.
 *
 * Uses prepared statements for performance.
 * All methods are synchronous (better-sqlite3).
 */
export class ActivityStore {
  private readonly db: Database.Database

  // Prepared statements
  private readonly stmtInsertRun: Database.Statement
  private readonly stmtGetRun: Database.Statement
  private readonly stmtGetRunsForApp: Database.Statement
  private readonly stmtGetRunsForAppWithSummary: Database.Statement
  private readonly stmtGetRunStats: Database.Statement
  private stmtGetRecentRunOutcomes?: Database.Statement
  private readonly stmtGetRecentRunStatuses: Database.Statement
  private readonly stmtGetLatestOutputEntry: Database.Statement
  private readonly stmtUpdateRunStatus: Database.Statement
  private readonly stmtUpdateRunComplete: Database.Statement
  private readonly stmtInsertEntry: Database.Statement
  private readonly stmtGetEntry: Database.Statement
  private readonly stmtUpdateEntryResponse: Database.Statement
  private readonly stmtGetPendingEscalation: Database.Statement
  private readonly stmtGetAllPendingEscalations: Database.Statement
  private readonly stmtHasPendingSoloEscalation: Database.Statement
  private readonly stmtGetRunningRunForApp: Database.Statement
  private readonly stmtGetLatestRunForApp: Database.Statement
  private readonly stmtGetEntriesForRun: Database.Statement
  private readonly stmtUpdateRunSessionId: Database.Statement
  private readonly stmtReopenRun: Database.Statement

  constructor(db: Database.Database) {
    this.db = db

    // ── Run statements ──────────────────────────

    this.stmtInsertRun = db.prepare(`
      INSERT INTO automation_runs
        (run_id, app_id, session_key, status, trigger_type, trigger_data_json, started_at, environment_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `)

    this.stmtGetRun = db.prepare(`
      SELECT * FROM automation_runs WHERE run_id = ?
    `)

    this.stmtGetRunsForApp = db.prepare(`
      SELECT * FROM automation_runs WHERE app_id = ? ORDER BY started_at DESC LIMIT ?
    `)

    // Correlated subquery pulls each run's most recent activity entry (any
    // type) — the run-history list's "what happened" column. Uses idx_entries_run.
    this.stmtGetRunsForAppWithSummary = db.prepare(`
      SELECT r.*,
        (SELECT e.content_json FROM activity_entries e
         WHERE e.run_id = r.run_id ORDER BY e.ts DESC LIMIT 1) AS last_entry_content_json
      FROM automation_runs r
      WHERE r.app_id = ?
      ORDER BY r.started_at DESC
      LIMIT ? OFFSET ?
    `)

    // Aggregates over the most recent `window` runs (by recency, not a time range).
    this.stmtGetRunStats = db.prepare(`
      SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN status = 'ok' THEN 1 ELSE 0 END) AS ok,
        SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) AS error,
        SUM(CASE WHEN status = 'skipped' THEN 1 ELSE 0 END) AS skipped,
        SUM(COALESCE(tokens_used, 0)) AS totalTokens,
        AVG(duration_ms) AS avgDurationMs
      FROM (
        SELECT * FROM automation_runs WHERE app_id = ? ORDER BY started_at DESC LIMIT ?
      ) AS recent
    `)

    // Lean projection (status only) for the overview's recent-run dot strip —
    // avoids hydrating full run rows across every automation app on cold start.
    this.stmtGetRecentRunStatuses = db.prepare(`
      SELECT status FROM automation_runs WHERE app_id = ? ORDER BY started_at DESC LIMIT ?
    `)

    // Most recent run_complete/output entry — the overview card's "latest
    // output" line. Deliberately excludes run_error/milestone/escalation:
    // those are surfaced through AutomationAppState.lastError / pendingEscalationId.
    this.stmtGetLatestOutputEntry = db.prepare(`
      SELECT * FROM activity_entries
      WHERE app_id = ? AND type IN ('run_complete', 'output')
      ORDER BY ts DESC LIMIT 1
    `)

    this.stmtUpdateRunStatus = db.prepare(`
      UPDATE automation_runs SET status = ?, error_message = ? WHERE run_id = ?
    `)

    this.stmtUpdateRunComplete = db.prepare(`
      UPDATE automation_runs
      SET status = ?, finished_at = ?, duration_ms = ?, tokens_used = ?, error_message = ?
      WHERE run_id = ?
    `)

    this.stmtGetRunningRunForApp = db.prepare(`
      SELECT * FROM automation_runs WHERE app_id = ? AND status = 'running' LIMIT 1
    `)

    this.stmtGetLatestRunForApp = db.prepare(`
      SELECT * FROM automation_runs WHERE app_id = ? ORDER BY started_at DESC LIMIT 1
    `)

    // ── Entry statements ────────────────────────

    this.stmtInsertEntry = db.prepare(`
      INSERT INTO activity_entries
        (id, app_id, run_id, type, ts, session_key, content_json, user_response_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `)

    this.stmtGetEntry = db.prepare(`
      SELECT * FROM activity_entries WHERE id = ?
    `)

    this.stmtUpdateEntryResponse = db.prepare(`
      UPDATE activity_entries SET user_response_json = ? WHERE id = ?
    `)

    this.stmtGetPendingEscalation = db.prepare(`
      SELECT * FROM activity_entries
      WHERE app_id = ? AND id = ? AND type = 'escalation' AND user_response_json IS NULL AND json_extract(content_json, '$.resolution') IS NULL
    `)

    this.stmtGetAllPendingEscalations = db.prepare(`
      SELECT * FROM activity_entries
      WHERE type = 'escalation' AND user_response_json IS NULL AND json_extract(content_json, '$.resolution') IS NULL
      ORDER BY ts ASC
    `)

    this.stmtHasPendingSoloEscalation = db.prepare(`
      SELECT 1 FROM activity_entries
      WHERE app_id = ? AND type = 'escalation' AND user_response_json IS NULL
        AND json_extract(content_json, '$.resolution') IS NULL
        AND json_extract(content_json, '$.teamContext.epochId') IS NULL
      LIMIT 1
    `)

    this.stmtGetEntriesForRun = db.prepare(`
      SELECT * FROM activity_entries WHERE run_id = ? ORDER BY ts DESC
    `)

    this.stmtUpdateRunSessionId = db.prepare(`
      UPDATE automation_runs SET session_id = ? WHERE run_id = ?
    `)

    // Reopen any terminal run (error/waiting_user/ok) back to 'running', clearing
    // finished_at, duration_ms, and error_message so it appears live again. 'ok' is
    // included so a user can resume a normally-completed run with a follow-up
    // ("this part is wrong, fix it"). A run already 'running' is never reopened.
    this.stmtReopenRun = db.prepare(`
      UPDATE automation_runs
      SET status = 'running', finished_at = NULL, duration_ms = NULL, error_message = NULL, stopped_at = NULL
      WHERE run_id = ? AND status IN ('error', 'waiting_user', 'ok')
    `)
  }

  // ── Run Operations ────────────────────────────

  /** Insert a new automation run record */
  insertRun(run: {
    runId: string
    appId: string
    sessionKey: string
    status: RunStatus
    triggerType: TriggerType
    triggerData?: Record<string, unknown>
    startedAt: number
    environment?: ExecutionEnvironment
  }): void {
    this.stmtInsertRun.run(
      run.runId,
      run.appId,
      run.sessionKey,
      run.status,
      run.triggerType,
      run.triggerData ? JSON.stringify(run.triggerData) : null,
      run.startedAt,
      run.environment ? JSON.stringify(run.environment) : null
    )
  }

  /** Get a run by ID */
  getRun(runId: string): AutomationRun | null {
    const row = this.stmtGetRun.get(runId) as RunRow | undefined
    return row ? rowToRun(row) : null
  }

  /** Get runs for an App, ordered by most recent first */
  getRunsForApp(appId: string, limit = 50): AutomationRun[] {
    const rows = this.stmtGetRunsForApp.all(appId, limit) as RunRow[]
    return rows.map(rowToRun)
  }

  getRecentRunOutcomes(appId: string, limit: number): RunCompletion[] {
    // Reopening keeps the original started_at, but duration_ms belongs to the latest attempt.
    // Closing an already finished task must not retroactively turn it into a cancellation.
    const statement = this.stmtGetRecentRunOutcomes ??= this.db.prepare(`
      SELECT r.app_id AS appId, r.run_id AS runId, r.trigger_type AS triggerType, r.status,
        COALESCE(r.finished_at - r.duration_ms, r.started_at) AS startedAt,
        r.finished_at AS finishedAt, COALESCE(r.duration_ms, 0) AS durationMs,
        r.error_message AS errorMessage,
        (r.stopped_at <= r.finished_at OR c.closed_at <= r.finished_at) AS stopped
      FROM (
        SELECT app_id, run_id, trigger_type, status, started_at, finished_at, duration_ms, error_message, stopped_at
        FROM automation_runs WHERE app_id = ? ORDER BY started_at DESC LIMIT ?
      ) r LEFT JOIN runtime_closed_runs c ON c.run_id = r.run_id
      WHERE r.finished_at IS NOT NULL AND r.status IN ('ok', 'error', 'skipped')
    `)
    const rows = statement.all(appId, limit) as RunCompletionRow[]
    return rows.map(row => ({ ...row, stopped: !!row.stopped, errorMessage: row.errorMessage ?? undefined }))
  }

  /** Get runs for an App with each row's last activity summary attached. */
  getRunsForAppWithSummary(appId: string, options?: RunQueryOptions): AutomationRunWithSummary[] {
    const limit = options?.limit ?? 20
    const offset = options?.offset ?? 0
    const rows = this.stmtGetRunsForAppWithSummary.all(appId, limit, offset) as RunRowWithSummary[]
    return rows.map(rowToRunWithSummary)
  }

  /** Aggregate outcome/token/duration stats over an App's most recent runs. */
  getRunStats(appId: string, window = 30): RunStats {
    const row = this.stmtGetRunStats.get(appId, window) as RunStatsRow
    return {
      total: row.total,
      ok: row.ok,
      error: row.error,
      skipped: row.skipped,
      totalTokens: row.totalTokens ?? 0,
      avgDurationMs: row.avgDurationMs ?? 0,
    }
  }

  /** Get an App's most recent run statuses, oldest first. */
  getRecentRunStatuses(appId: string, limit = 7): RunStatus[] {
    const rows = this.stmtGetRecentRunStatuses.all(appId, limit) as { status: string }[]
    return rows.map(r => r.status as RunStatus).reverse()
  }

  /** Get an App's most recent run_complete/output activity entry, if any. */
  getLatestOutputEntry(appId: string): ActivityEntry | null {
    const row = this.stmtGetLatestOutputEntry.get(appId) as EntryRow | undefined
    return row ? rowToEntry(row) : null
  }

  /** Update run status (without completion data) */
  updateRunStatus(runId: string, status: RunStatus, errorMessage?: string): void {
    this.stmtUpdateRunStatus.run(status, errorMessage ?? null, runId)
  }

  /** Complete a run with final results */
  completeRun(runId: string, data: {
    status: RunStatus
    finishedAt: number
    durationMs: number
    tokensUsed?: number
    errorMessage?: string
  }): void {
    this.stmtUpdateRunComplete.run(
      data.status,
      data.finishedAt,
      data.durationMs,
      data.tokensUsed ?? null,
      data.errorMessage ?? null,
      runId
    )
  }

  /** Get a currently running run for an App (if any) */
  getRunningRunForApp(appId: string): AutomationRun | null {
    const row = this.stmtGetRunningRunForApp.get(appId) as RunRow | undefined
    return row ? rowToRun(row) : null
  }

  /** Get the latest run for an App */
  getLatestRunForApp(appId: string): AutomationRun | null {
    const row = this.stmtGetLatestRunForApp.get(appId) as RunRow | undefined
    return row ? rowToRun(row) : null
  }

  /** Save V2 session ID on a run (for escalation context recovery) */
  updateRunSessionId(runId: string, sessionId: string): void {
    this.stmtUpdateRunSessionId.run(sessionId, runId)
  }

  /**
   * Reopen a failed or waiting run back to running state.
   *
   * Used by user-initiated continue (error → running) and
   * escalation follow-up (waiting_user → running). Only transitions
   * from 'error' or 'waiting_user'; other statuses are no-ops.
   */
  reopenRun(runId: string): void {
    this.stmtReopenRun.run(runId)
  }

  /** Every run the database still believes is executing. */
  listRunningRuns(): AutomationRun[] {
    const rows = this.db
      .prepare(`SELECT * FROM automation_runs WHERE status = 'running' ORDER BY started_at ASC`)
      .all() as RunRow[]
    return rows.map(rowToRun)
  }

  /**
   * Fail the given runs, which a caller has established are no longer executing.
   *
   * A run only reaches a terminal status from inside the process executing it,
   * so a crash or a forced quit strands the row at 'running' forever: pruning
   * skips it and the UI reads it as neither live nor finished.
   */
  failRuns(runIds: string[], errorMessage: string): AutomationRun[] {
    if (runIds.length === 0) return []
    const finishedAt = Date.now()
    const placeholders = runIds.map(() => '?').join(', ')
    const rows = this.db.prepare(`
      UPDATE automation_runs
      SET status = 'error',
          finished_at = ?,
          duration_ms = ? - started_at,
          error_message = ?
      WHERE status = 'running' AND run_id IN (${placeholders})
      RETURNING *
    `).all(finishedAt, finishedAt, errorMessage, ...runIds) as RunRow[]
    return rows.map(rowToRun)
  }

  // ── Entry Operations ──────────────────────────

  registerParticipantActor(actor: ParticipantActivityActor): void {
    if (!actor.appId || !actor.teamId || !actor.epochId) throw new Error('A participant activity identity needs its exact work context.')
    this.db.transaction(() => {
      const current = this.db.prepare('SELECT installed_app_id, team_id, epoch_id, name FROM runtime_execution_actors WHERE id = ?')
        .get(actor.appId) as { installed_app_id: string | null; team_id: string | null; epoch_id: string | null; name: string | null } | undefined
      if (current && (current.installed_app_id !== null || current.team_id !== actor.teamId || current.epoch_id !== actor.epochId)) {
        throw new Error('The execution identity already belongs to another owner or work context.')
      }
      if (current && current.name === (actor.name ?? null)) return
      this.db.prepare(`INSERT INTO runtime_execution_actors(id, team_id, epoch_id, name) VALUES (?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET name = excluded.name`).run(actor.appId, actor.teamId, actor.epochId, actor.name ?? null)
    })()
  }

  getParticipantActor(appId: string): ParticipantActivityActor | null {
    const row = this.db.prepare(`SELECT id AS appId, team_id AS teamId, epoch_id AS epochId, name
      FROM runtime_execution_actors WHERE id = ? AND installed_app_id IS NULL`).get(appId) as (Omit<ParticipantActivityActor, 'name'> & { name: string | null }) | undefined
    return row ? { appId: row.appId, teamId: row.teamId, epochId: row.epochId, ...(row.name !== null ? { name: row.name } : {}) } : null
  }

  deleteParticipantActors(teamId: string, epochId?: string): number {
    return this.db.prepare(`DELETE FROM runtime_execution_actors WHERE installed_app_id IS NULL AND team_id = ?
      ${epochId === undefined ? '' : 'AND epoch_id = ?'}`).run(...(epochId === undefined ? [teamId] : [teamId, epochId])).changes
  }

  /** Insert an activity entry */
  insertEntry(entry: ActivityEntry): void {
    const team = entry.content.teamContext
    const actor = this.getParticipantActor(entry.appId)
    if (actor && (team?.teamId !== actor.teamId || team.epochId !== actor.epochId)) {
      console.warn('[Runtime] Participant activity rejected outside its work context', { appId: entry.appId, entryId: entry.id })
      throw new Error('Participant activity must name its original team and work context.')
    }
    const run = this.getRun(entry.runId)
    entry.content.source ??= team?.teamId && team?.epochId
      ? { kind: 'team', appId: entry.appId, teamId: team.teamId, epochId: team.epochId, taskId: team.taskId, memberId: entry.appId, sessionKey: entry.sessionKey }
      : run
        ? { kind: 'automation', appId: entry.appId, runId: run.runId, sessionKey: run.sessionKey }
        : { kind: entry.sessionKey?.startsWith('app-chat:') ? 'chat' : 'unknown', appId: entry.appId, sessionKey: entry.sessionKey }
    if (entry.type === 'run_error' && run) {
      entry.content.stopped = this.wasRunStopped(run.runId) || undefined
      entry.content.resumeAvailable = !!run.sessionId && !this.isRunClosed(run.runId) && !this.hasUnfinishedRunDecision(run.runId)
    }
    if (entry.type === 'escalation' && entry.content.deadlineAt === undefined && !team) {
      const policy = this.db.prepare(`SELECT COALESCE(json_extract(a.spec_json, '$.escalation.timeout_hours'), l.timeout_hours) AS hours
        FROM installed_apps a LEFT JOIN runtime_legacy_deadlines l ON l.app_id = a.id WHERE a.id = ?`).get(entry.appId) as { hours: number | null } | undefined
      if (policy?.hours != null) entry.content.deadlineAt = entry.ts + policy.hours * 3600000
    }
    this.stmtInsertEntry.run(
      entry.id,
      entry.appId,
      entry.runId,
      entry.type,
      entry.ts,
      entry.sessionKey ?? null,
      JSON.stringify(entry.content),
      entry.userResponse ? JSON.stringify(entry.userResponse) : null
    )
    if (entry.type === 'escalation' && team?.teamId && team.epochId && !entry.userResponse && !entry.content.resolution) {
      teamDecisionAdded.fire({ teamId: team.teamId, epochId: team.epochId })
    }
  }

  /** Get a single entry by ID */
  getEntry(entryId: string): ActivityEntry | null {
    const row = this.stmtGetEntry.get(entryId) as EntryRow | undefined
    return row ? this.withContinuation(rowToEntry(row)) : null
  }

  /** Get entries for an App with optional filtering */
  getEntriesForApp(appId: string, options?: ActivityQueryOptions): ActivityEntry[] {
    const limit = Math.min(500, Math.max(1, Math.floor(options?.limit || 50)))
    const offset = Math.max(0, Math.floor(options?.offset || 0))
    const predicates = ['app_id = ?']
    const values: (string | number)[] = [appId]
    if (options?.type) { predicates.push('type = ?'); values.push(options.type) }
    if (options?.since !== undefined) {
      if (options.beforeId) {
        predicates.push('(ts < ? OR (ts = ? AND id < ?))')
        values.push(options.since, options.since, options.beforeId)
      } else {
        predicates.push('ts < ?')
        values.push(options.since)
      }
    }
    if (options?.teamId) { predicates.push("json_extract(content_json, '$.teamContext.teamId') = ?"); values.push(options.teamId) }
    if (options?.epochId) { predicates.push("json_extract(content_json, '$.teamContext.epochId') = ?"); values.push(options.epochId) }
    const rows = this.db.prepare(`SELECT * FROM activity_entries WHERE ${predicates.join(' AND ')} ORDER BY ts DESC, id DESC LIMIT ? OFFSET ?`).all(...values, limit, offset) as EntryRow[]

    return rows.map(row => this.withContinuation(rowToEntry(row)))
  }

  /** Update an entry with a user response (for escalation) */
  updateEntryResponse(entryId: string, response: EscalationResponse): void {
    this.stmtUpdateEntryResponse.run(JSON.stringify(response), entryId)
  }

  /** Record on an upgrade note the kept fields the user switched to the author's version. */
  markUpgradeAdopted(entryId: string, fields: readonly string[]): ActivityEntry | null {
    const entry = this.getEntry(entryId)
    if (!entry?.content.upgrade) return null
    entry.content.upgrade.adopted = [...new Set([...(entry.content.upgrade.adopted ?? []), ...fields])]
    this.db.prepare('UPDATE activity_entries SET content_json = ? WHERE id = ?').run(JSON.stringify(entry.content), entryId)
    return entry
  }

  /**
   * Runs of an app beyond its newest `keep` that still have their process
   * transcript, at most `limit`. Skipped runs never had one and do not count.
   * A run still going, waiting on a question or holding a pending
   * continuation is never returned.
   */
  listRunsPastTranscriptRetention(appId: string, keep: number, limit: number): AutomationRun[] {
    const rows = this.db.prepare(`
      SELECT * FROM (
        SELECT * FROM automation_runs
        WHERE app_id = ? AND transcript_cleared_at IS NULL AND status != 'skipped'
        ORDER BY started_at DESC LIMIT -1 OFFSET ?
      ) AS r
      WHERE r.status NOT IN ('running', 'waiting_user')
        AND NOT EXISTS (SELECT 1 FROM activity_entries e WHERE e.run_id = r.run_id AND e.type = 'escalation'
          AND e.user_response_json IS NULL AND json_extract(e.content_json, '$.resolution') IS NULL)
        AND NOT EXISTS (SELECT 1 FROM decision_continuations c JOIN activity_entries e ON e.id = c.entry_id
          WHERE e.run_id = r.run_id AND c.status IN ('queued', 'running', 'failed'))
      LIMIT ?
    `).all(appId, keep, limit) as RunRow[]
    return rows.map(rowToRun)
  }

  /**
   * Record that a run's transcript and engine session are gone. Nothing is left
   * to continue it from, so its session id goes and its failure entries stop
   * offering to continue; the entries themselves stay on the timeline.
   */
  markTranscriptCleared(runId: string): void {
    this.db.transaction(() => {
      this.db.prepare('UPDATE automation_runs SET transcript_cleared_at = ?, session_id = NULL WHERE run_id = ?')
        .run(Date.now(), runId)
      this.db.prepare(`
        UPDATE activity_entries SET content_json = json_remove(content_json, '$.resumeAvailable')
        WHERE run_id = ? AND type = 'run_error' AND json_extract(content_json, '$.resumeAvailable') IS NOT NULL
      `).run(runId)
    })()
  }

  /** Add to the token usage an entry shows for the run it closed. */
  addTokenUsage(entryId: string, usage: RunTokenUsage): ActivityEntry | null {
    const entry = this.getEntry(entryId)
    if (!entry) return null
    entry.content.tokenUsage = addRunTokenUsage(entry.content.tokenUsage, usage)
    this.db.prepare('UPDATE activity_entries SET content_json = ? WHERE id = ?').run(JSON.stringify(entry.content), entryId)
    return entry
  }

  /** Add to the scheduled times an entry says were skipped while its run went on. */
  addSkippedSchedules(entryId: string, count: number): ActivityEntry | null {
    const entry = this.getEntry(entryId)
    if (!entry) return null
    entry.content.skippedSchedules = (entry.content.skippedSchedules ?? 0) + count
    this.db.prepare('UPDATE activity_entries SET content_json = ? WHERE id = ?').run(JSON.stringify(entry.content), entryId)
    return entry
  }

  /** Get a pending (unanswered) escalation entry */
  getPendingEscalation(appId: string, entryId: string): ActivityEntry | null {
    const row = this.stmtGetPendingEscalation.get(appId, entryId) as EntryRow | undefined
    return row ? this.withContinuation(rowToEntry(row)) : null
  }

  /** Get all activity entries for a specific run */
  getEntriesForRun(runId: string): ActivityEntry[] {
    const rows = this.stmtGetEntriesForRun.all(runId) as EntryRow[]
    return rows.map(row => this.withContinuation(rowToEntry(row)))
  }

  /**
   * Everything waiting on the owner across all apps: unanswered escalations
   * oldest first, plus the people that stopped and cannot restart themselves.
   *
   * The second half is unpaginated on purpose — a stopped person produces one
   * row and stays stopped until the owner acts, so the set is naturally small
   * and a cursor over it would only hide a backlog that should be visible.
   */
  getPendingInbox(options?: PendingDecisionQuery): import('../../../shared/apps/app-types').PendingDecisionInbox {
    const limit = Math.min(500, Math.max(1, Math.floor(options?.limit ?? 100)))
    const filter = `e.type = 'escalation' AND e.user_response_json IS NULL
      AND json_extract(e.content_json, '$.resolution') IS NULL
      AND (actor.installed_app_id IS NULL OR (a.status != 'uninstalled' AND a.uninstalled_at IS NULL))`
    const cursor = options?.afterTs !== undefined && options.afterId
      ? 'AND (e.ts > ? OR (e.ts = ? AND e.id > ?))' : ''
    const values: (string | number)[] = []
    if (cursor) values.push(options!.afterTs!, options!.afterTs!, options!.afterId!)
    values.push(limit)
    const rows = this.db.prepare(`SELECT e.*, COALESCE(json_extract(a.spec_json, '$.name'), actor.name) AS app_name FROM activity_entries e
      JOIN runtime_execution_actors actor ON actor.id = e.app_id LEFT JOIN installed_apps a ON a.id = actor.installed_app_id
      WHERE ${filter} ${cursor} ORDER BY e.ts, e.id LIMIT ?`).all(...values) as (EntryRow & { app_name: string | null })[]
    const total = (this.db.prepare(`SELECT COUNT(*) AS count FROM activity_entries e JOIN runtime_execution_actors actor ON actor.id = e.app_id
      LEFT JOIN installed_apps a ON a.id = actor.installed_app_id
      WHERE ${filter}`).get() as { count: number }).count
    const blocked = (this.db.prepare(`SELECT id, status, error_message AS message,
      json_extract(spec_json, '$.name') AS name FROM installed_apps
      WHERE json_extract(spec_json, '$.type') = 'automation'
        AND status IN (SELECT value FROM json_each(?)) ORDER BY id`)
      .all(JSON.stringify(BLOCKED_STATUSES)) as Array<{ id: string; status: AppStatus; message: string | null; name: string | null }>)
      .flatMap(row => {
        const reason = blockedReason(row.status)
        return reason ? [{ appId: row.id, name: row.name ?? row.id, reason, ...(row.message ? { message: row.message } : {}) }] : []
      })
    return {
      entries: rows.map(rowToEntry),
      total: total + blocked.length,
      names: Object.fromEntries(rows.flatMap(row => row.app_name ? [[row.app_id, row.app_name]] : [])),
      blocked,
    }
  }

  getPendingEntries(appId: string, options?: PendingDecisionQuery): ActivityEntry[] {
    const limit = Math.min(500, Math.max(1, Math.floor(options?.limit ?? 100)))
    const cursor = options?.afterTs !== undefined && options.afterId
      ? 'AND (ts > ? OR (ts = ? AND id > ?))' : ''
    const values: (string | number)[] = [appId]
    if (cursor) values.push(options!.afterTs!, options!.afterTs!, options!.afterId!)
    values.push(limit)
    const rows = this.db.prepare(`SELECT * FROM activity_entries WHERE app_id = ? AND type = 'escalation'
      AND user_response_json IS NULL AND json_extract(content_json, '$.resolution') IS NULL ${cursor}
      ORDER BY ts, id LIMIT ?`).all(...values) as EntryRow[]
    return rows.map(row => this.withContinuation(rowToEntry(row)))
  }

  pendingTeamTasks() {
    return this.db.prepare(`SELECT DISTINCT app_id AS appId, json_extract(content_json, '$.teamContext.teamId') AS teamId,
        json_extract(content_json, '$.teamContext.epochId') AS epochId FROM activity_entries
      WHERE type = 'escalation' AND user_response_json IS NULL AND json_extract(content_json, '$.resolution') IS NULL
        AND teamId IS NOT NULL AND epochId IS NOT NULL`).all() as { appId: string; teamId: string; epochId: string }[]
  }

  getAllPendingEscalations(): ActivityEntry[] {
    const rows = this.stmtGetAllPendingEscalations.all() as EntryRow[]
    return rows.map(row => this.withContinuation(rowToEntry(row)))
  }

  /**
   * Whether the app is waiting on a human for anything outside a team task.
   *
   * An app can hold several such questions at once: each run escalates
   * independently, and one whose question is still unanswered must stay
   * answerable after a later run has raised its own.
   */
  hasPendingSoloEscalation(appId: string): boolean {
    return !!this.stmtHasPendingSoloEscalation.get(appId)
  }

  hasPendingEscalation(appId: string, teamId: string, epochId?: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM activity_entries
      WHERE app_id = ? AND type = 'escalation' AND user_response_json IS NULL
        AND json_extract(content_json, '$.resolution') IS NULL
        AND json_extract(content_json, '$.teamContext.teamId') = ?
        ${epochId ? "AND json_extract(content_json, '$.teamContext.epochId') = ?" : ''}
      LIMIT 1`).get(...(epochId ? [appId, teamId, epochId] : [appId, teamId]))
  }

  /** Whether this bot can take an owner's private reply despite a groups-only reply scope. */
  hasOpenImQuestion(appId: string, teamId?: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM activity_entries e
      WHERE e.type = 'escalation' AND e.user_response_json IS NULL
        AND json_extract(e.content_json, '$.resolution') IS NULL
        AND COALESCE(json_extract(e.content_json, '$.deadlineReviewRequired'), 0) = 0
        AND (json_extract(e.content_json, '$.deadlineAt') IS NULL OR json_extract(e.content_json, '$.deadlineAt') > ?)
        AND (e.app_id = ? OR (? IS NOT NULL AND json_extract(e.content_json, '$.teamContext.teamId') = ?))
        AND NOT EXISTS (SELECT 1 FROM runtime_closed_runs r WHERE r.run_id = e.run_id)
      LIMIT 1`).get(Date.now(), appId, teamId ?? null, teamId ?? null)
  }

  closeTaskEscalations(teamId: string, epochId: string): ActivityEntry[] {
    return this.db.transaction(() => {
      const ids = this.db.prepare(`SELECT id FROM activity_entries WHERE json_extract(content_json, '$.teamContext.teamId') = ?
        AND json_extract(content_json, '$.teamContext.epochId') = ?`).all(teamId, epochId) as { id: string }[]
      return ids.map(({ id }) => this.closeDecision(id)).filter((entry): entry is ActivityEntry => !!entry)
    })()
  }

  private withContinuation(entry: ActivityEntry): ActivityEntry {
    const row = this.db.prepare('SELECT * FROM decision_continuations WHERE entry_id = ?').get(entry.id) as
      { status: EscalationContinuation['status']; attempts: number; updated_at: number; error: string | null } | undefined
    if (row) entry.continuation = { status: row.status, attempts: row.attempts, updatedAt: row.updated_at, error: row.error ?? undefined }
    return entry
  }

  acceptDecision(appId: string, entryId: string, response: unknown): ActivityEntry {
    return this.db.transaction(() => {
      const entry = this.getEntry(entryId)
      if (!entry || entry.appId !== appId || entry.type !== 'escalation') throw new Error('Decision not found')
      try {
        validateDecisionResponse(response, entry.content)
      } catch (error) {
        const reason = (error as Error).message
        console.warn('[Runtime] Decision answer rejected', { appId, entryId, reason })
        throw new EscalationAnswerValidationError(reason)
      }
      const answers = getEscalationAnswers(response)
      if (entry.userResponse) {
        const same = (value: EscalationAnswer[]) => JSON.stringify(value.map(({ choice, text }) => ({ choice, text })))
        if (same(getEscalationAnswers(entry.userResponse)) !== same(answers)) throw new Error('This decision has already been answered differently')
        return entry
      }
      if (entry.content.resolution || this.isRunClosed(entry.runId)) throw new Error('This decision is closed')
      if (entry.content.deadlineReviewRequired) throw new Error('Confirm the historical deadline before answering')
      if (entry.content.deadlineAt !== undefined && entry.content.deadlineAt <= Date.now()) throw new Error('This decision has expired')
      const now = Date.now()
      this.stmtUpdateEntryResponse.run(JSON.stringify({ ...response, ts: now }), entryId)
      this.db.prepare(`INSERT INTO decision_continuations(entry_id, app_id, status, updated_at) VALUES (?, ?, 'queued', ?)`).run(entryId, appId, now)
      return this.getEntry(entryId)!
    })()
  }

  getQueuedContinuations(): ActivityEntry[] {
    const rows = this.db.prepare(`SELECT e.* FROM activity_entries e JOIN decision_continuations c ON c.entry_id = e.id
      WHERE c.status = 'queued' ORDER BY c.updated_at, e.id`).all() as EntryRow[]
    return rows.map(row => this.withContinuation(rowToEntry(row)))
  }

  updateContinuation(entryId: string, status: EscalationContinuation['status'], error?: string): void {
    this.db.prepare(`UPDATE decision_continuations SET status = ?, error = ?, updated_at = ?,
      attempts = attempts + CASE WHEN ? = 'running' THEN 1 ELSE 0 END
      WHERE entry_id = ? AND status != 'cancelled'`).run(status, error ?? null, Date.now(), status, entryId)
  }

  needsDecisionReceipt(entryId: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM decision_continuations WHERE entry_id = ? AND receipt_published = 0').get(entryId)
  }

  markDecisionReceiptPublished(entryId: string): void {
    this.db.prepare('UPDATE decision_continuations SET receipt_published = 1 WHERE entry_id = ?').run(entryId)
  }

  getContinuationSummary(): Record<string, number> {
    return Object.fromEntries((this.db.prepare('SELECT status, COUNT(*) AS count FROM decision_continuations GROUP BY status').all() as { status: string; count: number }[]).map(row => [row.status, row.count]))
  }

  recoverContinuations(): number {
    return this.db.prepare(`UPDATE decision_continuations SET status = 'queued', updated_at = ?
      WHERE status = 'running'`).run(Date.now()).changes
  }

  getDirectoryDecisionCounts(): Record<string, { pending: number; solo: number; continuations: number }> {
    const result: Record<string, { pending: number; solo: number; continuations: number }> = {}
    const pending = this.db.prepare(`SELECT app_id, COUNT(*) AS pending,
      SUM(CASE WHEN json_extract(content_json, '$.teamContext.epochId') IS NULL THEN 1 ELSE 0 END) AS solo
      FROM activity_entries WHERE type = 'escalation' AND user_response_json IS NULL
      AND json_extract(content_json, '$.resolution') IS NULL GROUP BY app_id`).all() as Array<{ app_id: string; pending: number; solo: number }>
    for (const row of pending) result[row.app_id] = { pending: row.pending, solo: row.solo, continuations: 0 }
    const continuations = this.db.prepare(`SELECT app_id, COUNT(*) AS count FROM decision_continuations
      WHERE status IN ('queued', 'running') GROUP BY app_id`).all() as Array<{ app_id: string; count: number }>
    for (const row of continuations) (result[row.app_id] ??= { pending: 0, solo: 0, continuations: 0 }).continuations = row.count
    return result
  }

  getDirectoryRecentRuns(appIds: string[]): Array<{ appId: string; runId: string; sessionKey: string; startedAt: number; durationMs?: number; status: string; stopped: number; closed: number }> {
    if (appIds.length > 100) throw new Error('Directory batch exceeds 100 people')
    return this.db.prepare(`SELECT r.app_id AS appId, r.run_id AS runId, r.session_key AS sessionKey,
      r.started_at AS startedAt, r.duration_ms AS durationMs, r.status, r.stopped_at IS NOT NULL AS stopped,
      EXISTS(SELECT 1 FROM runtime_closed_runs closed WHERE closed.run_id = r.run_id) AS closed FROM json_each(?) person JOIN automation_runs r
      ON r.run_id IN (SELECT run_id FROM automation_runs WHERE app_id = person.value ORDER BY started_at DESC, run_id DESC LIMIT 5)
      ORDER BY r.started_at DESC, r.run_id DESC`).all(JSON.stringify(appIds)) as Array<{ appId: string; runId: string; sessionKey: string; startedAt: number; durationMs?: number; status: string; stopped: number; closed: number }>
  }

  getDecisionCounts(appId: string): { pending: number; solo: number; continuations: number } {
    const counts = this.db.prepare(`SELECT COUNT(*) AS pending,
      COALESCE(SUM(CASE WHEN json_extract(content_json, '$.teamContext.epochId') IS NULL THEN 1 ELSE 0 END), 0) AS solo
      FROM activity_entries WHERE app_id = ? AND type = 'escalation' AND user_response_json IS NULL
      AND json_extract(content_json, '$.resolution') IS NULL`).get(appId) as { pending: number; solo: number }
    const continuation = this.db.prepare(`SELECT COUNT(*) AS count FROM decision_continuations WHERE app_id = ? AND status IN ('queued', 'running')`).get(appId) as { count: number }
    return { ...counts, continuations: continuation.count }
  }

  hasQueuedSoloContinuation(appId: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM decision_continuations c JOIN activity_entries e ON e.id = c.entry_id
      WHERE c.app_id = ? AND c.status IN ('queued', 'running') AND json_extract(e.content_json, '$.teamContext') IS NULL LIMIT 1`).get(appId)
  }

  confirmDeadline(appId: string, entryId: string, deadlineAt: number | null): ActivityEntry {
    const entry = this.getPendingEscalation(appId, entryId)
    if (!entry) throw new Error('Decision no longer pending')
    if (deadlineAt !== null && (!Number.isFinite(deadlineAt) || deadlineAt <= Date.now())) throw new Error('Choose a future deadline')
    if (entry.content.deadlineReviewRequired && entry.content.deadlineAt !== undefined) {
      entry.content.deadlineReview = {
        originalDeadlineAt: entry.content.deadlineReview?.originalDeadlineAt ?? entry.content.deadlineAt,
        confirmedAt: Date.now(), deadlineAt,
      }
    }
    entry.content.deadlineAt = deadlineAt ?? undefined
    entry.content.deadlineReviewRequired = undefined
    this.db.prepare('UPDATE activity_entries SET content_json = ? WHERE id = ?').run(JSON.stringify(entry.content), entryId)
    console.log('[Runtime] Decision deadline confirmed', { appId, entryId, deadlineAt })
    return entry
  }

  expireDecisions(now: number): ActivityEntry[] {
    const rows = this.db.prepare(`UPDATE activity_entries SET content_json = json_set(content_json, '$.resolution', json(?))
      WHERE type = 'escalation' AND user_response_json IS NULL AND json_extract(content_json, '$.resolution') IS NULL
      AND COALESCE(json_extract(content_json, '$.deadlineReviewRequired'), 0) = 0
      AND json_extract(content_json, '$.deadlineAt') <= ? RETURNING *`).all(JSON.stringify({ reason: 'expired', ts: now }), now) as EntryRow[]
    return rows.map(row => this.withContinuation(rowToEntry(row)))
  }

  private closeDecision(entryId: string, reason: 'task_closed' | 'dismissed' = 'task_closed'): ActivityEntry | null {
    const entry = this.getEntry(entryId)
    if (!entry || entry.type !== 'escalation') return null
    const canCancelContinuation = entry.continuation && ['queued', 'running', 'failed'].includes(entry.continuation.status)
    if ((entry.userResponse || entry.content.resolution) && !canCancelContinuation) return null
    if (canCancelContinuation) this.updateContinuation(entryId, 'cancelled')
    if (!entry.userResponse && !entry.content.resolution) {
      entry.content.resolution = { reason, ts: Date.now() }
      delete entry.content.deadlineReviewRequired
      this.db.prepare('UPDATE activity_entries SET content_json = ? WHERE id = ?').run(JSON.stringify(entry.content), entryId)
    }
    return this.getEntry(entryId)
  }

  /**
   * Close one unanswered request without answering it. The run stays open, so
   * this is the only exit for a request whose work outlives it — a team
   * member's conversation epoch never ends on its own.
   */
  dismissDecision(entryId: string): ActivityEntry | null {
    return this.closeDecision(entryId, 'dismissed')
  }

  closeRun(runId: string): ActivityEntry[] {
    return this.db.transaction(() => {
      this.db.prepare('INSERT OR IGNORE INTO runtime_closed_runs VALUES (?, ?)').run(runId, Date.now())
      return this.getEntriesForRun(runId).map(entry => this.closeDecision(entry.id)).filter((entry): entry is ActivityEntry => !!entry)
    })()
  }

  hasUnfinishedRunDecision(runId: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM activity_entries e LEFT JOIN decision_continuations c ON c.entry_id = e.id
      WHERE e.run_id = ? AND e.type = 'escalation' AND (
        (e.user_response_json IS NULL AND json_extract(e.content_json, '$.resolution') IS NULL)
        OR json_extract(e.content_json, '$.resolution.reason') = 'expired'
        OR c.status IN ('queued', 'running', 'failed')) LIMIT 1`).get(runId)
  }

  markRunStopped(runId: string): void {
    this.db.prepare('UPDATE automation_runs SET stopped_at = ? WHERE run_id = ?').run(Date.now(), runId)
  }

  wasRunStopped(runId: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM automation_runs WHERE run_id = ? AND stopped_at IS NOT NULL').get(runId)
  }

  isRunClosed(runId: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM runtime_closed_runs WHERE run_id = ?').get(runId)
  }

  pinRunEnvironments(appId: string, environment: ExecutionEnvironment): void {
    this.db.prepare('UPDATE automation_runs SET environment_json = ? WHERE app_id = ? AND environment_json IS NULL').run(JSON.stringify(environment), appId)
  }

  pinRunEnvironment(runId: string, environment: ExecutionEnvironment): void {
    this.db.prepare('UPDATE automation_runs SET environment_json = ? WHERE run_id = ? AND environment_json IS NULL')
      .run(JSON.stringify(environment), runId)
  }

  replaceRunEnvironment(runId: string, environment: ExecutionEnvironment): void {
    this.db.prepare('UPDATE automation_runs SET environment_json = ? WHERE run_id = ?')
      .run(JSON.stringify(environment), runId)
  }

  /**
   * Rewrite every historical environment in the caller's relocation transaction.
   * Rows that were in `notice.fromSpacePath` are marked to announce the change; unannounced notices carry over.
   */
  relocateAppEnvironments(
    appId: string,
    chatEnvironment: ExecutionEnvironment,
    automationEnvironment: ExecutionEnvironment,
    notice?: { kind: WorkspaceNoticeKind; fromSpacePath: string },
  ): number {
    const replacement = `CASE
      WHEN @noticeFrom IS NOT NULL AND json_extract(environment_json, '$.spacePath') = @noticeFrom
        THEN json_set(@environment, '$.pendingWorkspaceNotice', json_object('kind', @noticeKind))
      WHEN json_extract(environment_json, '$.pendingWorkspaceNotice') IS NOT NULL
        THEN json_set(@environment, '$.pendingWorkspaceNotice', json_extract(environment_json, '$.pendingWorkspaceNotice'))
      ELSE @environment END`
    const noticeFrom = notice?.fromSpacePath ?? null
    const noticeKind = notice?.kind ?? null
    return this.db.transaction(() =>
      this.db.prepare(`UPDATE app_session_environments SET environment_json = ${replacement} WHERE app_id = @appId`)
        .run({ environment: JSON.stringify(chatEnvironment), appId, noticeFrom, noticeKind }).changes
      + this.db.prepare(`UPDATE automation_runs SET environment_json = ${replacement} WHERE app_id = @appId`)
        .run({ environment: JSON.stringify(automationEnvironment), appId, noticeFrom, noticeKind }).changes
    )()
  }

  listAppNativeSessionIds(appId: string): string[] {
    return (this.db.prepare(`SELECT DISTINCT session_id FROM automation_runs
      WHERE app_id = ? AND session_id IS NOT NULL`).all(appId) as Array<{ session_id: string }>).map(row => row.session_id)
  }

  listAppEnvironments(appId: string): ExecutionEnvironment[] {
    const rows = this.db.prepare(`SELECT environment_json FROM app_session_environments WHERE app_id = ?
      UNION SELECT environment_json FROM automation_runs WHERE app_id = ? AND environment_json IS NOT NULL`)
      .all(appId, appId) as Array<{ environment_json: string }>
    return rows.map(row => JSON.parse(row.environment_json))
  }

  listAppIdsPinnedInSpace(spaceId: string): string[] {
    const rows = this.db.prepare(`SELECT app_id FROM app_session_environments WHERE ${PINNED_IN_SPACE}
      UNION SELECT app_id FROM automation_runs WHERE environment_json IS NOT NULL AND ${PINNED_IN_SPACE}`)
      .all({ spaceId }) as Array<{ app_id: string }>
    return rows.map(row => row.app_id)
  }

  /** Bound the reverse lookup of opaque chat keys to one primary-key range, not the entire session registry. */
  listLocalChatKeys(appId: string): string[] {
    const prefix = buildLocalSessionKey(appId, '')
    const rows = this.db.prepare(`SELECT session_key FROM app_session_environments
      WHERE session_key >= ? AND session_key < ? ORDER BY session_key LIMIT 128`)
      .all(prefix, `${prefix}\uffff`) as Array<{ session_key: string }>
    return rows.map(row => row.session_key)
  }

  getSessionEnvironment(sessionKey: string): ExecutionEnvironment | undefined {
    const row = this.db.prepare('SELECT environment_json FROM app_session_environments WHERE session_key = ?').get(sessionKey) as { environment_json: string } | undefined
    return row ? JSON.parse(row.environment_json) : undefined
  }

  pinSessionEnvironment(sessionKey: string, appId: string, environment: ExecutionEnvironment): ExecutionEnvironment {
    this.db.prepare('INSERT OR IGNORE INTO app_session_environments VALUES (?, ?, ?)').run(sessionKey, appId, JSON.stringify(environment))
    return this.getSessionEnvironment(sessionKey)!
  }

  replaceSessionEnvironment(sessionKey: string, appId: string, environment: ExecutionEnvironment): ExecutionEnvironment {
    const result = this.db.prepare(`INSERT INTO app_session_environments (session_key, app_id, environment_json) VALUES (?, ?, ?)
      ON CONFLICT(session_key) DO UPDATE SET environment_json = excluded.environment_json
      WHERE app_session_environments.app_id = excluded.app_id`).run(sessionKey, appId, JSON.stringify(environment))
    if (!result.changes) throw new Error('The session environment belongs to another execution actor')
    return this.getSessionEnvironment(sessionKey)!
  }

  deleteSessionEnvironment(sessionKey: string): void {
    this.db.prepare('DELETE FROM app_session_environments WHERE session_key = ?').run(sessionKey)
  }

  countSessionEnvironments(appId: string): number {
    const sessions = this.listSessionEnvironments(appId)
    const storageKeys = new Set<string>()
    for (const session of sessions) {
      const legacyPrefix = `legacy-file:${appId}:`
      const chatPrefix = `app-chat:${appId}`
      if (!session.sessionKey.startsWith(chatPrefix) && !session.sessionKey.startsWith(legacyPrefix)) continue
      const runId = session.sessionKey.startsWith(legacyPrefix) ? session.sessionKey.slice(legacyPrefix.length)
        : session.sessionKey === chatPrefix ? 'chat' : `chat-${session.sessionKey.slice(chatPrefix.length + 1).replace(/:/g, '-')}`
      if (runId !== 'chat' && !runId.startsWith('chat-')) continue
      storageKeys.add(JSON.stringify([session.environment.spacePath, runId]))
    }
    return storageKeys.size
  }

  listRetainedCapabilityEnvironments(): Array<{ appId: string; sessionKey?: string; environment: ExecutionEnvironment }> {
    const sessions = this.db.prepare(`SELECT app_id, session_key, environment_json FROM app_session_environments
      WHERE session_key LIKE 'app-chat:%' OR session_key LIKE 'legacy-file:%'`).all() as Array<{ app_id: string; session_key: string; environment_json: string }>
    const runs = this.db.prepare(`SELECT app_id, environment_json FROM automation_runs WHERE run_id IN (
      SELECT run_id FROM automation_runs WHERE status IN ('running', 'waiting_user') AND stopped_at IS NULL
      UNION SELECT e.run_id FROM activity_entries e
        WHERE e.type = 'escalation' AND e.user_response_json IS NULL
          AND (json_extract(e.content_json, '$.resolution') IS NULL OR json_extract(e.content_json, '$.resolution.reason') = 'expired')
      UNION SELECT e.run_id FROM decision_continuations c JOIN activity_entries e ON e.id = c.entry_id
        WHERE c.status IN ('queued', 'running', 'failed')
      ) AND environment_json IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM runtime_closed_runs closed WHERE closed.run_id = automation_runs.run_id
      )`).all() as Array<{ app_id: string; environment_json: string }>
    return [
      ...sessions.map(row => ({ appId: row.app_id, sessionKey: row.session_key, environment: JSON.parse(row.environment_json) })),
      ...runs.map(row => ({ appId: row.app_id, environment: JSON.parse(row.environment_json) })),
    ]
  }

  listSessionEnvironments(appId: string): Array<{ sessionKey: string; environment: ExecutionEnvironment }> {
    const rows = this.db.prepare('SELECT session_key, environment_json FROM app_session_environments WHERE app_id = ?')
      .all(appId) as Array<{ session_key: string; environment_json: string }>
    return rows.map(row => ({ sessionKey: row.session_key, environment: JSON.parse(row.environment_json) }))
  }

  /** The working directories named by environments pinned in this space (chat sessions, team seats, runs). */
  listSpaceWorkDirs(spaceId: string): string[] {
    const rows = this.db.prepare(`
      SELECT json_extract(environment_json, '$.workDir') AS work_dir FROM app_session_environments WHERE ${PINNED_IN_SPACE}
      UNION SELECT json_extract(environment_json, '$.workDir') FROM automation_runs WHERE environment_json IS NOT NULL AND ${PINNED_IN_SPACE}
    `).all({ spaceId }) as Array<{ work_dir: string | null }>
    return rows.map(row => row.work_dir).filter((dir): dir is string => !!dir)
  }

  /**
   * The space's working directory was changed: every environment pinned in it —
   * chat sessions, team seats and runs a person may continue — names the new
   * folder from now on. Its storage and memory paths are Halo's and stay.
   *
   * @returns how many environments were re-pointed
   */
  repointSpaceWorkDir(spaceId: string, workDir: string): number {
    const moved = `environment_json = json_set(environment_json, '$.workDir', @workDir)`
    return this.db.transaction(() =>
      this.db.prepare(`UPDATE app_session_environments SET ${moved} WHERE ${PINNED_IN_SPACE}`).run({ spaceId, workDir }).changes
      + this.db.prepare(`UPDATE automation_runs SET ${moved} WHERE environment_json IS NOT NULL AND ${PINNED_IN_SPACE}`).run({ spaceId, workDir }).changes
    )()
  }

  // ── Data Lifecycle ──────────────────────────

  /**
   * Remove old completed runs and their associated activity entries.
   *
   * Deletes runs (and cascade-deletes their entries) where:
   * - The run is finished (status != 'running' and status != 'waiting_user')
   * - The run's started_at is older than the retention cutoff
   *
   * @param retentionMs - Maximum age in milliseconds. Defaults to 1 year.
   * @returns Number of runs deleted (entries are cascade-deleted).
   */
  pruneOldData(retentionMs: number = DEFAULT_RETENTION_MS): number {
    const cutoff = Date.now() - retentionMs
    // activity_entries no longer carries a run_id FK (chat/team entries use a
    // sentinel run with no parent), so a run delete no longer cascades to its
    // entries — remove them explicitly first to keep cleanup behaviour intact.
    return this.db.transaction(() => {
      this.db.prepare(`
        DELETE FROM activity_entries
        WHERE run_id IN (
          SELECT run_id FROM automation_runs
          WHERE started_at < ? AND status NOT IN ('running', 'waiting_user')
          AND NOT EXISTS (SELECT 1 FROM activity_entries e WHERE e.run_id = automation_runs.run_id AND e.type = 'escalation'
            AND e.user_response_json IS NULL AND json_extract(e.content_json, '$.resolution') IS NULL)
          AND NOT EXISTS (SELECT 1 FROM decision_continuations c JOIN activity_entries e ON e.id = c.entry_id
            WHERE e.run_id = automation_runs.run_id AND c.status IN ('queued', 'running', 'failed'))
        )
      `).run(cutoff)
      const result = this.db.prepare(`
        DELETE FROM automation_runs
        WHERE started_at < ?
          AND status NOT IN ('running', 'waiting_user')
          AND NOT EXISTS (SELECT 1 FROM activity_entries e WHERE e.run_id = automation_runs.run_id)
      `).run(cutoff)
      return result.changes
    })()
  }
}
