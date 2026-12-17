import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync, renameSync, statSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type Database from 'better-sqlite3'
import { createDatabaseManager, isSchemaAheadError } from '../../../platform/store'
import { USAGE_FORMAT_VERSION } from '../../../../shared/types/usage'
import type { UsageStatus } from '../../../../shared/types/usage'
import { materializeFact, type UsageContext, type UsageDimension, type UsageFact } from '../facts'
import { localDay } from '../metrics'
import { createProjector, type Dimensions } from './projections'
import { createProjections, dropProjections, PROJECTION_VERSION, usageMigrations } from './schema'
import { decodeFact, type FactRow } from './record'

export { decodeFact } from './record'

export function createUsageDatabase(path: string, clock: () => number = Date.now, onMaintenance?: (finished: boolean) => void) {
  const manager = createDatabaseManager(path)
  let connection: Database.Database | undefined
  let recording: UsageStatus['recording'] = 'not_started'
  let rebuilding = false
  let rebuildAt = 0
  let rebuildTo = 0
  let rebuildTask: NodeJS.Immediate | undefined
  let recoveryTask: NodeJS.Immediate | undefined
  let recoveryCutoff = 0
  let batchWriter: ((facts: readonly UsageFact[]) => { inserted: number; conflicts: number }) | undefined
  const statements = new Map<string, Database.Statement>()
  let dimensions = new Map<string, { id: number; name?: string; deleted?: boolean; lastSeen: number }>()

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

  function dimension(kind: string, value: UsageDimension | undefined, at: number): number {
    if (!value?.key) return 0
    const cacheKey = `${kind}:${value.key}`
    const current = dimensions.get(cacheKey)
    if (current && (value.name === undefined || value.name === current.name) && (value.deleted === undefined || value.deleted === current.deleted) && at < current.lastSeen + 3_600_000) {
      dimensions.delete(cacheKey)
      dimensions.set(cacheKey, current)
      return current.id
    }
    const row = statement(`INSERT INTO dim(kind, key, display_name, deleted, first_seen_at, last_seen_at) VALUES (?, ?, ?, COALESCE(?, 0), ?, ?)
      ON CONFLICT(kind, key) DO UPDATE SET
        display_name = CASE WHEN deleted OR excluded.deleted THEN NULL
          WHEN excluded.last_seen_at >= last_seen_at THEN COALESCE(excluded.display_name, display_name) ELSE display_name END,
        deleted = MAX(deleted, excluded.deleted),
        first_seen_at = MIN(first_seen_at, excluded.first_seen_at), last_seen_at = MAX(last_seen_at, excluded.last_seen_at)
      RETURNING id, display_name, deleted, last_seen_at`).get(kind, value.key, value.deleted ? null : value.name ?? null, value.deleted === undefined ? null : Number(value.deleted),
    at, at) as { id: number; display_name: string | null; deleted: number; last_seen_at: number }
    dimensions.delete(cacheKey)
    dimensions.set(cacheKey, { id: row.id, name: row.display_name ?? undefined, deleted: Boolean(row.deleted), lastSeen: row.last_seen_at })
    if (dimensions.size > 2_000) dimensions.delete(dimensions.keys().next().value!)
    return row.id
  }

  function markDeleted(kind: 'app' | 'team' | 'workspace', keys: readonly string[], pending: boolean) {
    if (!keys.length || (!pending && !connection && path !== ':memory:' && !existsSync(path))) return false
    open()
    if (!writable()) throw new Error('USAGE_LEDGER_NOT_WRITABLE')
    const ids = JSON.stringify(keys)
    const changed = db().transaction(() => {
      const updated = statement(`UPDATE dim SET deleted = 1, display_name = NULL
        WHERE kind = ? AND key IN (SELECT value FROM json_each(?)) AND deleted = 0`).run(kind, ids).changes
      if (pending) {
        const now = clock()
        statement(`INSERT OR IGNORE INTO dim(kind, key, deleted, first_seen_at, last_seen_at)
          SELECT ?, value, 1, ?, ? FROM json_each(?)`).run(kind, now, now, ids)
      }
      return updated > 0
    })()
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
    return db().transaction((facts: readonly UsageFact[]) => {
      let inserted = 0
      let conflicts = 0
      for (const fact of facts) {
        const existing = statement('SELECT * FROM fact WHERE event_id = ?').get(fact.eventId) as FactRow | undefined
        if (existing) {
          const prior = decodeFact(existing)
          if (!isDeepStrictEqual(prior.payload, JSON.parse(JSON.stringify(fact.payload))) || prior.kind !== fact.kind || prior.v !== fact.v ||
              prior.activityId !== fact.activityId || prior.segmentId !== fact.segmentId || prior.requestId !== fact.requestId ||
              prior.attempt !== fact.attempt || prior.dispatch !== fact.dispatch || prior.toolCallId !== fact.toolCallId) conflicts++
          continue
        }
        const dims = dimensionsOf(fact)
        const row = statement(`INSERT INTO fact (event_id, kind, v, occurred_at, observed_at, tz_offset_min, day,
          activity_id, segment_id, request_id, attempt, dispatch, tool_call_id, work_kind, feature, owner_node_id,
          conversation_id, app_dim, team_dim, workspace_dim, context, payload, time_zone)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          fact.eventId, fact.kind, fact.v, fact.occurredAt, fact.observedAt, fact.tzOffsetMin, localDay(fact.occurredAt, fact.tzOffsetMin),
          fact.activityId ?? null, fact.segmentId ?? null, fact.requestId ?? null, fact.attempt ?? null, fact.dispatch ?? null, fact.toolCallId ?? null,
          fact.context?.workKind ?? 'unattributed', fact.context?.feature ?? null, fact.context?.ownerNodeId ?? null,
          fact.context?.conversationId ?? null, dims.app, dims.team, dims.workspace, fact.context ? JSON.stringify(fact.context) : null,
          JSON.stringify(fact.payload), fact.timeZone ?? null)
        inserted++
        if (!rebuilding) project(fact, Number(row.lastInsertRowid), dims, modelDimension(fact))
      }
      if (conflicts) setMeta('conflict_count', Number(getMeta('conflict_count')) + conflicts)
      if (inserted && !getMeta('recording_started_at')) setMeta('recording_started_at', facts[0].occurredAt)
      return { inserted, conflicts }
    })
  }

  function append(facts: readonly UsageFact[]) {
    if (!facts.length || !open() || !writable()) return { inserted: 0, conflicts: 0 }
    try {
      return batchWriter!(facts)
    } catch (error) {
      dimensions.clear()
      throw error
    }
  }

  function beginRebuild() {
    rebuilding = true
    rebuildAt = 0
    const maxSeq = () => (statement('SELECT COALESCE(MAX(seq), 0) AS seq FROM fact').get() as { seq: number }).seq
    rebuildTo = maxSeq()
    const project = createProjector(db())
    const replay = db().transaction(() => {
      const rows = statement('SELECT * FROM fact WHERE seq > ? ORDER BY seq LIMIT 500').all(rebuildAt) as FactRow[]
      for (const row of rows) {
        if (row.v > USAGE_FORMAT_VERSION) continue
        const fact = decodeFact(row)
        project(fact, row.seq, { app: row.app_dim, team: row.team_dim, workspace: row.workspace_dim }, modelDimension(fact))
      }
      if (!rows.length) setMeta('projection_version', PROJECTION_VERSION)
      return rows.at(-1)?.seq
    })
    const tick = () => {
      rebuildTask = undefined
      try {
        const next = replay()
        if (next === undefined) {
          rebuilding = false
          recover()
          if (!recoveryTask) onMaintenance?.(true)
        } else {
          rebuildAt = next
          rebuildTo = Math.max(rebuildTo, maxSeq())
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
    const now = clock()
    const contextFrom = (raw: string | null) => raw ? JSON.parse(raw) as UsageContext : undefined
    const tick = () => {
      recoveryTask = undefined
      try {
        const facts: UsageFact[] = []
        if (!segmentsDone) {
          const rows = statement(`SELECT s.segment_id, s.activity_id, s.last_fact_at, f.context
            FROM p_segment s JOIN fact f ON f.seq = s.start_seq
            WHERE s.ended_at IS NULL AND s.segment_id > ? AND s.start_seq <= ? ORDER BY s.segment_id LIMIT 50`)
            .all(segmentCursor, recoveryCutoff) as { segment_id: string; activity_id: string; last_fact_at: number; context: string | null }[]
          for (const row of rows) facts.push(materializeFact({ kind: 'segment_ended', eventId: `se:${row.segment_id}`,
            segmentId: row.segment_id, activityId: row.activity_id, context: contextFrom(row.context), occurredAt: row.last_fact_at,
            payload: { endedBy: 'shutdown', synthetic: true } }, now))
          segmentCursor = rows.at(-1)?.segment_id ?? segmentCursor
          segmentsDone = rows.length < 50
        } else {
          const rows = statement(`SELECT a.activity_id, a.execution_id, a.last_fact_at, a.open_decisions, a.work_kind, f.context
            FROM p_activity a JOIN fact f ON f.seq = a.execution_seq
            WHERE a.ended_at IS NULL AND a.activity_id > ? AND a.execution_seq <= ? ORDER BY a.activity_id LIMIT 50`)
            .all(activityCursor, recoveryCutoff) as { activity_id: string; execution_id: string | null; last_fact_at: number; open_decisions: number; work_kind: string; context: string | null }[]
          for (const row of rows) {
            const activityId = row.activity_id
            const context = contextFrom(row.context)
            const awaiting = row.open_decisions > 0 && (row.work_kind === 'automation' || row.work_kind === 'team')
            if (!awaiting) {
              const executionId = row.execution_id ?? activityId
              facts.push(materializeFact({ kind: 'activity_ended', eventId: `ae:${activityId}:${executionId}`, activityId,
                context, occurredAt: row.last_fact_at, payload: { executionId, outcome: 'unknown', endedBy: 'shutdown', synthetic: true } }, now))
            }
            facts.push(materializeFact({ kind: 'recording_gap', eventId: `gap:${randomUUID()}`, activityId, context,
              payload: { reason: 'unclean_shutdown', from: row.last_fact_at, to: now, knownLost: null } }, now))
          }
          if (rows.length < 50) {
            append(facts)
            recoveryCutoff = 0
            onMaintenance?.(true)
            return
          }
          activityCursor = rows.at(-1)!.activity_id
        }
        append(facts)
        recoveryTask = setImmediate(tick).unref()
      } catch (error) {
        recording = 'error'
        onMaintenance?.(true)
        console.error('[Usage] Could not recover unfinished usage records', { code: (error as { code?: string }).code })
      }
    }
    recoveryTask = setImmediate(tick).unref()
  }

  function open(): Database.Database {
    if (connection) return connection
    const existing = path !== ':memory:' && existsSync(path)
    const corruptPrefix = `${basename(path)}.corrupt.`
    const backupsBefore = existing ? readdirSync(dirname(path)).filter(name => name.startsWith(corruptPrefix)).length : 0
    try {
      connection = manager.getAppDatabase()
      connection.pragma('busy_timeout = 0')
      const hasMeta = Boolean(statement("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'meta'").get())
      if (hasMeta && Number(getMeta('format_version')) > USAGE_FORMAT_VERSION) {
        recording = 'disabled_newer_db'
        connection.pragma('query_only = ON')
        return connection
      }
      try {
        manager.runMigrations(connection, 'usage', usageMigrations, { snapshotBeforeMigration: false })
      } catch (error) {
        if (!isSchemaAheadError(error)) throw error
        recording = 'disabled_newer_db'
        connection.pragma('query_only = ON')
        return connection
      }
      if (!getMeta('format_version')) setMeta('format_version', USAGE_FORMAT_VERSION)
      if (!getMeta('origin_instance_id')) setMeta('origin_instance_id', randomUUID())
      const currentProjection = Number(getMeta('projection_version'))
      if (currentProjection > PROJECTION_VERSION) {
        recording = 'disabled_newer_db'
        connection.pragma('query_only = ON')
        return connection
      }
      if (currentProjection !== PROJECTION_VERSION) {
        connection.transaction(() => connection!.exec(`${dropProjections}\n${createProjections}`))()
        if (statement('SELECT 1 FROM fact LIMIT 1').get()) beginRebuild()
        else setMeta('projection_version', PROJECTION_VERSION)
      }
      batchWriter = createWriter()
      recording = getMeta('recording_started_at') ? 'on' : 'not_started'
      if (getMeta('clean_shutdown') === '0') {
        recoveryCutoff = (statement('SELECT COALESCE(MAX(seq), 0) AS seq FROM fact').get() as { seq: number }).seq
      }
      setMeta('clean_shutdown', 0)
      if (!rebuilding) recover()
      if (existing && readdirSync(dirname(path)).filter(name => name.startsWith(corruptPrefix)).length > backupsBefore) {
        const now = clock()
        append([materializeFact({ kind: 'recording_gap', eventId: `gap:${randomUUID()}`, occurredAt: now,
          payload: { reason: 'db_reset', from: now, to: now, knownLost: null } }, now)])
      }
      return connection
    } catch (error) {
      close(false)
      recording = 'error'
      throw error
    }
  }

  function close(clean: boolean) {
    if (rebuildTask) clearImmediate(rebuildTask)
    rebuildTask = undefined
    if (recoveryTask) clearImmediate(recoveryTask)
    recoveryTask = undefined
    if (clean && connection && !rebuilding && !recoveryCutoff && recording !== 'disabled_newer_db' && recording !== 'error') setMeta('clean_shutdown', 1)
    recoveryCutoff = 0
    manager.closeAll()
    connection = undefined
    batchWriter = undefined
    statements.clear()
    dimensions = new Map()
    rebuilding = false
  }

  async function replaceWithEmpty(onReplaced: () => void) {
    open()
    if (!writable() || path === ':memory:') throw new Error('USAGE_LEDGER_NOT_WRITABLE')
    const staging = await mkdtemp(join(dirname(path), '.usage-clear-'))
    const replacementPath = join(staging, basename(path))
    const replacement = createUsageDatabase(replacementPath, clock)
    try {
      replacement.open()
      const origin = getMeta('origin_instance_id')
      if (origin) replacement.setMeta('origin_instance_id', origin)
      replacement.setMeta('cleared_at', clock())
      replacement.close(true)
      const current = db()
      const checkpoint = current.pragma('wal_checkpoint(TRUNCATE)') as { busy: number }[]
      if (checkpoint[0]?.busy !== 0) throw new Error('USAGE_LEDGER_BUSY')
      close(false)
      if ([`${path}-wal`, `${path}-shm`, `${replacementPath}-wal`, `${replacementPath}-shm`].some(existsSync)) throw new Error('USAGE_LEDGER_BUSY')
      renameSync(replacementPath, path)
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
    const start = getMeta('recording_started_at')
    const bytes = path === ':memory:' ? null : statSync(path, { throwIfNoEntry: false })?.size ?? null
    const walBytes = path === ':memory:' ? 0 : statSync(`${path}-wal`, { throwIfNoEntry: false })?.size ?? 0
    return {
      recording: recording === 'not_started' && start ? 'on' : recording,
      rebuilding: rebuilding ? { progress: rebuildTo ? Math.min(1, rebuildAt / rebuildTo) : 0 }
        : recoveryTask ? { progress: 1 } : null,
      recordingStartedAt: start === null ? null : Number(start), dbBytes: bytes === null ? null : bytes + walBytes,
    }
  }

  function exportPath() {
    open()
    if (!writable()) throw new Error('USAGE_LEDGER_NOT_WRITABLE')
    if (rebuilding || recoveryTask) throw new Error('USAGE_LEDGER_REBUILDING')
    return path
  }

  return { open, append, markDeleted, close, replaceWithEmpty, status, exportPath, getMeta, setMeta, get writable() { return writable() } }
}

export type UsageDatabase = ReturnType<typeof createUsageDatabase>