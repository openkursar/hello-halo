import type Database from 'better-sqlite3'
import type { UsageStatus } from '../../../shared/types/usage'
import { encodeUsageBatch, USAGE_BATCH_EVENTS, type AnalyticsEvent } from '../analytics/usage'
import type { UsageFact } from './facts'
import type { UsageDatabase } from './ledger/database'
import { decodeFact, type FactRow } from './ledger/record'
import type { UsageTelemetryAck, UsageTelemetryGrant, UsageTelemetryPage, UsageTelemetryStamp } from './telemetry-contract'
import { hasUsageEvent, usageFactEvent } from './telemetry-events'

const MAX_FACT_AGE_MS = 7 * 86_400_000
const SETTLEMENT_MS = 120_000

interface DeliveryRow extends FactRow {
  profile: number
  revision: number
  exposed: number
  ticket: number | null
  permitted: number
  counted: number | null
  sdk_payload: string | null
  sdk_context: string | null
  sdk_activity: string | null
  sdk_segment: string | null
  final_dispatch: number
}

export function telemetryStatus(db: Database.Database): UsageStatus['delivery'] {
  return db.prepare(`SELECT pending, produced, accepted, expired, restricted, invalid, capacity, late,
    expired + restricted + invalid + capacity + late AS skipped,
    (SELECT MIN(occurred_at) FROM usage_delivery WHERE pending=1) AS oldestAt
    FROM usage_delivery_state WHERE produced>0 OR capacity>0`).get() as UsageStatus['delivery']
}

/** Reading status must not issue tickets, alter an in-flight acknowledgement or authorize delivery. */
export function deliveryStatus(ledger: UsageDatabase, stamp: UsageTelemetryStamp | null, now = Date.now()): UsageStatus {
  const status = ledger.status()
  const delivery = status.delivery
  if (!delivery?.pending) return status
  const count = delivery.pending
  delivery.pending = 0
  delivery.oldestAt = null
  if (!stamp) {
    delivery.restricted += count
    delivery.skipped += count
    return status
  }
  const rows = ledger.open().prepare(`SELECT occurred_at, target, generation, policy FROM usage_delivery INDEXED BY delivery_age
    WHERE pending=1 ORDER BY occurred_at LIMIT ?`).all(USAGE_BATCH_EVENTS) as {
    occurred_at: number; target: string; generation: string; policy: string
  }[]
  for (const row of rows) {
    if (row.generation !== stamp.generation || row.target !== stamp.target || row.policy !== stamp.policy) delivery.restricted++
    else if (row.occurred_at < now - MAX_FACT_AGE_MS) delivery.expired++
    else {
      delivery.pending++
      delivery.oldestAt ??= row.occurred_at
    }
  }
  delivery.skipped += rows.length - delivery.pending
  if (count > rows.length) delivery.unverified = count - rows.length
  return status
}

/** Undefined means activation is unresolved. Null means no previous grant can be resumed. */
export function createDeliveryRetention(db: Database.Database) {
  const matches = 'generation IS ? AND target IS ? AND policy IS ?'
  const eligible = db.prepare(`SELECT 1 FROM usage_delivery WHERE fact_seq=? AND pending=1 AND ${matches} LIMIT 1`)
  const restrict = db.prepare(`UPDATE usage_delivery SET pending=0 WHERE fact_seq=? AND pending=1 AND NOT (${matches})`)
  const record = db.prepare('UPDATE usage_delivery_state SET restricted=restricted+?')
  return {
    protected(seq: number, stamp?: UsageTelemetryStamp | null) {
      return stamp === undefined || !!(stamp && eligible.get(seq, stamp.generation, stamp.target, stamp.policy))
    },
    restrict(seq: number, stamp?: UsageTelemetryStamp | null) {
      if (stamp === undefined) return 0
      // Clear pending before the fact cascades; the deletion trigger counts other pending rows as expired.
      return restrict.run(seq, stamp?.generation ?? null, stamp?.target ?? null, stamp?.policy ?? null).changes
    },
    recordRestricted(count: number) { record.run(count) },
  }
}

/** Called inside the fact transaction. The immutable observations remain the only payload store. */
export function createTelemetryRecorder(db: Database.Database) {
  const insert = db.prepare(`INSERT INTO usage_delivery
    (fact_seq, profile, target, generation, policy, occurred_at, ready_at, pending) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
  const group = db.prepare(`SELECT d.fact_seq, d.exposed, d.sdk_seq, d.final_dispatch, COALESCE(f.dispatch,0) AS dispatch
    FROM fact f JOIN usage_delivery d ON d.fact_seq=f.seq AND d.profile=0
    WHERE f.request_id=? AND f.attempt=? AND f.kind IN ('model_attempt','model_dispatch')
      AND d.target=? AND d.generation=? AND d.policy=? ORDER BY dispatch DESC LIMIT ?`)
  const settle = db.prepare(`UPDATE usage_delivery SET sdk_seq=?, final_dispatch=?, ready_at=?,
    revision=revision+exposed, pending=1, exposed=0, ticket=NULL WHERE fact_seq=? AND profile=0`)
  const suppress = db.prepare('UPDATE usage_delivery SET pending=0 WHERE fact_seq=? AND profile=0 AND pending=1')
  const gap = db.prepare('UPDATE usage_delivery_state SET late=late+?')
  const capacity = db.prepare('UPDATE usage_delivery_state SET capacity=capacity+1')

  return (fact: UsageFact, seq: number) => {
    const stamp = fact.telemetry
    if (!stamp || !hasUsageEvent(fact)) return
    const { target, generation, policy } = stamp
    const model = fact.kind === 'model_attempt' || fact.kind === 'model_dispatch'
    const waitForSdk = fact.kind === 'model_dispatch' && fact.payload.requestIdSource === 'sdk_header'
    const mirror = fact.kind === 'model_attempt' && fact.payload.route === 'routed'
    const readyAt = fact.observedAt + (waitForSdk ? SETTLEMENT_MS : 0)
    insert.run(seq, 0, target, generation, policy, fact.occurredAt, readyAt, Number(!mirror))
    if (!model) return
    if (stamp.profiles && fact.payload.inputProfile) insert.run(seq, 1, target, generation, policy, fact.occurredAt, fact.observedAt, 1)
    if (!waitForSdk && fact.kind !== 'model_attempt') return
    const rows = group.all(fact.requestId, fact.attempt, target, generation, policy, USAGE_BATCH_EVENTS + 1) as {
      fact_seq: number; exposed: number; sdk_seq: number | null; final_dispatch: number; dispatch: number
    }[]
    const sdk = rows.at(-1)
    if (rows.length > USAGE_BATCH_EVENTS && sdk?.dispatch !== 0 && fact.kind === 'model_attempt') capacity.run()
    if (!sdk || sdk.dispatch !== 0 || rows.length === 1) return
    suppress.run(sdk.fact_seq)
    let late = 0
    for (const row of rows) {
      if (!row.dispatch) continue
      const final = Number(row === rows[0])
      if (row.sdk_seq === sdk.fact_seq && row.final_dispatch === final) continue
      if (row.exposed && !stamp.revisions) { late++; continue }
      settle.run(sdk.fact_seq, final, fact.observedAt, row.fact_seq)
    }
    if (late) gap.run(late)
  }
}

function decodeEvent(row: DeliveryRow): AnalyticsEvent | null {
  const fact = decodeFact(row)
  if (row.profile) return usageFactEvent(fact, row.revision, true)
  if (fact.kind === 'model_dispatch' && row.sdk_payload) {
    const sdk: UsageFact<'model_attempt'>['payload'] = JSON.parse(row.sdk_payload)
    fact.activityId ??= row.sdk_activity ?? undefined
    fact.segmentId ??= row.sdk_segment ?? undefined
    if (!fact.context && row.sdk_context) fact.context = JSON.parse(row.sdk_context)
    const payload = fact.payload
    payload.engine ??= sdk.engine
    payload.purpose = sdk.purpose
    payload.retryReason = sdk.retryReason
    payload.retryLayer = sdk.retryLayer
    payload.rawRetryAttempt = sdk.rawRetryAttempt
    payload.reasoningEffort = sdk.reasoningEffort
    if (row.final_dispatch) {
      payload.responseModel ??= sdk.responseModel
      payload.stopReason ??= sdk.stopReason
      payload.retriesExhausted = sdk.retriesExhausted
      payload.firstTokenAt ??= sdk.firstTokenAt
    }
  }
  return usageFactEvent(fact, row.revision)
}

// Tickets are issued only for the encoded prefix. An unsettled attempt never holds another attempt's place.
const selectPage = `WITH page AS (
  SELECT * FROM (SELECT * FROM usage_delivery WHERE pending=1 AND ticket IS NOT NULL ORDER BY ticket LIMIT @limit)
  UNION ALL
  SELECT * FROM (SELECT * FROM usage_delivery WHERE pending=1 AND ticket IS NULL AND ready_at<=@now
    ORDER BY ready_at, fact_seq, profile LIMIT @limit)
)
SELECT f.*, d.profile, d.revision, d.ticket, d.exposed, m.counted, d.final_dispatch,
  d.target=@target AND d.generation=@generation AND d.policy=@policy AS permitted,
  sdk.payload AS sdk_payload, sdk.context AS sdk_context, sdk.activity_id AS sdk_activity, sdk.segment_id AS sdk_segment
FROM page d JOIN fact f ON f.seq=d.fact_seq LEFT JOIN p_model m ON m.seq=d.fact_seq
LEFT JOIN usage_delivery a ON a.fact_seq=d.sdk_seq AND a.profile=0 AND a.target=d.target
  AND a.generation=d.generation AND a.policy=d.policy AND a.occurred_at>=@earliest
LEFT JOIN fact sdk ON sdk.seq=a.fact_seq
ORDER BY d.ticket IS NULL, d.ticket, d.ready_at, d.fact_seq, d.profile LIMIT @limit`

function preparePage(db: Database.Database, ledgerId: string, grant: UsageTelemetryGrant, now: number): UsageTelemetryPage {
  const { generation, target, policy } = grant.stamp
  const { cursor, issued } = db.prepare('SELECT cursor, issued FROM usage_delivery_state').get() as { cursor: number; issued: number }
  const rows = db.prepare(selectPage).all({ generation, target, policy, now, earliest: now - MAX_FACT_AGE_MS, limit: USAGE_BATCH_EVENTS }) as DeliveryRow[]
  const skip = db.prepare('UPDATE usage_delivery SET pending=0 WHERE fact_seq=? AND profile=?')
  const gaps = { expired: 0, restricted: 0, invalid: 0, capacity: 0 }
  const candidates: DeliveryRow[] = []
  const events: AnalyticsEvent[] = []
  for (const row of rows) {
    if (!row.permitted) gaps.restricted++
    else if (row.occurred_at < now - MAX_FACT_AGE_MS) gaps.expired++
    else if (row.exposed && grant.ack === 'legacy') gaps.invalid++
    else if (row.profile || row.counted !== 0) {
      let event: AnalyticsEvent | null
      try { event = decodeEvent(row) } catch { event = null }
      if (event) {
        candidates.push(row)
        events.push(event)
        continue
      }
      gaps.invalid++
    }
    skip.run(row.seq, row.profile)
  }
  const { body, consumed, indices, keys, batchId } = encodeUsageBatch(events, grant.context, new Set(grant.fields), now, grant.ack !== 'legacy')
  const issue = db.prepare('UPDATE usage_delivery SET ticket=?, exposed=1 WHERE fact_seq=? AND profile=?')
  let next = issued
  const tickets: number[] = []
  for (let i = 0; i < consumed; i++) {
    const row = candidates[i]
    if (indices[tickets.length] !== i) {
      skip.run(row.seq, row.profile)
      gaps.invalid++
      continue
    }
    const ticket = row.ticket ?? ++next
    tickets.push(ticket)
    if (row.ticket === null) issue.run(ticket, row.seq, row.profile)
  }
  const withheld = Object.values(gaps).some(Boolean)
  if (withheld) console.warn('[UsageTelemetry] Withheld ledger references', gaps)
  if (next !== issued || withheld) {
    db.prepare(`UPDATE usage_delivery_state SET issued=?, expired=expired+?, restricted=restricted+?,
      invalid=invalid+?, capacity=capacity+?`).run(next, gaps.expired, gaps.restricted, gaps.invalid, gaps.capacity)
  }
  const { oldestAt = null, pending = 0, produced = 0 } = telemetryStatus(db) ?? {}
  return { batch: body ? { body, keys, batchId } : null, tickets, receipt: { generation, ledgerId, cursor },
    oldestAt, pending, produced, withheld, more: pending > tickets.length && (rows.length === USAGE_BATCH_EVENTS || consumed < events.length) }
}

export function usageTelemetryLedger(ledger: UsageDatabase, clock: () => number = Date.now) {
  return {
    read(grant: UsageTelemetryGrant): UsageTelemetryPage | null {
      const status = ledger.status()
      if (status.recording !== 'on' || status.rebuilding || status.storage?.paused || !ledger.writable || !ledger.ready) return null
      const db = ledger.open()
      const ledgerId = ledger.getMeta('ledger_id')
      if (!ledgerId) throw new Error('USAGE_LEDGER_UNIDENTIFIED')
      return db.transaction(() => preparePage(db, ledgerId, grant, clock()))()
    },
    checkpoint(ack: UsageTelemetryAck) {
      if (!ledger.writable || ledger.getMeta('ledger_id') !== ack.ledgerId) {
        console.warn('[UsageTelemetry] Ignored acknowledgement for an obsolete ledger')
        return
      }
      const db = ledger.open()
      db.transaction(() => {
        const { cursor, issued } = db.prepare('SELECT cursor, issued FROM usage_delivery_state').get() as { cursor: number; issued: number }
        if (cursor !== ack.cursor || ack.through > issued || ack.through <= cursor) {
          console.warn('[UsageTelemetry] Ignored stale delivery acknowledgement', { cursor, through: ack.through })
          return
        }
        const rows = db.prepare(`SELECT ticket, generation FROM usage_delivery WHERE pending=1 AND ticket IS NOT NULL
          AND ticket<=? ORDER BY ticket LIMIT ?`).all(ack.through, USAGE_BATCH_EVENTS + 1) as { ticket: number; generation: string }[]
        if (rows.length > USAGE_BATCH_EVENTS || rows.some(row => row.generation !== ack.generation) ||
            (!ack.uncertain && rows.length > ack.accepted)) throw new Error('USAGE_ACK_INVALID')
        db.prepare('UPDATE usage_delivery SET pending=0 WHERE pending=1 AND ticket IS NOT NULL AND ticket<=?').run(ack.through)
        db.prepare('UPDATE usage_delivery_state SET cursor=?, accepted=accepted+?, invalid=invalid+?')
          .run(ack.through, ack.accepted, ack.uncertain ? rows.length : 0)
      })()
    },
  }
}
