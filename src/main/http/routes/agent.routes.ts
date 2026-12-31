import { isEngineId } from '../../../shared/types/engine'
/**
 * Agent REST API routes (remote access).
 * Split from the monolithic routes/index.ts; mirrors the IPC API for this domain.
 */
import type { Express, Request, Response } from 'express'
import {
  agentController,
} from './_shared'

export function registerAgentRoutes(app: Express, options: { assistant?: boolean } = {}): void {
  // ===== Agent Routes =====
  // The controller builds the turn field by field, the same as for IPC, so the
  // canvas context and references reach the model from remote clients too.
  app.post('/api/agent/message', async (req: Request, res: Response) => {
    const fromClient = !options.assistant && (req.body?.clientSource === 'remote_web' || req.body?.clientSource === 'mobile_app')
    const result = await agentController.sendMessage(req.body, undefined, 'remote_web', fromClient)
    res.json(result)
  })

  // The user adding to the turn a conversation is running (type while generating).
  app.post('/api/agent/inject-message', async (req: Request, res: Response) => {
    res.json(agentController.injectMessage(req.body))
  })

  app.post('/api/agent/stop', async (req: Request, res: Response) => {
    const { conversationId } = req.body
    const result = await agentController.stopGeneration(conversationId)
    res.json(result)
  })

  app.post('/api/agent/approve', async (req: Request, res: Response) => {
    const { conversationId } = req.body
    const result = agentController.approveTool(conversationId)
    res.json(result)
  })

  app.post('/api/agent/reject', async (req: Request, res: Response) => {
    const { conversationId } = req.body
    const result = agentController.rejectTool(conversationId)
    res.json(result)
  })

  app.get('/api/agent/sessions', async (req: Request, res: Response) => {
    const result = agentController.listActiveSessions()
    res.json(result)
  })

  app.get('/api/agent/generating/:conversationId', async (req: Request, res: Response) => {
    const result = agentController.checkGenerating(req.params.conversationId)
    res.json(result)
  })

  // Get session state for recovery after refresh
  app.get('/api/agent/session/:conversationId', async (req: Request, res: Response) => {
    const result = agentController.getSessionState(req.params.conversationId)
    res.json(result)
  })

  // Answer a pending AskUserQuestion
  app.post('/api/agent/answer-question', async (req: Request, res: Response) => {
    const { conversationId, id, answers } = req.body
    const result = agentController.answerQuestion(conversationId, id, answers, { remote: true })
    res.json(result)
  })

  // Test MCP server connections
  app.post('/api/agent/test-mcp', async (req: Request, res: Response) => {
    const result = await agentController.testMcpConnections()
    res.json(result)
  })

  // Probe a single installed MCP app (native handshake, no agent session)
  app.post('/api/agent/probe-mcp', async (req: Request, res: Response) => {
    const { appId } = req.body ?? {}
    if (typeof appId !== 'string' || !appId) {
      res.status(400).json({ success: false, error: 'appId is required' })
      return
    }
    const result = await agentController.probeMcpApp(appId)
    res.json(result)
  })

  // Engine capabilities — used by remote / Capacitor clients to mirror
  // the IPC surface added in `ipc/agent.ts`. The controller is left for
  // a future commit; we read the SDK directly to avoid drag-along
  // refactors here.
  app.get('/api/agent/engine-capabilities', async (req: Request, res: Response) => {
    try {
      const { waitForSdkInitialization } = await import('../../services/agent')
      await waitForSdkInitialization()
      const { getEngineCapabilities, getActiveEngine, resolveDefaultEngine } = await import('../../services/agent/resolved-sdk')
      const { defaultCapabilitiesFor } = await import('../../services/agent/capabilities')
      const engineId = req.query.engineId
      if (engineId === undefined) await resolveDefaultEngine()
      if (engineId !== undefined && !isEngineId(engineId)) throw new Error('Unknown agent engine')
      const caps = getEngineCapabilities(engineId) ?? defaultCapabilitiesFor(engineId ?? getActiveEngine() ?? 'halo')
      res.json({ success: true, data: caps })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // Engine availability — mirrors `agent:get-engine-availability` in ipc/agent.ts.
  app.get('/api/agent/engine-availability', async (_req: Request, res: Response) => {
    try {
      const { waitForSdkInitialization } = await import('../../services/agent')
      await waitForSdkInitialization()
      const { getActiveEngine, getDegradedFromEngine, resolveDefaultEngine } = await import('../../services/agent/resolved-sdk')
      const { getEngineAvailability } = await import('../../services/agent/engine-availability')
      await resolveDefaultEngine()
      res.json({
        success: true,
        data: {
          engines: await getEngineAvailability(),
          activeEngine: getActiveEngine(),
          defaultEngine: getActiveEngine(),
          degradedFrom: getDegradedFromEngine(),
        },
      })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // ===== Toolset broker (on-demand MCP toolsets) — mirrors ipc/agent.ts =====
  app.post('/api/agent/toolsets/list', async (req: Request, res: Response) => {
    try {
      const { listToolsets } = await import('../../services/agent')
      res.json({ success: true, data: listToolsets(req.body.spaceId, req.body.conversationId) })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  app.post('/api/agent/toolsets/open', async (req: Request, res: Response) => {
    try {
      const { openToolsetByUser } = await import('../../services/agent')
      const result = await openToolsetByUser(req.body.spaceId, req.body.conversationId, req.body.toolsetId)
      res.json(result.ok ? { success: true } : { success: false, error: result.error })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  app.post('/api/agent/toolsets/close', async (req: Request, res: Response) => {
    try {
      const { closeToolsetByUser } = await import('../../services/agent')
      const result = await closeToolsetByUser(req.body.spaceId, req.body.conversationId, req.body.toolsetId)
      res.json(result.ok ? { success: true } : { success: false, error: result.error })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // ===== Conversation goal — mirrors ipc/agent.ts =====
  app.post('/api/agent/goal/get', async (req: Request, res: Response) => {
    try {
      const { getConversationGoal } = await import('../../services/agent')
      res.json({ success: true, data: await getConversationGoal(req.body.spaceId, req.body.conversationId) })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  app.post('/api/agent/goal/set', async (req: Request, res: Response) => {
    try {
      const { setConversationGoal } = await import('../../services/agent')
      const goal = await setConversationGoal(req.body.spaceId, req.body.conversationId, req.body.goal ?? null)
      res.json({ success: true, data: goal })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

}
