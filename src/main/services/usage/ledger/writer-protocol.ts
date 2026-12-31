import type { UsageStatus } from '../../../../shared/types/usage'
import type { UsageFact } from '../facts'
import type { DeliveryRead, UsageTelemetryAck, UsageTelemetryGrant, UsageTelemetryStamp } from '../telemetry-contract'
import type { UsageHost } from './database'

export interface LedgerVersion { ledgerId: string; commit: number }
export interface LedgerSnapshot extends LedgerVersion { database: string; status: UsageStatus }
export interface LedgerCommit extends LedgerVersion { inserted: number; conflicts: number; days: string[] | null; workDays?: string[] | null }
export type DeletedKind = 'app' | 'workspace' | 'team'

interface WriterMethods {
  open: [undefined, LedgerVersion]
  snapshot: [{ exporting: boolean }, LedgerSnapshot]
  status: [UsageTelemetryStamp | null, UsageStatus]
  append: [{ facts: readonly UsageFact[]; liveDispatches?: readonly (string | undefined)[] }, LedgerCommit]
  clear: [{ nextId: string }, void]
  verify: [{ nextId: string }, boolean]
  deleted: [{ kind: DeletedKind | 'chat'; keys: readonly string[] }, boolean]
  read: [UsageTelemetryGrant, DeliveryRead]
  checkpoint: [UsageTelemetryAck, void]
  close: [{ clean: boolean; idle: boolean }, boolean]
}
export type WriterMethod = keyof WriterMethods
export type WriterInput<K extends WriterMethod> = WriterMethods[K][0]
export type WriterOutput<K extends WriterMethod> = WriterMethods[K][1]
export type WriterJob = {
  [K in WriterMethod]: {
    id: number; database: string; host: UsageHost; ledgerId?: string; retentionStamp?: UsageTelemetryStamp | null
    method: K; input: WriterInput<K>
  }
}[WriterMethod]
export type WriterReply = { maintenance: boolean } | { id: number; result?: WriterOutput<WriterMethod>; error?: string }
