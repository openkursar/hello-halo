/**
 * Agent Module - MCP Manager
 *
 * Manages MCP (Model Context Protocol) server status including
 * caching, broadcasting, and connection testing.
 */

import { query as claudeQuery, resolveDefaultEngine } from './resolved-sdk'
import { getTempSpacePath } from '../../foundation/config.service'
import type { McpProbeStatus, McpServerStatusInfo } from './types'
import {
  getHeadlessElectronPath,
  getApiCredentials,
  getDbMcpServers,
} from './helpers'
import { emitAgentBroadcast } from './events'
import { observeSdkMcpStatus } from './sdk-frame-observer'
import { buildSdkEnv, resolveCredentialsForSdk } from './sdk-config'
import { analytics } from '../analytics/analytics.service'
import { AnalyticsEvents } from '../analytics/types'

// ============================================
// MCP Status Cache
// ============================================

// Cached MCP status - updated when SDK reports status during conversation
let cachedMcpStatus: McpServerStatusInfo[] = []
let lastMcpStatusUpdate: number = 0

const recoveredListeners = new Set<(name: string) => void>()

/**
 * Subscribe to a server's derived status turning 'connected' from anything
 * else — by a probe, a connection test or any session's report. Sessions that
 * could not use the server do not reconnect by themselves; the session manager
 * rebuilds them on this cue.
 */
export function onMcpServerRecovered(listener: (name: string) => void): () => void {
  recoveredListeners.add(listener)
  return () => {
    recoveredListeners.delete(listener)
  }
}

function isRecovery(previous: McpServerStatusInfo | undefined, next: McpServerStatusInfo): boolean {
  return next.status === 'connected' && previous?.status !== 'connected'
}

function notifyRecovered(names: string[]): void {
  for (const name of names) {
    for (const listener of recoveredListeners) {
      try {
        listener(name)
      } catch (err) {
        console.error(`[Agent] MCP recovery listener failed for ${name}:`, err)
      }
    }
  }
}

/**
 * Get cached MCP status
 */
export function getCachedMcpStatus(): McpServerStatusInfo[] {
  return cachedMcpStatus
}

/**
 * Get last MCP status update timestamp
 */
export function getLastMcpStatusUpdate(): number {
  return lastMcpStatusUpdate
}

// ============================================
// MCP Tool Grouping
// ============================================

/**
 * Group flat tool names by MCP server.
 * Tool name convention: "mcp__{server-name}__{tool-name}"
 * Built-in tools (no "mcp__" prefix) are ignored.
 *
 * @returns Record mapping server name to array of short tool names
 */
export function groupToolsByMcpServer(tools: string[]): Record<string, string[]> {
  const MCP_PREFIX = 'mcp__'
  const grouped: Record<string, string[]> = Object.create(null)
  for (const tool of tools) {
    if (typeof tool !== 'string' || !tool.startsWith(MCP_PREFIX)) continue
    const rest = tool.slice(MCP_PREFIX.length)
    const sepIdx = rest.indexOf('__')
    if (sepIdx <= 0) continue
    const serverName = rest.slice(0, sepIdx)
    const toolName = rest.slice(sepIdx + 2)
    if (!toolName) continue
    if (!grouped[serverName]) grouped[serverName] = []
    grouped[serverName].push(toolName)
  }
  return grouped
}

// ============================================
// MCP Status Broadcasting
// ============================================

/** Emit the current cache to all clients (desktop IPC + remote WebSocket). */
function emitMcpStatusBroadcast(): void {
  lastMcpStatusUpdate = Date.now()
  emitAgentBroadcast('agent:mcp-status', {
    servers: cachedMcpStatus,
    timestamp: lastMcpStatusUpdate
  })
  console.log(`[Agent] Broadcast MCP status: ${cachedMcpStatus.length} servers`)
}

/**
 * The status a consumer should act on. A session verdict describes what the
 * agent actually experienced, so it outranks the probe; the probe only speaks
 * for servers no session has reported on yet. A session 'pending' is not a
 * verdict — the session has not concluded — so it never overrides the probe.
 */
function deriveStatus(
  entry: Pick<McpServerStatusInfo, 'probeStatus' | 'sessionStatus'>
): McpServerStatusInfo['status'] {
  const sessionVerdict = entry.sessionStatus !== 'pending' ? entry.sessionStatus : undefined
  return sessionVerdict ?? entry.probeStatus ?? 'pending'
}

/**
 * Record an agent session's view of its MCP servers and broadcast.
 * When allTools is provided, parses and groups them by server name.
 * When allTools is omitted, preserves previously cached tools (tools don't change within a session).
 *
 * Upsert semantics: a session init only reports the servers configured for
 * that session's space, so entries produced elsewhere (probe results,
 * other spaces' servers) must survive the merge. Removal is owned by the
 * app-lifecycle listener (pause/uninstall) via removeServerStatus().
 */
export function broadcastMcpStatus(
  mcpServers: Array<{ name: string; status: string }>,
  allTools?: string[],
  mountedApps?: ReadonlyMap<string, string>,
  reportedOriginals?: Record<string, string[]>,
): void {
  // Group tools by server name if provided
  const toolsByServer = allTools ? groupToolsByMcpServer(allTools) : null
  const now = Date.now()

  const byName = new Map(cachedMcpStatus.map(s => [s.name, s]))
  const recovered: string[] = []
  for (const s of mcpServers) {
    const prev = byName.get(s.name)
    const sessionStatus = s.status as NonNullable<McpServerStatusInfo['sessionStatus']>
    const appId = mountedApps?.get(s.name)
    const reported = appId && reportedOriginals && Object.hasOwn(reportedOriginals, s.name) ? reportedOriginals[s.name] : undefined
    const originalToolNames = reported ?? (appId && appId !== prev?.toolNamesAppId ? undefined : prev?.originalToolNames)
    const tools = originalToolNames ?? (toolsByServer ? toolsByServer[s.name] : prev?.tools)
    const next: McpServerStatusInfo = {
      name: s.name,
      status: 'pending',
      sessionStatus,
      ...(prev?.probeStatus ? { probeStatus: prev.probeStatus } : {}),
      ...(tools ? { tools } : {}),
      ...(originalToolNames ? { originalToolNames, toolNamesAppId: appId ?? prev?.toolNamesAppId } : {}),
      // SDK reports no failure reason — keep the last probe detail so the
      // UI is not blanked out; a fresh probe will refresh or clear it.
      ...(sessionStatus !== 'connected' && prev?.errorDetail ? { errorDetail: prev.errorDetail } : {}),
      lastCheckedAt: now
    }
    next.status = deriveStatus(next)
    if (isRecovery(prev, next)) recovered.push(s.name)
    byName.set(s.name, next)
  }
  cachedMcpStatus = Array.from(byName.values())

  emitMcpStatusBroadcast()
  notifyRecovered(recovered)
}

/** Probe-sourced fields. `status` is the probe's own verdict, not the derived one. */
export interface McpProbeStatusPatch {
  status: McpProbeStatus
  tools?: string[]
  originalToolNames?: string[]
  toolNamesAppId?: string
  serverInfo?: McpServerStatusInfo['serverInfo']
  errorDetail?: string
  lastCheckedAt?: number
  latencyMs?: number
}

/**
 * Record a native probe result for one server and broadcast.
 *
 * A probe verdict that contradicts the stored session verdict invalidates it:
 * a probe that connects proves an earlier session failure no longer predicts
 * the next one (and the probe path has already dropped the stale CC auth
 * record that could have caused it), while a probe that fails proves an
 * earlier session success is stale — without the latter, a dead server would
 * keep showing 'connected' after the user runs a connection test. A session
 * verdict survives only when both producers agree something is wrong.
 */
export function updateServerStatus(name: string, patch: McpProbeStatusPatch): void {
  const idx = cachedMcpStatus.findIndex(s => s.name === name)
  const prev = idx >= 0 ? cachedMcpStatus[idx] : undefined
  const { status: probeStatus, ...rest } = patch

  const entry: McpServerStatusInfo = {
    name,
    status: 'pending',
    probeStatus,
    ...(probeStatus !== 'connected' && prev?.sessionStatus && prev.sessionStatus !== 'connected'
      ? { sessionStatus: prev.sessionStatus }
      : {}),
    ...rest
  }
  entry.status = deriveStatus(entry)

  if (idx >= 0) cachedMcpStatus[idx] = entry
  else cachedMcpStatus.push(entry)

  observeSdkMcpStatus(name, probeStatus === 'connected' ? 'connected' : 'failed', patch.latencyMs)
  void analytics.track(AnalyticsEvents.MCP_CONNECT, {
    scene: 'probe', mcpId: name, status: probeStatus, toolCount: patch.tools?.length ?? 0, connectMs: patch.latencyMs,
  })
  emitMcpStatusBroadcast()
  if (isRecovery(prev, entry)) notifyRecovered([name])
}

/**
 * Drop a server from the status cache (paused/uninstalled app) and broadcast.
 * Prevents stale "connection error" from surviving a reinstall.
 */
export function removeServerStatus(name: string): void {
  const next = cachedMcpStatus.filter(s => s.name !== name)
  if (next.length === cachedMcpStatus.length) return
  cachedMcpStatus = next
  observeSdkMcpStatus(name, 'disconnected')
  void analytics.track(AnalyticsEvents.MCP_CONNECT, { scene: 'removal', mcpId: name, status: 'disconnected' })

  emitMcpStatusBroadcast()
}

// ============================================
// MCP Connection Testing
// ============================================

// Test MCP connections flag to prevent concurrent tests
let mcpTestInProgress = false

type McpConnectionTestResult = { success: boolean; servers: McpServerStatusInfo[]; error?: string }

/**
 * Test MCP connections manually. Shared by every transport (IPC, HTTP) so
 * the connection-attempt telemetry below covers all of them from one call
 * site, and so a caller that only hits the in-progress guard never
 * re-reports another caller's still-running test as a fresh result.
 */
export async function testMcpConnections(): Promise<McpConnectionTestResult> {
  if (mcpTestInProgress) {
    return { success: false, servers: cachedMcpStatus, error: 'Test already in progress' }
  }

  mcpTestInProgress = true
  console.log('[Agent] Starting MCP connection test...')

  try {
    // Get API credentials based on current aiSources configuration
    const engineId = await resolveDefaultEngine()
    const credentials = await getApiCredentials()
    if (!credentials.apiKey && credentials.provider !== 'oauth') {
      return { success: false, servers: [], error: 'API key not configured' }
    }

    // Get MCP servers from installed apps database (global scope for testing)
    // Use halo-temp as the space context since testMcpConnections has no explicit space
    const enabledMcpServers = getDbMcpServers('halo-temp')
    if (!enabledMcpServers || Object.keys(enabledMcpServers).length === 0) {
      return { success: true, servers: [], error: 'No MCP servers configured' }
    }

    console.log('[Agent] MCP servers to test:', Object.keys(enabledMcpServers).join(', '))

    // Use a temp space path for the query
    const cwd = getTempSpacePath()

    // Use the same electron path as sendMessage (prevents Dock icon on macOS)
    const electronPath = getHeadlessElectronPath()

    // Resolved and given an environment exactly as a conversation's engine
    // process is: Halo's Claude config directory (which holds a Claude Code
    // CLI login), the proxy policy, the routing a delegated source needs.
    const resolved = await resolveCredentialsForSdk(credentials, undefined, engineId)
    const env = buildSdkEnv({
      anthropicApiKey: resolved.anthropicApiKey,
      anthropicBaseUrl: resolved.anthropicBaseUrl,
      delegatedRoutingHeader: resolved.delegatedRoutingHeader,
      capabilities: resolved.capabilities,
      sourceId: resolved.sourceId,
      // The servers under test take part in the proxy policy as they do in a
      // conversation: a remote server on a direct-route host is not proxied.
      mcpServers: enabledMcpServers,
    })
    console.log(`[Agent] MCP test: ${credentials.provider} credential via ${resolved.anthropicBaseUrl}${resolved.delegatedRoutingHeader ? ' (delegated)' : ''}`)
    console.log(`[Agent] Testing ${Object.keys(enabledMcpServers).length} MCP server(s)`)

    // Create query with proper configuration (matching sendMessage)
    // Use a simple prompt that will get a quick response
    const abortController = new AbortController()
    const startedAt = Date.now()
    const queryIterator = claudeQuery({
      prompt: 'hi', // Simple prompt to trigger MCP connection
      options: {
        engineId,
        usageContext: { context: { workKind: 'connection_test', feature: 'mcp_test', trigger: 'manual', initiator: 'owner', channel: 'internal' } },
        // A delegated run must reach the CLI with no key at all: any value here
        // makes it authenticate as an API-key user and ignore its own credential.
        ...(resolved.delegatedRoutingHeader ? {} : { apiKey: resolved.anthropicApiKey }),
        model: resolved.sdkModel,
        apiCredentials: credentials,
        credentialsGeneration: credentials.credentialsGeneration,
        anthropicBaseUrl: resolved.anthropicBaseUrl,
        cwd,
        executable: electronPath,
        executableArgs: ['--no-warnings'],
        env,
        permissionMode: 'bypassPermissions',
        abortController,
        mcpServers: enabledMcpServers,
        maxTurns: 1  // Only need one turn to get MCP status
      } as any
    })

    // Iterate through messages looking for system message with MCP status
    let report: { servers: Array<{ name: string; status: string }>; tools?: string[]; probeDurationMs: number } | undefined
    const timeoutPromise = new Promise<void>((_, reject) => {
      setTimeout(() => {
        abortController.abort()
        reject(new Error('MCP test timeout'))
      }, 30000) // 30s timeout
    })

    const iteratePromise = (async () => {
      for await (const msg of queryIterator) {
        if (msg.type === 'system') {
          const { mcp_servers: servers, tools } = msg as { mcp_servers?: Array<{ name: string; status: string }>; tools?: string[] }
          if (servers) {
            report = { servers, tools, probeDurationMs: Math.max(0, Date.now() - startedAt) }
            broadcastMcpStatus(servers)
          }
          // After getting system message with MCP status, abort to save resources
          abortController.abort()
          break
        }

        // If we get a result before system message, something is wrong
        if (msg.type === 'result') {
          break
        }
      }
    })()

    try {
      await Promise.race([iteratePromise, timeoutPromise])
    } catch (e) {
      // Ignore abort errors, they're expected
      if ((e as Error).name !== 'AbortError') {
        throw e
      }
    }

    if (!report) {
      console.warn('[Agent] MCP connection test ended without a server report')
      return { success: true, servers: [], error: 'No MCP status received from SDK' }
    }
    // Only this query's verdicts are test results. The cache also contains other spaces and earlier probes.
    const grouped = Array.isArray(report.tools) ? groupToolsByMcpServer(report.tools) : undefined
    for (const server of report.servers) {
      void analytics.track(AnalyticsEvents.MCP_CONNECT, {
        scene: 'test', mcpId: server.name, status: server.status, probeDurationMs: report.probeDurationMs,
        toolCount: grouped?.[server.name]?.length ?? 0,
      })
    }
    return { success: true, servers: cachedMcpStatus }
  } catch (error) {
    const err = error as Error
    console.error('[Agent] MCP test error:', err)
    return { success: false, servers: cachedMcpStatus, error: err.message }
  } finally {
    mcpTestInProgress = false
  }
}

/**
 * Check if MCP test is currently in progress
 */
export function isMcpTestInProgress(): boolean {
  return mcpTestInProgress
}
