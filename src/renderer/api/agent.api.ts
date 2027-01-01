import type { EngineId } from '../../shared/types/engine'
/**
 * agentApi — agent domain slice of the unified api object.
 * Split from the monolithic api/index.ts; transport branch (IPC vs HTTP) preserved.
 */
import {
  httpRequest,
  isElectron,
  liveImageRefusal,
  sendWsMessage,
  subscribeToConversation,
} from './_shared'
import type {
  ApiResponse,
} from './_shared'
import type { Goal, GoalInput } from '../../shared/types/goal'
import type { TerminalSnapshotEntry } from '../../shared/types/terminal'
import type { AgentInjectRequest, AgentInjectResult, AgentSendRequest } from '../../shared/types/agent-send'

export const agentApi = {
  // ===== Agent =====
  sendMessage: async (request: AgentSendRequest): Promise<ApiResponse> => {
    // Subscribe to conversation events before sending
    if (!isElectron()) {
      subscribeToConversation(request.conversationId)
    }

    if (isElectron()) {
      return window.halo.sendMessage(request)
    }
    return httpRequest('POST', '/api/agent/message', { ...request })
  },

  stopGeneration: async (conversationId?: string): Promise<ApiResponse> => {
    if (isElectron()) {
      return window.halo.stopGeneration(conversationId)
    }
    return httpRequest('POST', '/api/agent/stop', { conversationId })
  },

  approveTool: async (conversationId: string): Promise<ApiResponse> => {
    if (isElectron()) {
      return window.halo.approveTool(conversationId)
    }
    return httpRequest('POST', '/api/agent/approve', { conversationId })
  },

  rejectTool: async (conversationId: string): Promise<ApiResponse> => {
    if (isElectron()) {
      return window.halo.rejectTool(conversationId)
    }
    return httpRequest('POST', '/api/agent/reject', { conversationId })
  },

  // Get current session state for recovery after refresh
  getSessionState: async (conversationId: string): Promise<ApiResponse> => {
    if (isElectron()) {
      return window.halo.getSessionState(conversationId)
    }
    return httpRequest('GET', `/api/agent/session/${conversationId}`)
  },

  // Warm up V2 session - call when switching conversations to prepare for faster message sending
  ensureSessionWarm: async (spaceId: string, conversationId: string): Promise<ApiResponse> => {
    if (isElectron()) {
      // No need to wait, initialize in background
      window.halo.ensureSessionWarm(spaceId, conversationId).catch((error: unknown) => {
        console.error('[API] ensureSessionWarm error:', error)
      })
      return { success: true }
    }
    // HTTP mode: send warm-up request to backend
    return httpRequest('POST', '/api/agent/warm', { spaceId, conversationId }).catch(() => ({
      success: false // Warm-up failure should not block
    }))
  },

  // Answer a pending AskUserQuestion
  answerQuestion: async (data: {
    conversationId: string
    id: string
    answers: Record<string, string>
  }): Promise<ApiResponse> => {
    if (isElectron()) {
      return window.halo.answerQuestion(data)
    }
    return httpRequest('POST', '/api/agent/answer-question', data)
  },

  // Inject a mid-turn message into an active session (Agent Team mode)
  injectMessage: async (data: AgentInjectRequest): Promise<ApiResponse<AgentInjectResult>> => {
    if (isElectron()) {
      return window.halo.injectMessage(data)
    }
    const refusal = data.images?.length && liveImageRefusal()
    if (refusal) return refusal
    return httpRequest<AgentInjectResult>('POST', '/api/agent/inject-message', { ...data }, result => result === undefined)
  },

  // Test MCP server connections
  testMcpConnections: async (): Promise<{ success: boolean; servers: unknown[]; error?: string }> => {
    if (isElectron()) {
      return window.halo.testMcpConnections()
    }
    // HTTP mode: call backend endpoint
    const result = await httpRequest('POST', '/api/agent/test-mcp')
    return result as { success: boolean; servers: unknown[]; error?: string }
  },

  // Probe a single installed MCP app (native handshake, updates agent:mcp-status)
  probeMcpApp: async (appId: string): Promise<{ success: boolean; result?: unknown; error?: string }> => {
    if (isElectron()) {
      return window.halo.probeMcpApp(appId)
    }
    const result = await httpRequest('POST', '/api/agent/probe-mcp', { appId })
    return result as { success: boolean; result?: unknown; error?: string }
  },

  // Get the active engine's capability descriptor. Renderer caches this in
  // a Zustand store and uses the flags to drive engine-aware UI affordances.
  getEngineCapabilities: async (engineId?: EngineId): Promise<ApiResponse> => {
    if (isElectron()) {
      return window.halo.getEngineCapabilities(engineId)
    }
    return httpRequest('GET', `/api/agent/engine-capabilities${engineId ? `?engineId=${encodeURIComponent(engineId)}` : ''}`)
  },

  scanLocalEngine: () => window.halo.scanLocalEngine(),
  connectLocalEngine: (path: string) => window.halo.connectLocalEngine(path),

  // Engines this build can run, the active one, and the configured engine when
  // startup had to degrade away from it. Drives the Settings engine selector.
  getEngineAvailability: async (): Promise<ApiResponse> => {
    if (isElectron()) {
      return window.halo.getEngineAvailability()
    }
    return httpRequest('GET', '/api/agent/engine-availability')
  },

  // ===== Toolset broker (on-demand MCP toolsets) =====
  listToolsets: async (spaceId: string, conversationId: string): Promise<ApiResponse> => {
    if (isElectron()) {
      return window.halo.listToolsets({ spaceId, conversationId })
    }
    return httpRequest('POST', '/api/agent/toolsets/list', { spaceId, conversationId })
  },

  openToolset: async (spaceId: string, conversationId: string, toolsetId: string): Promise<ApiResponse> => {
    if (isElectron()) {
      return window.halo.openToolset({ spaceId, conversationId, toolsetId })
    }
    return httpRequest('POST', '/api/agent/toolsets/open', { spaceId, conversationId, toolsetId })
  },

  closeToolset: async (spaceId: string, conversationId: string, toolsetId: string): Promise<ApiResponse> => {
    if (isElectron()) {
      return window.halo.closeToolset({ spaceId, conversationId, toolsetId })
    }
    return httpRequest('POST', '/api/agent/toolsets/close', { spaceId, conversationId, toolsetId })
  },

  // ===== Conversation goal (engines with features.goal) =====
  // data: the goal, or null when the conversation has none
  getGoal: async (spaceId: string, conversationId: string): Promise<ApiResponse<Goal | null>> => {
    if (isElectron()) {
      return window.halo.getGoal({ spaceId, conversationId }) as Promise<ApiResponse<Goal | null>>
    }
    return httpRequest<Goal | null>('POST', '/api/agent/goal/get', { spaceId, conversationId })
  },

  // Set, replace, or clear (goal: null) on the user's behalf. Starts no turn.
  setGoal: async (spaceId: string, conversationId: string, goal: GoalInput | null): Promise<ApiResponse<Goal | null>> => {
    if (isElectron()) {
      return window.halo.setGoal({ spaceId, conversationId, goal }) as Promise<ApiResponse<Goal | null>>
    }
    return httpRequest<Goal | null>('POST', '/api/agent/goal/set', { spaceId, conversationId, goal })
  },

  // ===== Terminal (user-facing viewer operations) =====
  listTerminals: async (): Promise<ApiResponse<TerminalSnapshotEntry[]>> => {
    if (isElectron()) return window.halo.listTerminals()
    return httpRequest('GET', '/api/terminal/list')
  },

  createTerminal: async (data: { spaceId: string; shell?: string; cwd?: string; title?: string }): Promise<ApiResponse> => {
    if (isElectron()) return window.halo.createTerminal(data)
    return httpRequest('POST', '/api/terminal/create', data)
  },

  terminalInput: async (sessionId: string, data: string): Promise<ApiResponse> => {
    if (isElectron()) return window.halo.terminalInput({ sessionId, data })
    return httpRequest('POST', '/api/terminal/input', { sessionId, data })
  },

  terminalResize: async (sessionId: string, cols: number, rows: number): Promise<ApiResponse> => {
    if (isElectron()) return window.halo.terminalResize({ sessionId, cols, rows })
    return httpRequest('POST', '/api/terminal/resize', { sessionId, cols, rows })
  },

  killTerminal: async (sessionId: string): Promise<ApiResponse> => {
    if (isElectron()) return window.halo.killTerminal({ sessionId })
    return httpRequest('POST', '/api/terminal/kill', { sessionId })
  },

  getTerminalReplay: async (sessionId: string): Promise<ApiResponse> => {
    if (isElectron()) return window.halo.getTerminalReplay({ sessionId })
    return httpRequest('POST', '/api/terminal/replay', { sessionId })
  },

  // Viewer flow control (ack model): attach/detach mark this client as a live
  // consumer of terminal:data; ack reports rendered chars so main can pause a
  // flooding pty. Remote clients go over the WS only — flow control is
  // meaningless without the live WS stream, so there is no HTTP fallback (an
  // unattached viewer simply isn't flow-controlled, same as before).
  terminalAttach: async (sessionId: string): Promise<ApiResponse> => {
    if (isElectron()) return window.halo.terminalAttach({ sessionId })
    sendWsMessage('terminal-attach', { sessionId })
    return { success: true }
  },

  terminalDetach: async (sessionId: string): Promise<ApiResponse> => {
    if (isElectron()) return window.halo.terminalDetach({ sessionId })
    sendWsMessage('terminal-detach', { sessionId })
    return { success: true }
  },

  terminalAck: async (sessionId: string, charCount: number): Promise<ApiResponse> => {
    if (isElectron()) return window.halo.terminalAck({ sessionId, charCount })
    sendWsMessage('terminal-ack', { sessionId, charCount })
    return { success: true }
  },

}
