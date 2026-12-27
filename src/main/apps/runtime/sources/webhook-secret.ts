import type { AppManagerService } from '../../manager'
import type { EventFilter } from '../event-types'
import type { WebhookSecretResolver } from './webhook.source'

// Keep credentials out of serializable filter rules and emitted events.
const secrets = new WeakMap<EventFilter, string>()

export function protectWebhook(filter: EventFilter, secret: string): void {
  secrets.set(filter, secret)
}

export function webhookSecret(filter: EventFilter): string | undefined {
  return secrets.get(filter)
}

function normalizeWebhookPath(path: string): string {
  return path.replace(/^\/+|\/+$/g, '').toLowerCase()
}

// Public listeners historically inherited the first active explicit path's key.
// Neither a legacy waiting row nor a catch-all may lock a public endpoint.
export function createWebhookSecretResolver(manager: Pick<AppManagerService, 'listApps'>): WebhookSecretResolver {
  return hookPath => {
    const path = normalizeWebhookPath(hookPath)
    for (const app of manager.listApps({ type: 'automation', status: 'active' })) {
      if (app.spec.type !== 'automation') continue
      for (const { source } of app.spec.subscriptions ?? []) {
        if (source.type !== 'webhook') continue
        const { path: configuredPath, secret } = source.config
        if (secret && configuredPath && normalizeWebhookPath(configuredPath) === path) return secret
      }
    }
    return null
  }
}
