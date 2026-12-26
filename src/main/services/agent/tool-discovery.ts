import type { ToolDiscoveryOptions } from '@hello-halo/agent-sdk'
import type { InstalledApp } from '../../../shared/apps/app-types'
import { DEFAULT_MCP_CONTEXT_LOADING } from '../../../shared/apps/mcp-context'
import { IMAGE_SERVER_ID, MEDIA_SERVER_ID } from '../../../shared/apps/builtin-mcp'
import { supportsOnDemandToolLoading } from '../../../shared/constants/model-tool-loading'
import type { ApiCredentials } from './types'

type ServiceContext = ToolDiscoveryOptions['services'][string]

// Transport records are also consumed by external engines; host policy stays out of them.
const installedContexts = new WeakMap<object, { appId: string; policy: ServiceContext }>()

const deferredCapabilities = new Set(['ai-terminal', IMAGE_SERVER_ID, MEDIA_SERVER_ID])
const deferredBuiltins = new Map([
  // Called rarely by design; only this line stays in every request.
  ['canvas', 'Bring a page, terminal or file in front of the user in Halo\'s canvas.'],
  ['halo-apps', 'Create and manage digital humans, their settings and installed capabilities.'],
  ['halo-email', 'Read, search and send email through the configured email account.'],
])
// `halo-notify` stays eager: a digital human's notify_bot carries in its definition the contacts it can reach.

// The SDK bounds the summary line and marks a cut; cutting here as well would hide that it is partial.
function summaryText(value: string | undefined): string | undefined {
  return value?.trim() || undefined
}

/** Preserve an installed service's identity and preferences without changing its transport. */
export function markInstalledMcpContext<T extends object>(server: T, app: InstalledApp): T {
  const preferences = app.userOverrides?.mcpContext
  const summary = summaryText(preferences?.summary) ?? summaryText(app.spec.description)
  installedContexts.set(server, Object.freeze({
    appId: app.id,
    policy: Object.freeze({
      identity: `app:${app.id}`,
      loading: preferences?.loading ?? DEFAULT_MCP_CONTEXT_LOADING,
      ...(summary ? { summary } : {}),
    }),
  }))
  return server
}

export function mountedMcpAppId(server: unknown): string | undefined {
  return server && typeof server === 'object' ? installedContexts.get(server)?.appId : undefined
}

const sessionMcpApps = new WeakMap<object, ReadonlyMap<string, string>>()

export function recordSessionMcpApps(session: object, servers: Record<string, unknown> | undefined): void {
  const apps = new Map<string, string>()
  for (const [name, server] of Object.entries(servers ?? {})) {
    const appId = mountedMcpAppId(server)
    if (appId) apps.set(name, appId)
  }
  if (apps.size) sessionMcpApps.set(session, apps)
}

export function getSessionMcpApps(session: object): ReadonlyMap<string, string> | undefined {
  return sessionMcpApps.get(session)
}

/** The final mounted server set is the boundary; a stored preference never adds a server. */
export function buildToolDiscoveryOptions(
  servers: Record<string, unknown> | null | undefined,
): ToolDiscoveryOptions | undefined {
  const services: ToolDiscoveryOptions['services'] = Object.create(null)
  for (const name of Object.keys(servers ?? {}).sort()) {
    const server = servers![name]
    if (!server || typeof server !== 'object') continue
    const installed = installedContexts.get(server)
    if (installed) {
      services[name] = { ...installed.policy }
      continue
    }
    if ((server as { type?: unknown }).type !== 'sdk') continue
    const summary = deferredBuiltins.get(name)
    if (summary || deferredCapabilities.has(name)) {
      services[name] = { identity: `builtin:${name}`, loading: 'deferred', ...(summary ? { summary } : {}) }
    }
  }
  // Unclassified servers retain the SDK's eager default.
  return Object.keys(servers ?? {}).length > 0 ? { services } : undefined
}

/** Installed dependencies of this prepared pool; server names are not installation identities. */
export function getMcpContextAppIds(servers: Record<string, unknown> | null | undefined): ReadonlySet<string> {
  const ids = new Set<string>()
  for (const server of Object.values(servers ?? {})) {
    if (server && typeof server === 'object') {
      const context = installedContexts.get(server)
      if (context) ids.add(context.appId)
    }
  }
  return ids
}

/** What the tool-loading decision reads from session options. */
export interface ToolLoadingOptions {
  toolCallingMode?: string
  /** The captured credential holds the plain selected wire id; `model` may carry `[1m]`. */
  apiCredentials?: Pick<ApiCredentials, 'model'>
}

/**
 * The one answer to whether a session requests on-demand tool loading; any
 * other session has every tool declared and installed preferences do not
 * apply. `engineId` is passed because the engine router removes it from the
 * options.
 */
export function usesOnDemandToolLoading(engineId: string | undefined, options: ToolLoadingOptions): boolean {
  return engineId === 'halo'
    && (!options.toolCallingMode || options.toolCallingMode === 'native')
    && supportsOnDemandToolLoading(options.apiCredentials?.model)
}

export function toolDiscoveryFingerprint(options: Record<string, any>): string {
  if (!usesOnDemandToolLoading(options.engineId, options)) return ''
  return JSON.stringify(buildToolDiscoveryOptions(options.mcpServers) ?? null)
}
