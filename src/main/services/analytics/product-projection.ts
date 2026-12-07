/**
 * Project team usage events for product analytics channels: existing events pass
 * through unchanged and team events keep only their counting/state fields.
 * Per-message communication is withheld: these channels already receive
 * `message.sent` / `message.received` for the same chats, and forwarding every
 * event would add one request/IPC hop per message.
 */

import type { AnalyticsEvent } from './types'

const PRODUCT_TEAM_FIELDS: Record<string, readonly string[]> = {
  'team.roster.snapshot': [
    'schemaVersion', 'teamStatus', 'changeReason', 'teamCreatedAt',
    'memberCount', 'leadCount', 'systemCoordinatorCount',
  ],
  'team.member.run.started': ['schemaVersion', 'triggerType'],
  'team.member.run.finished': ['schemaVersion', 'status', 'durationMs'],
}

const PRODUCT_EXCLUDED_TEAM_EVENTS = new Set(['digital_human.communication.message'])

export function projectProductEvent(event: AnalyticsEvent): AnalyticsEvent | null {
  if (PRODUCT_EXCLUDED_TEAM_EVENTS.has(event.name)) return null
  const allowed = PRODUCT_TEAM_FIELDS[event.name]
  if (!allowed) return event
  // Later pages repeat the same roster; only the first contributes a summary.
  if (event.name === 'team.roster.snapshot' && event.properties?.pageIndex !== undefined
    && event.properties.pageIndex !== 0) return null

  const source = event.properties ?? {}
  const properties = Object.fromEntries(allowed.filter(key => key in source).map(key => [key, source[key]]))
  return { ...event, properties }
}
