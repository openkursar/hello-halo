import type Database from 'better-sqlite3'
import { USAGE_FORMAT_VERSION, USAGE_PAGE_SIZE, type ActivityDetail } from '../../../../shared/types/usage'
import { incompatible, readComponents, readNumber, readProfile, readText, requireVersion } from './record-fields'
import type { UsageFact } from '../facts'
import { mergeUsageInto, normalizeUsage, measureUsage } from '../metrics'
import { decodeFact, type FactRow } from '../ledger/record'
import type { ActivitySnapshot } from './activity-snapshot'

export function snapshotPage(db: Database.Database, cursor?: string) {
  const high = Number(db.prepare("SELECT value FROM meta WHERE key = 'fact_high_water'").pluck().get() ?? 0)
  const generation = String(db.prepare("SELECT value FROM meta WHERE key = 'ledger_id'").pluck().get() ?? 'local')
  if (cursor !== undefined && (typeof cursor !== 'string' || !/^[\w-]{1,64}:\d{1,16}:\d{1,10}$/.test(cursor))) throw new Error('Invalid usage cursor')
  const [id, boundary, position] = cursor?.split(':') ?? []
  const through = Number(boundary ?? high)
  const offset = Number(position ?? 0)
  if ((id && id !== generation) || !Number.isSafeInteger(through) || through > high) throw new Error('Invalid usage snapshot')
  return { high, generation, through, offset, next: `${generation}:${through}:${offset + USAGE_PAGE_SIZE}`,
    previous: offset ? `${generation}:${through}:${Math.max(0, offset - USAGE_PAGE_SIZE)}` : null }
}

const visible = 'm.activity_id = ? AND m.seq <= ? AND (m.assigned_seq IS NULL OR m.assigned_seq <= ?)'
const billed = '(m.counted = 1 OR m.superseded_seq > ?)'

export function activityTotals(db: Database.Database, activityId: string, through: number) {
  // SQLite takes bare columns from the row supplying the single MAX, including a tied maximum.
  const { requestId, attempt, tokens, ...counts } = db.prepare(`SELECT COUNT(DISTINCT request_id) AS requests, COUNT(*) AS attempts,
    COALESCE(SUM(attempt > 1),0) AS retries, COALESCE(SUM(sends),0) AS dispatches,
    request_id AS requestId, attempt, MAX(amount) AS tokens FROM (
      SELECT request_id, attempt, SUM(${billed}) AS sends,
        SUM(m.tokens) FILTER (WHERE ${billed} AND m.coverage <> 'none') AS amount
      FROM p_model m WHERE ${visible} GROUP BY request_id, attempt
    )`).get(through, through, activityId, through, through) as ActivityDetail['counts'] & { requestId: string; attempt: number; tokens: number | null }
  const largestRequest = tokens != null && tokens > 0 && counts.attempts > 1 ? { requestId, attempt, tokens } : undefined
  const summary = normalizeUsage()
  for (const json of db.prepare(`SELECT CASE WHEN f.v <> ${USAGE_FORMAT_VERSION} THEN NULL
      WHEN p.seq IS NULL THEN f.payload ELSE json_object('usage', json_extract(f.payload, '$.usage')) END
    FROM p_model m JOIN fact f USING(seq) LEFT JOIN p_input_profile p USING(seq)
    WHERE ${visible} AND ${billed}`).pluck().iterate(activityId, through, through, through) as Iterable<string | null>) {
    if (json == null) incompatible('model version')
    mergeUsageInto(summary, readComponents(JSON.parse(json)?.usage))
  }
  let reportedCumulative = 0
  for (const row of db.prepare("SELECT v, payload FROM fact WHERE activity_id = ? AND kind = 'usage_observation' AND seq <= ?")
    .iterate(activityId, through) as Iterable<Pick<FactRow, 'v' | 'payload'>>) {
    requireVersion(row.v)
    reportedCumulative = Math.max(reportedCumulative, measureUsage(readComponents(JSON.parse(row.payload)?.cumulative)).total)
  }
  const unlinkedAttempts = db.prepare(`SELECT COUNT(*) FROM p_model m WHERE activity_id = ? AND seq <= ? AND dispatch = 0
    AND counted = 0 AND superseded_seq IS NULL AND NOT EXISTS (SELECT 1 FROM p_model d
      WHERE d.request_id = m.request_id AND d.attempt = m.attempt AND d.dispatch > 0 AND d.seq <= ?)`)
    .pluck().get(activityId, through, through) as number
  return { counts, summary, reportedCumulative, unlinkedAttempts, largestRequest }
}

type AttemptPosition = [firstSeq: number, ordinal: number, executionNumber: number | null]
type PositionWindow<T> = { start: number; rows: T[] }
export interface EvidenceIndex {
  attempts?: PositionWindow<AttemptPosition>
  actions?: PositionWindow<number>
  executions?: { id: string; number: number }[]
}

// Keep one window of numeric positions, not the payloads. The extra position signals another page.
const windowSize = 400 * USAGE_PAGE_SIZE
function positions<T>(index: PositionWindow<T> | undefined, offset: number, read: (limit: number, skip: number) => T[]) {
  const start = Math.floor(offset / windowSize) * windowSize
  if (!index || offset < index.start || (start !== index.start && index.rows.length > windowSize)) {
    index = { start, rows: read(windowSize + 1, start) }
  }
  const from = offset - index.start
  return { page: index.rows.slice(from, from + USAGE_PAGE_SIZE + 1), index }
}

function attemptPositions(db: Database.Database, snapshot: ActivitySnapshot, limit: number, offset: number) {
  const { activityId, through, request, execution } = snapshot
  return db.prepare(`WITH attempts AS (
      SELECT m.request_id, m.attempt, MIN(m.seq) AS first_seq, MIN(m.segment_id) AS segment,
        MIN(m.started_at) AS started
      FROM p_model m WHERE ${visible} GROUP BY m.request_id, m.attempt
    ), executions AS (
      SELECT segment_id, execution_id, DENSE_RANK() OVER (ORDER BY first_segment) AS execution_number FROM (
        SELECT segment_id, execution_id, MIN(start_seq) OVER (PARTITION BY execution_id) AS first_segment
        FROM p_segment WHERE activity_id = ? AND start_seq <= ?)
    ), requests AS (
      SELECT request_id, segment, DENSE_RANK() OVER (PARTITION BY COALESCE(e.execution_id, segment) ORDER BY MIN(started) NULLS LAST, MIN(first_seq)) AS ordinal
      FROM attempts LEFT JOIN executions e ON e.segment_id = segment GROUP BY request_id, segment
    ) SELECT a.first_seq, r.ordinal, e.execution_number FROM attempts a JOIN requests r ON r.request_id = a.request_id AND r.segment IS a.segment
      LEFT JOIN executions e ON e.segment_id = a.segment WHERE (? IS NULL OR a.request_id = ?) AND (? IS NULL OR e.execution_id = ?)
        AND (? IS NULL OR a.attempt = ?)
      ORDER BY started NULLS LAST, first_seq LIMIT ? OFFSET ?`)
    .raw().all(activityId, through, through, activityId, through, request, request, execution, execution, snapshot.attempt ?? null, snapshot.attempt ?? null, limit, offset) as AttemptPosition[]
}

function actionPositions(db: Database.Database, snapshot: ActivitySnapshot, limit: number, offset: number) {
  const { activityId, through, request, execution } = snapshot
  return db.prepare(`SELECT seq FROM fact WHERE activity_id = ? AND seq <= ? AND kind IN ('tool_call', 'skill_load')
    AND (? IS NULL OR request_id = ?) AND (kind = 'skill_load' OR json_extract(payload, '$.excludedFromTotal') = 0)
    AND (? IS NULL OR segment_id IN (SELECT segment_id FROM p_segment WHERE activity_id = ? AND execution_id = ? AND start_seq <= ?))
    AND (? IS NULL OR attempt = ?)
    ORDER BY seq LIMIT ? OFFSET ?`).pluck().all(activityId, through, request, request, execution, activityId, execution, through, snapshot.attempt ?? null, snapshot.attempt ?? null, limit, offset) as number[]
}

export function activityEvidence(db: Database.Database, snapshot: ActivitySnapshot, offset: number, index: EvidenceIndex) {
  const { activityId, through } = snapshot
  const executions = index.executions ??= db.prepare(`SELECT execution_id AS id, ROW_NUMBER() OVER (ORDER BY MIN(start_seq)) AS number
    FROM p_segment WHERE activity_id = ? AND start_seq <= ? GROUP BY execution_id ORDER BY number LIMIT 101`)
    .all(activityId, through) as { id: string; number: number }[]
  const attempts = positions(index.attempts, offset, (limit, skip) => attemptPositions(db, snapshot, limit, skip))
  const actions = positions(index.actions, offset, (limit, skip) => actionPositions(db, snapshot, limit, skip))
  index.attempts = attempts.index
  index.actions = actions.index
  const select = db.prepare(`SELECT f.*, ${billed} AS counted, s.execution_id FROM p_model first
    JOIN p_model m ON m.request_id = first.request_id AND m.attempt = first.attempt JOIN fact f ON f.seq = m.seq
    LEFT JOIN p_segment s ON s.segment_id = m.segment_id AND s.activity_id = m.activity_id AND s.start_seq <= ?
    WHERE first.seq = ? AND ${visible} ORDER BY m.dispatch`)
  const linked = db.prepare(`SELECT v, payload FROM fact INDEXED BY fact_receipt WHERE request_id = ? AND attempt = ?
    AND activity_id = ? AND seq <= ? AND kind = 'tool_call' AND json_extract(payload, '$.excludedFromTotal') = 0
    ORDER BY seq LIMIT ?`)
  let unsupportedProfiles = 0
  const groups = []
  const models: { fact: UsageFact<'model_attempt' | 'model_dispatch'>; counted: number }[] = []
  const refs = new Set<string>()
  for (const [seq, ordinal, executionNumber] of attempts.page.slice(0, USAGE_PAGE_SIZE)) {
    const rows = select.all(through, through, seq, activityId, through, through) as (FactRow & { counted: number; execution_id: string | null })[]
    const first = rows[0]
    const calls = linked.all(first.request_id, first.attempt, activityId, through, USAGE_PAGE_SIZE + 1) as Pick<FactRow, 'v' | 'payload'>[]
    const tools = calls.slice(0, USAGE_PAGE_SIZE).map(({ v, payload }) => {
      requireVersion(v)
      return toolName(JSON.parse(payload))
    })
    groups.push({ ordinal, executionId: first.execution_id, executionNumber: executionNumber ?? undefined, tools, moreTools: calls.length > USAGE_PAGE_SIZE })
    for (const row of rows) {
      requireVersion(row.v)
      const fact = decodeFact(row) as UsageFact<'model_attempt' | 'model_dispatch'>
      const payload = fact.payload
      payload.usage = readComponents(payload.usage)
      if (payload.inputProfile !== undefined) {
        payload.inputProfile = readProfile(payload.inputProfile)
        if (!payload.inputProfile) unsupportedProfiles++
        else for (const [, ref] of payload.inputProfile.sources) refs.add(ref)
      }
      models.push({ fact, counted: row.counted })
    }
  }
  if (unsupportedProfiles) console.warn('[Usage] Omitted incompatible input profiles on activity page', { count: unsupportedProfiles })
  const names = new Map<string, string>()
  if (refs.size) {
    for (const row of db.prepare('SELECT ref, name FROM p_input_name WHERE ref IN (SELECT value FROM json_each(?))')
      .iterate(JSON.stringify([...refs])) as Iterable<{ ref: string; name: string }>) names.set(row.ref, row.name)
  }
  const tools: ActivityDetail['tools'] = []
  const skills: ActivityDetail['skills'] = []
  const entries = db.prepare('SELECT * FROM fact WHERE seq IN (SELECT value FROM json_each(?)) ORDER BY seq')
    .all(JSON.stringify(actions.page.slice(0, USAGE_PAGE_SIZE))) as FactRow[]
  for (const entry of entries) {
    requireVersion(entry.v)
    const fact = decodeFact(entry)
    if (fact.kind === 'tool_call') {
      const call = fact.payload
      if (call.resultTokens != null && (!Number.isSafeInteger(call.resultTokens) || call.resultTokens < 0)) incompatible('tool result tokens')
      tools.push({ requestId: fact.requestId, attempt: fact.attempt, ...toolName(call), produced: call.resultTokens,
        outcome: readText(call.outcome), errorClass: call.errorClass == null ? null : readText(call.errorClass),
        toolMs: call.startedAt === null ? null : readNumber(call.endedAt) - readNumber(call.startedAt), requestedAt: readNumber(call.requestedAt) })
    } else if (fact.kind === 'skill_load') {
      const { skill, scope, entryMode, outcome } = fact.payload
      skills.push({ name: readText(skill?.name ?? skill?.key), scope: readText(scope), entryMode: readText(entryMode),
        outcome: readText(outcome), occurredAt: fact.occurredAt })
    }
  }
  return { models, names, groups, tools, skills, executions: executions.length <= 100 ? executions : undefined,
    more: attempts.page.length > USAGE_PAGE_SIZE || actions.page.length > USAGE_PAGE_SIZE }
}

function toolName(call: UsageFact<'tool_call'>['payload']) {
  const server = call.mcpServer?.name ?? call.mcpServer?.key
  return { name: readText(call.tool?.name ?? call.tool?.key), serverName: server == null ? null : readText(server) }
}

// Sweep sorted endpoints in the read process. Parallel intervals consume wall time once, with waits taking precedence.
export function elapsedBreakdown(db: Database.Database, activity: string, through: number, start: number, end: number, awaiting: boolean) {
  const events = db.prepare(`WITH ranges AS (
      SELECT CASE f.kind WHEN 'tool_call' THEN 'tool' WHEN 'decision_opened' THEN 'decision_wait'
          WHEN 'interval' THEN json_extract(f.payload, '$.intervalKind') ELSE 'model' END AS kind,
        CASE WHEN f.kind = 'decision_opened' THEN f.occurred_at ELSE json_extract(f.payload, '$.startedAt') END AS t0,
        CASE WHEN f.kind = 'decision_opened' THEN COALESCE(closed.occurred_at, ?) ELSE json_extract(f.payload, '$.endedAt') END AS t1
      FROM fact f LEFT JOIN fact closed ON f.kind = 'decision_opened' AND closed.kind = 'decision_closed' AND closed.seq <= ?
        AND closed.event_id = 'dc:' || json_extract(f.payload, '$.decisionId') AND (closed.activity_id IS NULL OR closed.activity_id = f.activity_id)
      WHERE f.activity_id = ? AND f.seq <= ? AND f.seq > CASE WHEN f.activity_id=(SELECT value FROM meta WHERE key='eviction_activity')
        THEN CAST((SELECT value FROM meta WHERE key='eviction_seq') AS INTEGER) ELSE 0 END AND (f.kind IN ('decision_opened','interval')
        OR (f.kind = 'tool_call' AND json_extract(f.payload, '$.excludedFromTotal') = 0))
      UNION ALL SELECT 'model', m.started_at, m.ended_at FROM p_model m WHERE ${visible}
    ) SELECT t0 AS at, kind, 1 AS delta FROM ranges WHERE t1 > t0
      UNION ALL SELECT t1, kind, -1 FROM ranges WHERE t1 > t0 ORDER BY at`)
    .iterate(awaiting ? end : null, through, activity, through, activity, through, through) as Iterable<{at: number; kind: string; delta: number}>
  const state: Record<string, number> = Object.create(null)
  const wait = { queueMs: 0, askUserMs: 0, decisionMs: 0, elicitationMs: 0 }
  let modelMs = 0, toolMs = 0, waitMs = 0, last = start
  for (const { at, kind, delta } of events) {
    const until = Math.max(start, Math.min(end, at))
    const ms = until - last
    if (state.queue) wait.queueMs += ms
    if (state.ask_user) wait.askUserMs += ms
    if (state.decision_wait) wait.decisionMs += ms
    if (state.elicitation) wait.elicitationMs += ms
    if (state.queue || state.ask_user || state.decision_wait || state.elicitation) waitMs += ms
    else if (state.tool) toolMs += ms
    else if (state.model || state.retry_backoff) modelMs += ms
    state[kind] = (state[kind] ?? 0) + delta
    last = until
  }
  const elapsedMs = Math.max(0, end - start)
  return { elapsedMs, modelMs, toolMs, waitMs, otherMs: elapsedMs - modelMs - toolMs - waitMs, wait }
}
