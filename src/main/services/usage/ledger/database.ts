import { randomUUID } from 'node:crypto'
import { closeSync, existsSync, fsyncSync, openSync, readdirSync, renameSync, statSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type Database from 'better-sqlite3'
import { createDatabaseManager, isSchemaAheadError } from '../../../platform/store/node'
import { createTelemetryRecorder, telemetryStatus } from '../telemetry-ledger'
import type { DeliveryRetentionStamp } from '../telemetry-contract'
import { createUsageRetention } from './retention'
import { createEviction } from './eviction'
import { markWorkDayChanged } from './history-changes'
import { USAGE_FORMAT_VERSION } from '../../../../shared/types/usage'
import type { UsageStatus } from '../../../../shared/types/usage'
import { materializeFact, type UsageContext, type UsageDimension, type UsageFact } from '../facts'
import { localDay } from '../metrics'
import { createProjector, type Dimensions } from './projections'
import { createProjections, dropProjections, PROJECTION_VERSION, usageMigrations } from './schema'
import { decodeFact, type FactRow } from './record'
import { requireAbsentHost } from './host-presence'
import { lockWriter } from './writer-lock'
import { hasCompatibleReadSchema } from './read-compatibility'

export { decodeFact } from './record'

export interface UsageHost { runId: string; pid?: number; presence?: boolean }

function legacyHostAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

function syncPath(path: string, directory = false) {
  const fd = openSync(path, directory ? 'r' : 'r+')
  try { fsyncSync(fd) } finally { closeSync(fd) }
}

function storedContext(context?: UsageContext) {
  if (!context) return null
  const withoutName = (dimension?: UsageDimension) => dimension && { ...dimension, name: undefined }
  return JSON.stringify({ ...context, app: withoutName(context.app), team: withoutName(context.team), workspace: withoutName(context.workspace) })
}

export function createUsageDatabase(path: string, clock: () => number = Date.now, onMaintenance?: (finished: boolean) => void,
  host: UsageHost = { runId: randomUUID() }, retentionStamp?: DeliveryRetentionStamp) {
  const manager = createDatabaseManager(path)
  let releaseWriter: (() => void) | undefined
  let connection: Database.Database | undefined
  let recording: UsageStatus['recording'] = 'not_started'
  let newerDatabase: UsageStatus['newerDatabase']
  let rebuilding = false
  let rebuildAt = 0
  let rebuildTo = 0
  let rebuildTask: NodeJS.Immediate | undefined
  let recoveryTask: NodeJS.Immediate | undefined
  let cleanupTask: NodeJS.Immediate | undefined
  let cleanupAfter = 0
  let recoveryCutoff = 0
  let retention: ReturnType<typeof createUsageRetention> | undefined
  let batchWriter: ReturnType<typeof createWriter> | undefined
  const statements = new Map<string, Database.Statement>()
  let dimensions = new Map<string, { id: number; name?: string; deleted: boolean; exportable: boolean; lastSeen: number }>()

  function db(): Database.Database {
    if (!connection) throw new Error('Usage database is not open')
    return connection
  }
  function statement(sql: string) {
    let prepared = statements.get(sql)
    if (!prepared) { prepared = db().prepare(sql); statements.set(sql, prepared) }
    return prepared
  }
  function getMeta(key: string): string | null {
    const row = statement('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined
    return row?.value ?? null
  }
  function setMeta(key: string, value: string | number) {
    statement('INSERT INTO meta VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value))
  }

  function durable<T>(action: () => T): T {
    const connection = db()
    connection.pragma('synchronous = FULL')
    try { return connection.transaction(action).immediate() }
    finally { connection.pragma('synchronous = NORMAL') }
  }

  function nextCommit() {
    setMeta('commit_seq', Number(getMeta('commit_seq')) + 1)
  }

  function dimension(kind: string, value: UsageDimension | undefined, at: number): number {
    if (!value?.key) return 0
    const cacheKey = `${kind}:${value.key}`
    const current = dimensions.get(cacheKey)
    const exportable = Boolean(value.name && !value.deleted && (kind === 'team' ? value.formal === true : kind === 'app' && value.localOnly === false))
    if (current && (value.name === undefined || (value.name === current.name && exportable === current.exportable)) &&
        (value.deleted === undefined || value.deleted === current.deleted) && at < current.lastSeen + 3_600_000) {
      dimensions.delete(cacheKey)
      dimensions.set(cacheKey, current)
      return current.id
    }
    const row = statement(`INSERT INTO dim(kind, key, display_name, deleted, first_seen_at, last_seen_at, exportable)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(kind, key) DO UPDATE SET
        display_name = CASE WHEN deleted OR excluded.deleted THEN NULL
          WHEN excluded.last_seen_at >= last_seen_at THEN COALESCE(excluded.display_name, display_name) ELSE display_name END,
        exportable = CASE WHEN deleted OR excluded.deleted THEN 0
          WHEN excluded.last_seen_at >= last_seen_at AND excluded.display_name IS NOT NULL THEN excluded.exportable ELSE exportable END,
        deleted = MAX(deleted, excluded.deleted),
        first_seen_at = MIN(first_seen_at, excluded.first_seen_at), last_seen_at = MAX(last_seen_at, excluded.last_seen_at)
      RETURNING id, display_name, deleted, last_seen_at, exportable`).get(kind, value.key, value.deleted ? null : value.name || null,
      Number(Boolean(value.deleted)), at, at, Number(exportable)) as {
      id: number; display_name: string | null; deleted: number; last_seen_at: number; exportable: number
    }
    if (kind !== 'model' && (row.display_name !== (current?.name ?? null) || row.deleted)) markWorkDayChanged(db())
    dimensions.delete(cacheKey)
    dimensions.set(cacheKey, { id: row.id, name: row.display_name ?? undefined, deleted: Boolean(row.deleted),
      lastSeen: row.last_seen_at, exportable: Boolean(row.exportable) })
    if (dimensions.size > 2_000) dimensions.delete(dimensions.keys().next().value!)
    return row.id
  }

  function markDeleted(kind: 'app' | 'team' | 'workspace' | 'chat', keys: readonly string[], pending: boolean) {
    if (!keys.length || (!pending && !connection && path !== ':memory:' && !existsSync(path))) return false
    open()
    if (!writable()) throw new Error('USAGE_LEDGER_NOT_WRITABLE')
    const ids = JSON.stringify(keys)
    const changed = durable(() => {
      const updated = statement(`UPDATE dim SET deleted = 1, display_name = NULL, exportable = 0
        WHERE kind = ? AND key IN (SELECT value FROM json_each(?)) AND deleted = 0`).run(kind, ids).changes
      if (pending) {
        const now = clock()
        statement(`INSERT OR IGNORE INTO dim(kind, key, deleted, first_seen_at, last_seen_at)
          SELECT ?, value, 1, ?, ? FROM json_each(?)`).run(kind, now, now, ids)
      }
      nextCommit()
      return updated > 0
    })
    for (const key of keys) dimensions.delete(`${kind}:${key}`)
    return changed
  }

  function modelDimension(fact: UsageFact) {
    return fact.kind === 'model_attempt' || fact.kind === 'model_dispatch'
      ? dimension('model', fact.payload.responseModel ?? fact.payload.model, fact.occurredAt) : 0
  }
  function dimensionsOf(fact: UsageFact): Dimensions {
    return {
      app: dimension('app', fact.context?.app, fact.occurredAt),
      team: dimension('team', fact.context?.team, fact.occurredAt),
      workspace: dimension('workspace', fact.context?.workspace, fact.occurredAt),
    }
  }

  function createWriter() {
    const project = createProjector(db())
    const recordTelemetry = createTelemetryRecorder(db())
    const existingFact = statement('SELECT * FROM fact WHERE event_id = ?')
    const insertFact = statement(`INSERT INTO fact (event_id, kind, v, occurred_at, observed_at, tz_offset_min, day,
      activity_id, segment_id, request_id, attempt, dispatch, tool_call_id, work_kind, feature, owner_node_id,
      conversation_id, app_dim, team_dim, workspace_dim, context, payload, time_zone, seq, source_run, source_seq)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    return db().transaction((facts: readonly UsageFact[], liveDispatches?: readonly (string | undefined)[]) => {
      let inserted = 0
      let conflicts = 0
      let seq = Number(getMeta('fact_high_water'))
      let previous: UsageFact | undefined
      let context: string | null = null
      let previousDims: Dimensions | undefined
      let day = ''
      const cutoff = retention!.archiveCutoff()
      const evicted = Number(getMeta('evicted_through'))
      for (let index = 0; index < facts.length; index++) {
        const fact = facts[index]
        const existing = existingFact.get(fact.eventId) as FactRow | undefined
        if (existing) {
          const prior = decodeFact(existing)
          if (!isDeepStrictEqual(prior.payload, JSON.parse(JSON.stringify(fact.payload))) || prior.kind !== fact.kind || prior.v !== fact.v ||
              prior.activityId !== fact.activityId || prior.segmentId !== fact.segmentId || prior.requestId !== fact.requestId ||
              prior.attempt !== fact.attempt || prior.dispatch !== fact.dispatch || prior.toolCallId !== fact.toolCallId) conflicts++
          continue
        }
        if ((cutoff && !retention!.accepts(fact, cutoff)) || (evicted && retention!.expired(fact, evicted, liveDispatches?.[index]))) { conflicts++; continue }
        const sameContext = previous?.context === fact.context
        const dims: Dimensions = sameContext && previousDims && previous?.occurredAt === fact.occurredAt ? previousDims : dimensionsOf(fact)
        previousDims = dims
        if (!sameContext) context = storedContext(fact.context)
        if (previous?.occurredAt !== fact.occurredAt || previous.tzOffsetMin !== fact.tzOffsetMin) {
          day = localDay(fact.occurredAt, fact.tzOffsetMin)
        }
        insertFact.run(
          fact.eventId, fact.kind, fact.v, fact.occurredAt, fact.observedAt, fact.tzOffsetMin, day,
          fact.activityId ?? null, fact.segmentId ?? null, fact.requestId ?? null, fact.attempt ?? null, fact.dispatch ?? null, fact.toolCallId ?? null,
          fact.context?.workKind ?? 'unattributed', fact.context?.feature ?? null, fact.context?.ownerNodeId ?? null,
          fact.context?.conversationId ?? null, dims.app, dims.team, dims.workspace, context,
          JSON.stringify(fact.payload), fact.timeZone ?? null, ++seq, fact.sourceRun ?? null, fact.sourceSeq ?? null)
        inserted++
        if (!rebuilding) project(fact, seq, dims, modelDimension(fact), day, previous)
        if (fact.telemetry) recordTelemetry(fact, seq)
        previous = fact
      }
      if (conflicts) setMeta('conflict_count', Number(getMeta('conflict_count')) + conflicts)
      if (inserted) {
        setMeta('fact_high_water', seq)
        nextCommit()
        if (!getMeta('recording_started_at')) setMeta('recording_started_at', facts[0].occurredAt)
      }
      return { inserted, conflicts }
    })
  }

  function append(facts: readonly UsageFact[], liveDispatches?: readonly (string | undefined)[]) {
    if (!facts.length || !open() || !writable()) return { inserted: 0, conflicts: 0 }
    const budget = retention!.storage()
    if (budget.paused) throw new Error('USAGE_STORAGE_PAUSED')
    if (rebuilding && !rebuildTask) prepareProjections()
    else if (!rebuilding && recoveryCutoff && !recoveryTask) recover()
    const result = commit(facts, liveDispatches)
    if (budget.reclaim || (budget.nearLimit && retention!.storage().reclaim)) scheduleCleanup()
    return result
  }

  function scheduleCleanup() {
    if (cleanupTask || rebuilding || recoveryCutoff || !writable() || clock() < cleanupAfter) return
    let evict: ReturnType<typeof createEviction> | undefined
    let removed = 0, restricted = 0
    const tick = () => {
      cleanupTask = undefined
      try {
        const budget = retention!.storage(removed > 0)
        if (!budget.paused && (budget.reclaim || getMeta('eviction_activity')) && writable() && !rebuilding && !recoveryCutoff) {
          evict ??= createEviction(db())
          const page = evict(clock(), retentionStamp?.())
          removed += page.removed
          restricted += page.restricted ?? 0
          if (page.more) {
            cleanupTask = setImmediate(tick).unref()
            return
          }
          cleanupAfter = clock() + 60_000
          if (!removed) console.warn('[Usage] No settled history eligible for capacity cleanup', { bytes: budget.ledgerBytes })
        }
      } catch (error) {
        cleanupAfter = clock() + 60_000
        console.warn('[Usage] History cleanup deferred', { removed, code: (error as NodeJS.ErrnoException).code })
      }
      if (removed) {
        console.info('[Usage] Reclaimed oldest usage history', { removed, restrictedDeliveries: restricted })
        onMaintenance?.(true)
      }
    }
    cleanupTask = setImmediate(tick).unref()
  }

  function commit(facts: readonly UsageFact[], liveDispatches?: readonly (string | undefined)[]) {
    try {
      return batchWriter!(facts, liveDispatches)
    } catch (error) {
      dimensions.clear()
      throw error
    }
  }

  function markUnverifiedActivity() {
    const through = Number(getMeta('legacy_open_through'))
    if (through) statement(`UPDATE p_activity SET status = 'unknown'
      WHERE ended_at IS NULL AND execution_seq <= ? AND status = 'running'`).run(through)
  }

  function finishRebuild() {
    if (!retention!.restore()) return false
    markUnverifiedActivity()
    setMeta('projection_version', PROJECTION_VERSION)
    setMeta('rebuild_version', 0)
    nextCommit()
    return true
  }

  function prepareProjections() {
    if (Number(getMeta('projection_version')) !== PROJECTION_VERSION) {
      rebuilding = true
      if (Number(getMeta('fact_high_water')) > 0 && !retention!.storage().canRebuild) {
        batchWriter ??= createWriter()
        return
      }
      if (Number(getMeta('rebuild_version')) !== PROJECTION_VERSION) {
        db().transaction(() => {
          db().exec(`${dropProjections}\n${createProjections}`)
          retention!.resetRestore()
          setMeta('rebuild_version', PROJECTION_VERSION)
          setMeta('rebuild_at', 0)
          setMeta('rebuild_to', Number(getMeta('fact_high_water')))
          if (!statement('SELECT 1 FROM fact LIMIT 1').get()) rebuilding = !finishRebuild()
        })()
      }
      if (rebuilding) beginRebuild()
    }
    batchWriter = createWriter()
    if (!rebuilding) recover()
  }

  function beginRebuild() {
    rebuilding = true
    rebuildAt = Number(getMeta('rebuild_at'))
    rebuildTo = Number(getMeta('rebuild_to'))
    const project = createProjector(db())
    const draining = getMeta('eviction_activity')
    const retiredThrough = Number(getMeta('eviction_seq'))
    const replay = db().transaction(() => {
      // Finish the fixed prefix first, then catch up with writes received during replay.
      const through = rebuildAt < rebuildTo ? rebuildTo : Number(getMeta('fact_high_water'))
      const rows = statement('SELECT * FROM fact WHERE seq > ? AND seq <= ? ORDER BY seq LIMIT 500').all(rebuildAt, through) as FactRow[]
      for (const row of rows) {
        if (row.v > USAGE_FORMAT_VERSION || (draining && row.activity_id === draining && row.seq <= retiredThrough)) continue
        const fact = decodeFact(row)
        project(fact, row.seq, { app: row.app_dim, team: row.team_dim, workspace: row.workspace_dim }, modelDimension(fact))
      }
      if (!rows.length && through >= Number(getMeta('fact_high_water')) && finishRebuild()) return undefined
      const next = rows.at(-1)?.seq ?? through
      setMeta('rebuild_at', next)
      return next
    })
    const tick = () => {
      rebuildTask = undefined
      try {
        if (!retention!.storage().canRebuild) {
          console.warn('[Usage] Projection replay paused for storage pressure', { through: rebuildAt })
          onMaintenance?.(true)
          return
        }
        const next = replay()
        if (next === undefined) {
          rebuilding = false
          recover()
          if (!recoveryTask) {
            if (retention!.storage().reclaim || getMeta('eviction_activity')) scheduleCleanup()
            onMaintenance?.(true)
          }
        } else {
          rebuildAt = next
          rebuildTask = setImmediate(tick).unref()
          onMaintenance?.(false)
        }
      } catch (error) {
        rebuilding = false
        recording = 'error'
        dimensions.clear()
        onMaintenance?.(true)
        console.error('[Usage] Could not rebuild ledger projections', { code: (error as { code?: string }).code })
      }
    }
    rebuildTask = setImmediate(tick).unref()
  }

  function recover() {
    if (!recoveryCutoff) return
    let segmentCursor = ''
    let activityCursor = ''
    let segmentsDone = false
    const now = Number(getMeta('recovery_at'))
    const priorRun = getMeta('recovery_run')
    const unverifiedThrough = Number(getMeta('legacy_open_through'))
    let hasActivity = false
    const contextFrom = (raw: string | null) => raw ? JSON.parse(raw) as UsageContext : undefined
    const tick = () => {
      recoveryTask = undefined
      try {
        if (!retention!.storage().canRebuild) {
          console.warn('[Usage] Recovery paused for storage pressure', { through: recoveryCutoff })
          onMaintenance?.(true)
          return
        }
        const facts: UsageFact[] = []
        if (!segmentsDone) {
          const rows = statement(`SELECT s.segment_id, s.activity_id, s.last_fact_at, f.context
            FROM p_segment s JOIN fact f ON f.seq = s.start_seq
            WHERE s.ended_at IS NULL AND s.segment_id > ? AND s.start_seq > ? AND s.start_seq <= ? ORDER BY s.segment_id LIMIT 50`)
            .all(segmentCursor, unverifiedThrough, recoveryCutoff) as { segment_id: string; activity_id: string; last_fact_at: number; context: string | null }[]
          for (const row of rows) facts.push(materializeFact({ kind: 'segment_ended', eventId: `se:${row.segment_id}`,
            segmentId: row.segment_id, activityId: row.activity_id, context: contextFrom(row.context), occurredAt: row.last_fact_at,
            payload: { endedBy: 'shutdown', synthetic: true } }, now))
          segmentCursor = rows.at(-1)?.segment_id ?? segmentCursor
          segmentsDone = rows.length < 50
        } else {
          const rows = statement(`SELECT a.activity_id, a.execution_id, a.last_fact_at, a.open_decisions, a.work_kind, f.context
            FROM p_activity a JOIN fact f ON f.seq = a.execution_seq
            WHERE a.ended_at IS NULL AND a.activity_id > ? AND a.execution_seq > ? AND a.execution_seq <= ? ORDER BY a.activity_id LIMIT 50`)
            .all(activityCursor, unverifiedThrough, recoveryCutoff) as { activity_id: string; execution_id: string | null; last_fact_at: number; open_decisions: number; work_kind: string; context: string | null }[]
          for (const row of rows) {
            const activityId = row.activity_id
            const context = contextFrom(row.context)
            const awaiting = row.open_decisions > 0 && (row.work_kind === 'automation' || row.work_kind === 'team')
            if (!awaiting) {
              const executionId = row.execution_id ?? activityId
              facts.push(materializeFact({ kind: 'activity_ended', eventId: `ae:${activityId}:${executionId}`, activityId,
                context, occurredAt: row.last_fact_at, payload: { executionId, outcome: 'unknown', endedBy: 'shutdown', synthetic: true } }, now))
            }
            hasActivity = true
            facts.push(materializeFact({ kind: 'recording_gap', eventId: `gap:${priorRun}:${activityId}`, activityId, context,
              payload: { reason: 'unclean_shutdown', from: row.last_fact_at, to: now, knownLost: null } }, now))
          }
          if (rows.length < 50) {
            if (!hasActivity) {
              facts.push(materializeFact({ kind: 'recording_gap', eventId: `gap:${priorRun}`, occurredAt: now,
                payload: { reason: 'unclean_shutdown', from: Number(getMeta('recovery_from')), to: now, knownLost: null } }, now))
            }
            commit(facts)
            setMeta('recovery_cutoff', 0)
            recoveryCutoff = 0
            if (retention!.storage().reclaim || getMeta('eviction_activity')) scheduleCleanup()
            onMaintenance?.(true)
            return
          }
          activityCursor = rows.at(-1)!.activity_id
        }
        commit(facts)
        recoveryTask = setImmediate(tick).unref()
      } catch (error) {
        recording = 'error'
        onMaintenance?.(true)
        console.error('[Usage] Could not recover unfinished usage records', { code: (error as { code?: string }).code })
      }
    }
    recoveryTask = setImmediate(tick).unref()
  }

  function claimHost() {
    const previous = getMeta('host_run_id')
    const sameRun = previous === host.runId
    const highWater = Number(getMeta('fact_high_water'))
    recoveryCutoff = Number(getMeta('recovery_cutoff'))
    if (!sameRun && getMeta('clean_shutdown') === '0' && (highWater || previous)) {
      const now = clock()
      const last = statement('SELECT observed_at FROM fact ORDER BY seq DESC LIMIT 1').pluck().get()
      setMeta('recovery_from', typeof last === 'number' ? Math.min(last, now) : now)
      setMeta('recovery_at', now)
      setMeta('recovery_run', previous ?? randomUUID())
      // A legacy database has no verifiable owner. Report the gap without settling its executions.
      if (!previous && highWater) setMeta('legacy_open_through', highWater)
      recoveryCutoff = previous && highWater ? highWater : -1
      setMeta('recovery_cutoff', recoveryCutoff)
    }
    setMeta('host_run_id', host.runId)
    setMeta('host_pid', host.pid ?? 0)
    setMeta('host_presence', host.presence ? 1 : 0)
    setMeta('clean_shutdown', 0)
  }

  function connect() {
    if (path !== ':memory:') releaseWriter ??= lockWriter(path)
    const existing = path !== ':memory:' && existsSync(path)
    const corruptPrefix = `${basename(path)}.corrupt.`
    const backupsBefore = existing ? readdirSync(dirname(path)).filter(name => name.startsWith(corruptPrefix)).length : 0
    connection = manager.getAppDatabase()
    connection.pragma('busy_timeout = 0')
    const hasMeta = Boolean(statement("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'meta'").get())
    const previous = hasMeta && getMeta('host_run_id')
    let owner: string | undefined
    if (previous && previous !== host.runId) {
      const presence = getMeta('host_presence')
      if (presence === '1') owner = previous
      if (presence === null) {
        const pid = Number(getMeta('host_pid'))
        if (pid > 0 && !(pid === host.pid && getMeta('clean_shutdown') === '1') && legacyHostAlive(pid)) {
          throw new Error('USAGE_LEDGER_BUSY')
        }
      }
    }
    return { existing, corruptPrefix, backupsBefore, hasMeta, owner }
  }

  function open(): Database.Database {
    if (connection) return connection
    try {
      const state = connect()
      if (state.owner) throw new Error('USAGE_LEDGER_BUSY')
      return initialize(state)
    } catch (error) { return failedOpen(error) }
  }

  async function openWorker(existingOnly: boolean) {
    if (connection || (existingOnly && !existsSync(path))) return
    try {
      const state = connect()
      if (state.owner) await requireAbsentHost(path, state.owner)
      initialize(state)
    } catch (error) { failedOpen(error) }
  }

  function failedOpen(error: unknown): never {
    close(false)
    recording = 'error'
    throw error
  }

  function openNewerDatabase() {
    const connection = db()
    connection.pragma('query_only = ON')
    recording = 'disabled_newer_db'
    const commit = getMeta('commit_seq')
    const readable = getMeta('ledger_id') && commit && Number.isSafeInteger(Number(commit)) && Number(commit) >= 0 &&
      Number(getMeta('projection_version')) >= PROJECTION_VERSION && Number(getMeta('rebuild_version')) === 0 &&
      Number(getMeta('recovery_cutoff')) === 0 && hasCompatibleReadSchema(connection)
    newerDatabase = readable ? 'read_only' : 'incompatible'
    console.warn('[Usage] Recording disabled for a newer ledger', { mode: newerDatabase })
    return connection
  }

  function initialize({ existing, corruptPrefix, backupsBefore, hasMeta }: ReturnType<typeof connect>) {
    const connection = db()
    newerDatabase = undefined
    if (!existing && !hasMeta && !statement('SELECT 1 FROM sqlite_schema LIMIT 1').get()) {
      // WAL has already initialized the file header; only vacuum a brand-new empty database.
      connection.pragma('auto_vacuum = INCREMENTAL')
      if (connection.pragma('auto_vacuum', { simple: true }) !== 2) connection.exec('VACUUM')
    }
    if (hasMeta && (Number(getMeta('format_version')) > USAGE_FORMAT_VERSION ||
      Number(getMeta('projection_version')) > PROJECTION_VERSION || Number(getMeta('rebuild_version')) > PROJECTION_VERSION)) {
      return openNewerDatabase()
    }
    try {
      manager.runMigrations(connection, 'usage', usageMigrations, { snapshotBeforeMigration: false })
    } catch (error) {
      if (!isSchemaAheadError(error)) throw error
      return openNewerDatabase()
    }
    retention = createUsageRetention(connection, clock)
    durable(() => {
      if (!getMeta('format_version')) setMeta('format_version', USAGE_FORMAT_VERSION)
      if (!getMeta('origin_instance_id')) setMeta('origin_instance_id', randomUUID())
      if (!getMeta('ledger_id')) setMeta('ledger_id', randomUUID())
      if (!getMeta('commit_seq')) setMeta('commit_seq', 0)
      if (!getMeta('fact_high_water')) setMeta('fact_high_water', Number(statement('SELECT MAX(seq) FROM fact').pluck().get()))
      claimHost()
    })
    recording = getMeta('recording_started_at') ? 'on' : 'not_started'
    prepareProjections()
    if (existing && getMeta('eviction_activity')) scheduleCleanup()
    if (existing && readdirSync(dirname(path)).filter(name => name.startsWith(corruptPrefix)).length > backupsBefore) {
      const now = clock()
      append([materializeFact({ kind: 'recording_gap', eventId: `gap:${randomUUID()}`, occurredAt: now,
        payload: { reason: 'db_reset', from: now, to: now, knownLost: null } }, now)])
    }
    return connection
  }

  function close(clean: boolean, idle = false) {
    disconnect(clean, idle)
    releaseWriter?.()
    releaseWriter = undefined
  }

  function disconnect(clean: boolean, idle = false) {
    if (cleanupTask) clearImmediate(cleanupTask)
    cleanupTask = undefined
    cleanupAfter = 0
    if (rebuildTask) clearImmediate(rebuildTask)
    rebuildTask = undefined
    if (recoveryTask) clearImmediate(recoveryTask)
    recoveryTask = undefined
    if (clean && connection && !rebuilding && !recoveryCutoff && writable()) {
      durable(() => {
        const legacy = idle ? Number(getMeta('legacy_open_through')) : 0
        const unfinished = idle && (statement('SELECT 1 FROM p_segment WHERE ended_at IS NULL AND start_seq > ? LIMIT 1').get(legacy) ||
          statement('SELECT 1 FROM p_activity WHERE ended_at IS NULL AND execution_seq > ? LIMIT 1').get(legacy))
        setMeta('clean_shutdown', unfinished ? 0 : 1)
        if (!idle) {
          setMeta('host_pid', 0)
          setMeta('host_presence', 0)
        }
      })
    }
    recoveryCutoff = 0
    manager.closeAll()
    connection = undefined
    retention = undefined
    batchWriter = undefined
    statements.clear()
    dimensions = new Map()
    rebuilding = false
  }

  function verifyReplacement(expected: string) {
    open()
    if (getMeta('ledger_id') !== expected) throw new Error('USAGE_LEDGER_CHANGED')
    if (process.platform === 'win32') syncPath(path)
    else syncPath(dirname(path), true)
  }

  async function replaceWithEmpty(onReplaced: () => void, nextId: string = randomUUID()) {
    open()
    if (!writable() || path === ':memory:') throw new Error('USAGE_LEDGER_NOT_WRITABLE')
    const staging = await mkdtemp(join(dirname(path), '.usage-clear-'))
    const replacementPath = join(staging, basename(path))
    const replacement = createUsageDatabase(replacementPath, clock, undefined, host)
    try {
      replacement.open()
      if (!replacement.ready) throw new Error('USAGE_STORAGE_PAUSED')
      const origin = getMeta('origin_instance_id')
      if (origin) replacement.setMeta('origin_instance_id', origin)
      replacement.setMeta('ledger_id', nextId)
      replacement.setMeta('cleared_at', clock())
      replacement.close(true, true)
      syncPath(replacementPath)
      const current = db()
      const checkpoint = current.pragma('wal_checkpoint(TRUNCATE)') as { busy: number }[]
      if (checkpoint[0]?.busy !== 0) throw new Error('USAGE_LEDGER_BUSY')
      disconnect(false)
      if ([`${path}-wal`, `${path}-shm`, `${replacementPath}-wal`, `${replacementPath}-shm`].some(existsSync)) throw new Error('USAGE_LEDGER_BUSY')
      renameSync(replacementPath, path)
      verifyReplacement(nextId)
      recording = 'not_started'
      onReplaced()
    } finally {
      replacement.close(false)
      try { await rm(staging, { recursive: true, force: true }) } catch {
        console.warn('[Usage] Could not remove the empty replacement staging directory')
      }
    }
  }

  function writable() { return recording !== 'disabled_newer_db' && recording !== 'error' }

  function status(): UsageStatus {
    if (!connection && path !== ':memory:' && !existsSync(path)) return { recording, rebuilding: null, recordingStartedAt: null, dbBytes: null }
    open()
    const storage = writable() && retention ? retention.storage() : undefined
    if (storage && rebuilding && !rebuildTask && storage.canRebuild) prepareProjections()
    if (storage?.canRebuild && !rebuilding && recoveryCutoff && !recoveryTask) recover()
    const start = getMeta('recording_started_at')
    const since = newerDatabase === 'read_only' ? Number(getMeta('detail_since')) : storage?.detailSince
    const bytes = path === ':memory:' ? null : statSync(path, { throwIfNoEntry: false })?.size ?? null
    const walBytes = path === ':memory:' ? 0 : statSync(`${path}-wal`, { throwIfNoEntry: false })?.size ?? 0
    return {
      recording: recording === 'not_started' && start ? 'on' : recording,
      ...(newerDatabase ? { newerDatabase } : {}),
      ...(since && Number.isFinite(new Date(since).getTime()) ? { detailSince: since } : {}),
      rebuilding: storage?.paused ? null : rebuilding ? { progress: rebuildTo ? Math.min(1, rebuildAt / rebuildTo) : 0 }
        : recoveryCutoff ? { progress: 1 } : null,
      recordingStartedAt: start === null ? null : Number(start), dbBytes: bytes === null ? null : bytes + walBytes,
      ...(storage ? { storage, delivery: telemetryStatus(db()) } : {}),
    }
  }

  function exportPath() {
    open()
    if (!writable()) throw new Error('USAGE_LEDGER_NOT_WRITABLE')
    if (rebuilding || recoveryCutoff) throw new Error('USAGE_LEDGER_REBUILDING')
    if (!retention!.storage().canExport) throw new Error('USAGE_STORAGE_PAUSED')
    return path
  }

  return { open, openWorker, append, markDeleted, close, replaceWithEmpty, verifyReplacement, status, exportPath, getMeta, setMeta,
    get writable() { return writable() }, get maintaining() { return Boolean(rebuildTask || recoveryTask || cleanupTask) },
    get ready() { return writable() && !rebuilding && !recoveryCutoff } }
}

export type UsageDatabase = ReturnType<typeof createUsageDatabase>