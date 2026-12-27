/**
 * Apps bridge — dependency-inversion seam for the services tier.
 *
 * The Apps layer sits ABOVE services in the dependency DAG
 * (`apps -> services -> platform -> foundation`). A handful of services
 * (the agent engine, space service) legitimately need app data at runtime
 * — the installed MCP apps for a space, the in-process "Halo Apps" MCP
 * server, and notification when MCP apps change. Importing `apps/*` from
 * `services/*` would invert the layer direction.
 *
 * The diagnostic report likewise needs the IM channels' link state, and an
 * agent execution needs the application layer to run the work it delegates
 * (`executionWork`, contract in `agent/execution/types.ts`).
 *
 * Instead, services depend on this bridge (same tier), and the Apps layer
 * registers its concrete implementations at startup via `registerAppBridge`
 * (a downward call). This mirrors the IM-channel manager accessor pattern
 * in `apps/runtime/im-channels/index.ts`.
 *
 * Type-only imports from `apps/*` are erased at compile time and create no
 * runtime edge, so they are used freely here to keep the surface typed.
 */

import type { AppManagerService } from '../apps/manager'
import type { SkillCatalogEntry } from '../../shared/types/skills'
import type { ImChannelInstanceStatus } from '../../shared/types/im-channel'
import type { ExecutionWorkHost } from './agent/execution'
import { Emitter } from '../platform/event'

/**
 * Details of a single MCP app lifecycle change. Lets subscribers react
 * per-server (e.g. connection probe, status-cache cleanup) instead of
 * only per-space.
 */
export interface McpAppChange {
  appId: string
  specId: string
  /** `tools` changes permissions; `context` changes Halo-only loading. Neither changes the connection. */
  action: 'installed' | 'uninstalled' | 'reinstalled' | 'paused' | 'resumed' | 'updated' | 'moved' | 'status' | 'tools' | 'context'
}

/**
 * Handler invoked when MCP apps change. `spaceId === null` = global change.
 * `change` is present for single-app lifecycle events; handlers that only
 * care about space-level invalidation may ignore it.
 */
export type McpAppsChangeHandler = (spaceId: string | null, change?: McpAppChange) => void

/** How a session wants the halo-apps server shaped. */
export interface HaloAppsServerOptions {
  omitSkillManagement?: boolean
}

interface AppBridgeImpl {
  getAppManager: () => AppManagerService | null
  createHaloAppsMcpServer: (spaceId: string, guideConsulted: () => boolean, options?: HaloAppsServerOptions) => unknown
  onMcpAppsChange: (handler: McpAppsChangeHandler) => () => void
  /** Status of every configured IM channel instance; absent where no channels run. */
  getImChannelStatuses?: () => ImChannelInstanceStatus[]
  getConversationSkillCatalog?: (spaceId: string, workDir: string | undefined, conversationId: string) => Promise<SkillCatalogEntry[]>
  getEffectiveSkillCatalog?: (spaceId: string, workDir?: string) => SkillCatalogEntry[]
  /** Runs the work an agent execution delegates; absent where collaboration does not run. */
  executionWork?: ExecutionWorkHost
}

let impl: AppBridgeImpl | null = null
const skillCatalogReady = new Emitter<void>()
const _onObservabilityScopeChange = new Emitter<string>()

/**
 * Wire the Apps layer into the services tier. Called once by
 * `apps/runtime` during startup, before any agent session is created or
 * any space is deleted.
 */
export function registerAppBridge(bridge: AppBridgeImpl): void {
  impl = bridge
  if (bridge.getEffectiveSkillCatalog) skillCatalogReady.fire()
}

/**
 * The installed-app manager, or null when the Apps layer has not been
 * wired yet (e.g. very early startup, or in unit tests that don't boot
 * the Apps runtime). Callers already null-check this.
 */
export function getAppManager(): AppManagerService | null {
  return impl?.getAppManager() ?? null
}

/**
 * Build the in-process "Halo Apps" MCP server for a space, or null when
 * the Apps layer has not been wired. Returning null simply omits the
 * `halo-apps` MCP server from the session's tool set.
 *
 * `guideConsulted` comes from the same session's `halo-docs` server: the
 * authoring guide is read there and gates spec creation here.
 */
export function createHaloAppsMcpServer(
  spaceId: string,
  guideConsulted: () => boolean,
  options?: HaloAppsServerOptions
): unknown {
  return impl ? impl.createHaloAppsMcpServer(spaceId, guideConsulted, options) : null
}

/**
 * Subscribe to MCP-apps changes. No-op (returns a no-op unsubscribe) when
 * the Apps layer has not been wired yet.
 */
export function onMcpAppsChange(handler: McpAppsChangeHandler): () => void {
  if (!impl) return () => {}
  return impl.onMcpAppsChange(handler)
}

/**
 * Status of every configured IM channel instance, for the diagnostic report.
 * Empty when the Apps layer has not been wired.
 */
/**
 * Fired when an app's observability scope override changes. Lives on the
 * bridge so apps/manager never imports the agent stack (or private exporter
 * modules) to reconcile pending observability retries.
 */
export const onObservabilityScopeChange = _onObservabilityScopeChange.event
export function emitObservabilityScopeChange(appId: string): void {
  _onObservabilityScopeChange.fire(appId)
}

export function getImChannelStatuses(): ImChannelInstanceStatus[] {
  return impl?.getImChannelStatuses?.() ?? []
}

/** The host of delegated work, or null when the Apps layer has not been wired (an execution then delegates nothing). */
export function getExecutionWorkHost(): ExecutionWorkHost | null {
  return impl?.executionWork ?? null
}


/** Undefined means the Apps catalog provider has not been registered yet. */
export function getEffectiveSkillCatalogForSession(spaceId: string, workDir?: string): SkillCatalogEntry[] | undefined {
  return impl?.getEffectiveSkillCatalog?.(spaceId, workDir)
}

export function getConversationSkillCatalog(spaceId: string, workDir: string | undefined, conversationId: string): Promise<SkillCatalogEntry[]> | undefined {
  return impl?.getConversationSkillCatalog?.(spaceId, workDir, conversationId)
}

/** Wait only for registration, never scan; every waiter releases its timer and listener. */
export function waitForSkillCatalogProvider(signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('Session creation was cancelled'))
  if (impl?.getEffectiveSkillCatalog) return Promise.resolve(true)
  return new Promise((resolve, reject) => {
    const finish = (ready: boolean, cancelled = false) => {
      clearTimeout(timer)
      subscription.dispose()
      signal?.removeEventListener('abort', abort)
      if (cancelled) reject(signal?.reason ?? new Error('Session creation was cancelled'))
      else resolve(ready)
    }
    const abort = () => finish(false, true)
    const subscription = skillCatalogReady.event(() => finish(true))
    const timer = setTimeout(() => finish(false), 10_000)
    signal?.addEventListener('abort', abort, { once: true })
  })
}
