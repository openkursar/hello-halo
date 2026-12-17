/**
 * Restrict private telemetry dimensions on shared product events.
 * Per-message communication is withheld: these channels already receive
 * `message.sent` / `message.received` for the same chats, and forwarding every
 * event would add one request/IPC hop per message.
 */

import type { AnalyticsEvent } from './types'

const PRODUCT_FIELDS: Record<string, readonly string[]> = {
  'app.run.started': ['appId', 'runId', 'trigger'],
  'app.run.completed': ['appId', 'runId', 'trigger', 'status', 'durationMs'],
  'app.run.failed': ['appId', 'runId', 'trigger', 'status', 'durationMs'],
  'app.run.cancelled': ['appId', 'runId', 'trigger', 'status', 'durationMs'],
  'app.run.replay': ['appId', 'runId', 'trigger', 'status', 'durationMs', 'startedAt', 'finishedAt'],
  'mcp.connect': ['status', 'toolCount'],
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
  if (event.name === 'mcp.connect' && event.properties?.scene && event.properties.scene !== 'test') return null
  const allowed = PRODUCT_FIELDS[event.name]
  if (!allowed) return event
  // Later pages repeat the same roster; only the first contributes a summary.
  if (event.name === 'team.roster.snapshot' && event.properties?.pageIndex !== undefined
    && event.properties.pageIndex !== 0) return null

  const source = event.properties ?? {}
  const keys = Object.keys(source)
  if (keys.every(key => allowed.includes(key))) return event
  const properties = Object.fromEntries(keys.filter(key => allowed.includes(key)).map(key => [key, source[key]]))
  return { ...event, properties }
}
