import type { UsageBatch, UsageGrant, UsageStamp } from '../analytics/usage'

export type UsageTelemetryGrant = UsageGrant
export type UsageTelemetryStamp = UsageStamp
export type DeliveryRetentionStamp = () => UsageTelemetryStamp | null | undefined
export type DeliveryRead = UsageTelemetryPage | 'empty' | 'rebuilding' | null

export interface UsageTelemetryAck {
  ledgerId: string
  generation: string
  cursor: number
  through: number
  accepted: number
  uncertain?: boolean
}

export interface UsageTelemetryPage {
  batch: UsageBatch | null
  receipt: Omit<UsageTelemetryAck, 'through' | 'accepted'>
  tickets: number[]
  oldestAt: number | null
  pending: number
  produced: number
  more: boolean
  withheld?: boolean
}
