import { realpathSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import type Database from 'better-sqlite3'
import { PROJECTION_VERSION } from './schema'
import { createStorageMonitor, storageBudget } from './storage-budget'
import { producingModelCondition, usageCallBucket } from './call-bucket'
import { decodeFact, type FactRow } from './record'
import { callTotals, createSealer, issuedAt } from './retention'
import { compositionParameters, compositionValues, tokenTotals } from './token-totals'

type ReceiptRow = FactRow & { day: string; work_kind: string; counted: number | null; model_seq: number | null }

function createArchiveAggregate(db: Database.Database) {
  const tokens = db.prepare(`INSERT INTO archive_tokens
    SELECT COALESCE(activity_id, ''), day, work_kind, app_dim, team_dim, workspace_dim, model_dim, ended_at,
      tokens, estimated, coverage = 'complete', coverage = 'partial', coverage = 'none' AND outcome = 'succeeded',
      attempt_tokens IS NOT NULL, attempt_tokens IS NOT NULL AND attempt > 1, attempt_tokens IS NOT NULL AND outcome = 'failed',
      ${compositionParameters}
    FROM p_model WHERE seq = ? AND counted = 1 ON CONFLICT DO UPDATE SET
      occurred_at = MAX(occurred_at, excluded.occurred_at), ${tokenTotals}`)
  const producer = db.prepare(`SELECT producer.model_dim FROM fact f JOIN p_model producer ON ${producingModelCondition('f')}
    WHERE f.seq = ? LIMIT 1`).pluck()
  const call = db.prepare(`INSERT INTO archive_call VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT DO UPDATE SET occurred_at = MAX(occurred_at, excluded.occurred_at), ${callTotals}`)
  const dimensions = 'm.day, m.work_kind, m.app_dim, m.team_dim, m.workspace_dim, m.model_dim, p.basis, p.estimator'
  const profiles = 'FROM p_model m JOIN p_input_profile p USING(seq)'
  const missing = db.prepare(`INSERT INTO archive_input_profile SELECT m.day, m.work_kind, m.app_dim, m.team_dim, m.workspace_dim,
    m.model_dim, '', 0, 0, 1, 0 FROM p_model m LEFT JOIN p_input_profile p USING(seq)
    WHERE m.request_id = ? AND p.seq IS NULL AND m.dispatch = COALESCE(
      (SELECT dispatch FROM p_model s WHERE s.request_id = m.request_id AND s.attempt = m.attempt AND s.dispatch = 0),
      (SELECT MAX(dispatch) FROM p_model d WHERE d.request_id = m.request_id AND d.attempt = m.attempt))
    ON CONFLICT DO UPDATE SET missing = missing + 1`)
  const profile = db.prepare(`INSERT INTO archive_input_profile SELECT ${dimensions}, 1, 0, p.unclassified
    ${profiles} WHERE m.request_id = ? ON CONFLICT DO UPDATE SET profiles = profiles + 1, unclassified = unclassified + excluded.unclassified`)
  const category = db.prepare(`INSERT INTO archive_input_category SELECT ${dimensions}, c.value ->> 0, c.value ->> 1
    ${profiles} JOIN fact f USING(seq), json_each(f.payload, '$.inputProfile.categories') c WHERE m.request_id = ?
    ON CONFLICT DO UPDATE SET tokens = tokens + excluded.tokens`)
  const source = db.prepare(`INSERT INTO archive_input_source SELECT ${dimensions}, s.category, s.ref, s.carried, s.repeated, s.first, s.unknown
    ${profiles} JOIN p_input_source s USING(seq) WHERE m.request_id = ? ON CONFLICT DO UPDATE SET carried = carried + excluded.carried,
    repeated = repeated + excluded.repeated, first = first + excluded.first, unknown = unknown + excluded.unknown`)
  const sourceNames = db.prepare(`INSERT OR IGNORE INTO archive_input_name SELECT n.ref, n.name
    FROM p_model m JOIN p_input_source s USING(seq) JOIN p_input_name n USING(ref) WHERE m.request_id = ?`)
  const callName = db.prepare('INSERT OR IGNORE INTO archive_input_name SELECT ref, name FROM p_input_name WHERE ref = ?')
  const produced = db.prepare(`INSERT INTO archive_input_produced VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT DO UPDATE SET produced = produced + excluded.produced`)
  const segments = db.prepare(`INSERT OR IGNORE INTO archive_segment SELECT segment_id FROM p_model
    WHERE request_id = ? AND counted = 1 AND segment_id IS NOT NULL`)
  const removeSources = db.prepare('DELETE FROM p_input_source WHERE seq IN (SELECT seq FROM p_model WHERE request_id = ?)')
  const removeProfiles = db.prepare('DELETE FROM p_input_profile WHERE seq IN (SELECT seq FROM p_model WHERE request_id = ?)')
  const removeModels = db.prepare('DELETE FROM p_model WHERE request_id = ?')
  const removeFacts = db.prepare('DELETE FROM fact WHERE request_id = ?')

  return (requestId: string, rows: ReceiptRow[]) => {
    // The live daily and activity totals already include these contributions. Rebuild adds them back only after replaying hot facts.
    segments.run(requestId)
    missing.run(requestId)
    if (profile.run(requestId).changes) {
      category.run(requestId)
      source.run(requestId)
      sourceNames.run(requestId)
    }
    for (const row of rows) {
      if (row.kind === 'model_attempt' || row.kind === 'model_dispatch') {
        if (row.counted) tokens.run(...compositionValues(JSON.parse(row.payload).usage, 1), row.seq)
        continue
      }
      if (row.kind !== 'tool_call' && row.kind !== 'skill_load') continue
      const fact = decodeFact(row)
      if (fact.kind !== 'tool_call' && fact.kind !== 'skill_load') throw new Error('USAGE_ARCHIVE_INVALID_CALL')
      if (fact.kind === 'tool_call' && fact.payload.excludedFromTotal) continue
      const value = usageCallBucket(fact)
      const scope = [row.day, row.work_kind, row.app_dim, row.team_dim, row.workspace_dim, producer.get(row.seq) ?? 0]
      call.run(row.activity_id ?? '', ...scope, row.occurred_at, value.category, value.key, value.name, value.server, value.scope,
        value.bucket, value.succeeded, value.failed, value.rejected, value.cancelled, value.unfinished, value.commands, value.agentTools)
      if (fact.payload.sourceRef) {
        callName.run(fact.payload.sourceRef)
        if (fact.payload.resultTokens != null) {
          const category = fact.kind === 'skill_load' ? 'skill_body' : fact.payload.toolKind === 'mcp' ? 'mcp_result' : 'tool_result'
          produced.run(...scope, fact.payload.sourceRef, category, fact.payload.resultTokens)
        }
      }
    }
    removeSources.run(requestId)
    removeProfiles.run(requestId)
    removeModels.run(requestId)
    if (removeFacts.run(requestId).changes !== rows.length) throw new Error('USAGE_ARCHIVE_GROUP_CHANGED')
  }
}

const dayMs = 86_400_000
const lateWindow = 7 * dayMs
const detailWindow = 30 * dayMs
const factLimit = 200

function temporaryLedger(db: Database.Database) {
  if (db.memory) return true
  const path = realpathSync(db.name)
  const folder = dirname(path)
  return dirname(folder) === realpathSync(tmpdir()) && /^halo-usage-archive-[a-z0-9]{6}$/i.test(basename(folder)) &&
    path === join(folder, 'usage.db') && statSync(path).nlink === 1
}

// This roll-up experiment retains totals. Production capacity eviction removes entire historical records instead.
export function createArchiveSimulation(db: Database.Database, options: { allowTemporaryCleanup: true }) {
  if (process.env.NODE_ENV !== 'test' || options.allowTemporaryCleanup !== true || !temporaryLedger(db)) {
    throw new Error('USAGE_TEMPORARY_LEDGER_REQUIRED')
  }
  const storage = createStorageMonitor(db)
  const transfer = createArchiveAggregate(db)
  const seal = createSealer(db)
  const meta = db.prepare('SELECT value FROM meta WHERE key = ?').pluck()
  const set = db.prepare('INSERT INTO meta VALUES (?, ?) ON CONFLICT DO UPDATE SET value = excluded.value')
  const candidates = db.prepare('SELECT seq, request_id, source_run, source_seq FROM fact WHERE seq > ? ORDER BY seq LIMIT ?')
  const group = db.prepare(`SELECT f.*, m.seq AS model_seq, m.counted FROM fact f LEFT JOIN p_model m USING(seq)
    WHERE f.request_id = ? ORDER BY f.seq LIMIT ?`)
  const collision = db.prepare('SELECT 1 FROM fact WHERE source_run = ? AND source_seq = ? AND request_id <> ? LIMIT 1')
  const tombstone = db.prepare('INSERT INTO archive_request VALUES (?, ?)')
  const expireGroups = db.prepare(`DELETE FROM archive_request WHERE request_id IN
    (SELECT request_id FROM archive_request WHERE sealed_at < ? ORDER BY sealed_at LIMIT ?)`)
  const expireRuns = db.prepare(`DELETE FROM archive_seal WHERE (source_run, first_seq) IN
    (SELECT source_run, first_seq FROM archive_seal WHERE sealed_at < ? ORDER BY sealed_at LIMIT ?)`)

  const archive = db.transaction((now: number, underPressure: boolean) => {
    if (!Number.isSafeInteger(now) || now <= detailWindow) throw new Error('USAGE_ARCHIVE_INVALID_TIME')
    if (Number(meta.get('projection_version')) !== PROJECTION_VERSION || Number(meta.get('rebuild_version')) ||
        Number(meta.get('recovery_cutoff'))) throw new Error('USAGE_LEDGER_REBUILDING')
    const through = now - (underPressure ? lateWindow : detailWindow)
    const page = candidates.all(Number(meta.get('archive_cursor')) || 0, factLimit) as Pick<ReceiptRow, 'seq' | 'request_id' | 'source_run' | 'source_seq'>[]
    const visited = new Set<string>()
    let after = 0, archived = 0, inspected = 0, retained = 0
    let since = Number(meta.get('detail_since')) || 0
    for (const { request_id: id, source_run: run, source_seq: seq, seq: cursor } of page) {
      if (inspected >= factLimit) break
      after = cursor
      if (!id || !run || !seq || !Number.isSafeInteger(seq) || seq < 1 || visited.has(id)) continue
      visited.add(id)
      const rows = group.all(id, factLimit + 1) as ReceiptRow[]
      inspected += rows.length
      if (rows.length + archived > factLimit && archived > 0) { after = cursor - 1; break }
      // The seven-day guard covers both pending delivery and late attribution, even with skewed observation clocks.
      const settled = new Set(rows.filter(row => row.counted).map(row => row.attempt))
      if (rows.length > factLimit || (issuedAt(id) ?? Infinity) >= through || !settled.size ||
          rows.some(row => row.v !== 1 || row.observed_at >= through || row.occurred_at >= through ||
            !['model_dispatch', 'model_attempt', 'tool_call', 'skill_load'].includes(row.kind) ||
            (row.kind.startsWith('model_') && (row.model_seq === null || !settled.has(row.attempt))) ||
            (row.source_run != null && (row.source_run !== run || row.source_seq !== seq))) ||
          collision.get(run, seq, id) || !seal(run, seq, now)) {
        retained++
        continue
      }
      tombstone.run(id, now)
      transfer(id, rows)
      archived += rows.length
      for (const row of rows) since = Math.max(since, Date.parse(row.day) + dayMs)
    }
    if (archived) {
      set.run('detail_since', String(since))
      set.run('archive_revision', String(Number(meta.get('archive_revision') ?? 0) + 1))
      set.run('archive_cutoff', String(Math.max(Number(meta.get('archive_cutoff')) || 0, through)))
      set.run('commit_seq', String(Number(meta.get('commit_seq')) + 1))
    }
    const more = page.length === factLimit || after < (page.at(-1)?.seq ?? 0)
    set.run('archive_cursor', String(more ? after : 0))
    expireGroups.run(now - lateWindow, factLimit)
    expireRuns.run(now - lateWindow, factLimit)
    return { archived, retained, more }
  })

  let reclaiming = false
  return (now: number, pressure?: { usedBytes: number; reusableBytes: number; availableBytes: number }) => {
    const footprint = storage()
    if (!footprint.canRebuild || db.inTransaction) throw new Error('USAGE_ARCHIVE_UNSAFE')
    const budget = storageBudget(pressure ?? footprint, reclaiming)
    reclaiming = budget.reclaim
    if (budget.paused && !reclaiming) throw new Error('USAGE_STORAGE_PAUSED')
    const result = archive(now, reclaiming)
    if (result.archived && !db.memory && db.pragma('auto_vacuum', { simple: true }) === 2) {
      const [wal] = db.pragma('wal_checkpoint(PASSIVE)') as { busy: number; log: number; checkpointed: number }[]
      if (!wal.busy && wal.log === wal.checkpointed) db.pragma('incremental_vacuum(64)')
    }
    if (result.retained) console.warn('[Usage] Retained unresolved or protected request groups', result)
    return { ...result, reclaiming }
  }
}
