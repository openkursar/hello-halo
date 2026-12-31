/** Node-only writer surface. Never import providers with credentials or desktop dependencies here. */
export { AnalyticsEvents, type AnalyticsEvent, type AnalyticsEventName } from './types'
export { encodeUsageBatch, USAGE_BATCH_EVENTS, USAGE_BATCH_BYTES } from './providers/usage-batch'
export type { UsageBatch, UsageGrant, UsageStamp, UsageChannel, UsageTelemetrySendResult } from './providers/usage-batch'
