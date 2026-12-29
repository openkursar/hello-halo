import { createHash } from 'crypto'
import type { InstalledApp } from '../manager'
import type { SubscriptionDef } from '../spec'
import type { AutomationEvent } from './event-types'
import { getConfig } from '../../foundation/config.service'

export interface WebhookRoute {
  objectId: string
  deliveryId: string
  current: (app: InstalledApp) => boolean
}

function digest(parts: unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

function identifier(value: unknown): string | number | undefined {
  if (typeof value === 'string' && value.trim()) return value
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value
}

function field(value: unknown, path: string): unknown {
  for (const key of path.split('.')) {
    if (!value || typeof value !== 'object' || !Object.prototype.hasOwnProperty.call(value, key)) return
    value = (value as Record<string, unknown>)[key]
  }
  return value
}

export function webhookRoute(app: InstalledApp, sub: SubscriptionDef, index: number, event: AutomationEvent): WebhookRoute | undefined {
  if (sub.source.type !== 'webhook') return
  const { path, secret, correlation_key: key } = sub.source.config
  if (!key?.startsWith('body.') || !path || !secret?.trim() || !event.webhook?.verifiedFor(secret)) return
  const body = event.payload.body as Record<string, unknown> | undefined
  const value = identifier(field(event.payload, key))
  if (!body || value === undefined) return

  const repo = body.repository
  const repository = identifier(field(repo, 'id')) ?? identifier(field(repo, 'full_name')) ?? identifier(repo)
  if (repository === undefined && ('repository' in body || key === 'body.number' || key === 'body.pull_request.number' || key === 'body.issue.number')) return

  const matches = (entry: SubscriptionDef) => entry.source.type === 'webhook' && entry.id === sub.id &&
    entry.source.config.path === path && entry.source.config.secret === secret && entry.source.config.correlation_key === key
  const subscriptions = app.spec.type === 'automation' ? app.spec.subscriptions : undefined
  if (!subscriptions?.[index] || !matches(subscriptions[index])) return
  // An array position alone can change owners when an author reorders anonymous subscriptions.
  const ordinal = sub.id ? 0 : subscriptions.slice(0, index).filter(matches).length
  const objectId = digest([app.id, sub.id || [secret, ordinal], path, key, repository, value])
  const retryKey = typeof body.dedupKey === 'string' && body.dedupKey.trim()
  return {
    objectId, deliveryId: digest([objectId, retryKey || body]),
    current: person => person.status === 'active' && person.spec.type === 'automation' &&
      !!person.spec.subscriptions?.filter(matches)[ordinal],
  }
}

/** A running turn cannot shed its tools. Changed grants require fresh session assembly. */
export function webhookAuthority(app: InstalledApp): string {
  const overrides = app.userOverrides
  const { agent, permissions } = getConfig()
  return digest([app.spaceId, app.permissions, app.spec.permissions, app.spec.requires, overrides?.disabledTools,
    overrides?.disabledToolNames, overrides?.spaceMemoryAccess, overrides?.memory, permissions,
    agent?.enableConversationInterop, agent?.enableConversationSend])
}
