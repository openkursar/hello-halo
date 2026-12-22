/**
 * Apps REST API routes (remote access).
 * Split from the monolithic routes/index.ts; mirrors the IPC API for this domain.
 */
import type { Express, Request, Response } from 'express'
import {
  AppAlreadyInstalledError,
  MCP_COMMAND_BLOCKED,
  McpCommandBlockedError,
  appController,
  broadcastToAll,
  clearAppChat,
  clearImSession,
  stopImSession,
  getAppChatConversationId,
  getAppChatSessionState,
  getAppManager,
  getAppRuntime,
  getSpace,
  isAppChatGenerating,
  isAppChatConversationGenerating,
  isMcpAppSpec,
  listAvailableSkills,
  deriveSkillCommandName,
  loadAppChatMessages,
  loadImChatMessages,
  loadChatMessagesForConversation,
  loadChatEngineMetadata,
  loadChatTranscriptForConversation,
  loadChatMessageThoughts,
  createNativeChatSession,
  forkNativeChatSession,
  deleteNativeChatSession,
  patchTouchesMcp,
  rejectIfRemoteMcpForbidden,
  restartAppChat,
  injectIntoAppChatWhenLive,
  appChatAdditionResult,
  appChatTurnServesOther,
  withdrawWaitingAppChatMessage,
  readRemoteChatInputReceipt,
  remoteChatInputStatus,
  sendAppChatMessage,
  stopAppChat,
  stopAppChatConversation,
  writeMcpCommandBlockedResponse,
  yamlIsMcpSpec,
} from './_shared'
import type {
  ActivityQueryOptions,
  AppErrorCode,
  AppListFilter,
  EscalationResponse,
  InstalledApp,
  UninstallOptions,
} from './_shared'
import { resolveAppChatTarget, resolveUserInjectTarget, type AppChatTarget } from '../../controllers/app-chat-target.controller'
import type { AppChatInjectRequest, EscalationAnswerPayload } from '../../../shared/apps/app-types'
import { resolveHttpImChat, buildImSessionKey, parseTeamSessionKey } from '../../../shared/apps/im-keys'
import { localTeamInputAuthor, parseLiveImages, parseTurnReferences, toAppChatRequest, withdrawalTarget } from '../../controllers/chat-turn-input'
import { getStudioSummary, listPeopleDirectory, flagListedApps, flagAppDetail, getAppCapabilityInventory, getAppSpaceChangePreview, moveAppDefaultSpace, readAppRunMessages, readAppRunUpdate, RunProcessClearedError, getDigitalHumanMemoryStatus, consolidateDigitalHumanMemoryNow, countAppReminders, listAppReminders, cancelAppReminder, countClearableChats, clearAllChats } from '../../apps/runtime'

async function respondOperation(res: Response, name: string, operation: () => unknown | Promise<unknown>): Promise<void> {
  try {
    res.json({ success: true, data: await operation() })
  } catch (error) {
    console.error(`[HTTP][Apps] ${name} failed:`, error)
    res.json({ success: false, error: error instanceof Error ? error.message : String(error) })
  }
}

/**
 * Who actually called this HTTP route. Halo's own remote/mobile client marks
 * itself in the request body; everything else is a direct API client. This is
 * attribution, not authorization — the route's own auth already decided the
 * call. A body field keeps older hosts working: an unknown field is ignored.
 */
function appChatClientChannel(req: Request): 'remote_web' | 'mobile_app' | 'http_api' {
  const client = req.body?.clientSource
  return client === 'mobile_app' ? 'mobile_app' : client === 'remote_web' ? 'remote_web' : 'http_api'
}

export function registerAppsRoutes(app: Express, options: { assistant?: boolean } = {}): void {
  // Marks the loopback self-API listener (the local AI). Its digital-human
  // installs follow the formal creation flow; authorized HTTP clients keep
  // this route's raw contract.
  const assistant = options.assistant === true
  // ===== Apps Routes =====

  // Helper: get manager or return 503
  function getManagerOrFail(res: Response): ReturnType<typeof getAppManager> {
    const manager = getAppManager()
    if (!manager) {
      res.status(503).json({ success: false, error: 'App Manager is not yet initialized. Please try again shortly.' })
    }
    return manager
  }

  // Helper: resolve a caller-supplied conversationId, or answer with the
  // rejection the controller chose. Every chat route that takes a
  // conversationId goes through it, so there is exactly one description of
  // what a remote caller may address by key.
  function resolveTargetOrFail(appId: string, conversationId: unknown, res: Response): AppChatTarget | null {
    const target = resolveAppChatTarget(appId, conversationId)
    if (!target.ok) {
      res.status(target.status).json({ success: false, error: target.error })
      return null
    }
    return target
  }

  // The IM session an im-chat route names by its parts, or a 400 when a part
  // could not address one.
  function resolveImChatOrFail(channel: unknown, chatType: unknown, chatId: unknown, res: Response) {
    const chat = resolveHttpImChat(channel, chatType, chatId)
    if (!chat.ok) {
      res.status(400).json({ success: false, error: chat.error })
      return null
    }
    return chat
  }

  // Helper: get runtime or return 503
  function getRuntimeOrFail(res: Response): ReturnType<typeof getAppRuntime> {
    const runtime = getAppRuntime()
    if (!runtime) {
      res.status(503).json({ success: false, error: 'App Runtime is not yet initialized. Please try again shortly.' })
    }
    return runtime
  }

  app.get('/api/apps/states', async (_req: Request, res: Response) => {
    const runtime = getRuntimeOrFail(res)
    if (!runtime) return
    await respondOperation(res, 'states', () => runtime.getAllAppStates())
  })
  app.get('/api/apps/studio-summary', async (req: Request, res: Response) => {
    await respondOperation(res, 'studio-summary', () => getStudioSummary(typeof req.query.language === 'string' ? req.query.language : undefined))
  })
  app.get('/api/apps/people', async (req: Request, res: Response) => {
    await respondOperation(res, 'list-people', () => listPeopleDirectory({
      q: typeof req.query.q === 'string' ? req.query.q : undefined,
      language: typeof req.query.language === 'string' ? req.query.language : undefined,
      spaceId: typeof req.query.spaceId === 'string' ? req.query.spaceId : undefined,
      teamId: typeof req.query.teamId === 'string' ? req.query.teamId : undefined,
      tag: typeof req.query.tag === 'string' ? req.query.tag : undefined,
      attention: req.query.attention === 'true', removed: req.query.removed === 'true',
      limit: req.query.limit === undefined ? undefined : Number(req.query.limit),
      offset: req.query.offset === undefined ? undefined : Number(req.query.offset),
    }))
  })
  app.get('/api/apps/tags', async (req: Request, res: Response) => {
    res.json(appController.listTags(req.query.type))
  })
  app.post('/api/apps/tags/rename', async (req: Request, res: Response) => {
    const result = appController.renameTag(req.body)
    if (result.success) console.log('[HTTP] POST /api/apps/tags/rename')
    res.json(result)
  })
  app.get('/api/apps/pending-inbox', async (req: Request, res: Response) => {
    const runtime = getRuntimeOrFail(res)
    if (!runtime) return
    await respondOperation(res, 'pending-inbox', () => runtime.getPendingInbox({
      limit: req.query.limit !== undefined ? Number(req.query.limit) : undefined,
      afterTs: req.query.afterTs !== undefined ? Number(req.query.afterTs) : undefined,
      afterId: typeof req.query.afterId === 'string' ? req.query.afterId : undefined,
    }))
  })
  app.get('/api/apps/capability-inventory', async (_req: Request, res: Response) => {
    const manager = getManagerOrFail(res)
    if (!manager) return
    await respondOperation(res, 'capability-inventory', () => getAppCapabilityInventory())
  })
  app.get('/api/apps/:appId/pending-entries', async (req: Request, res: Response) => {
    const runtime = getRuntimeOrFail(res)
    if (!runtime) return
    await respondOperation(res, 'pending-entries', () => runtime.getPendingEntries(req.params.appId, {
      limit: req.query.limit !== undefined ? Number(req.query.limit) : undefined,
      afterTs: req.query.afterTs !== undefined ? Number(req.query.afterTs) : undefined,
      afterId: typeof req.query.afterId === 'string' ? req.query.afterId : undefined,
    }))
  })
  app.get('/api/apps/:appId/activity/:entryId', async (req: Request, res: Response) => {
    const runtime = getRuntimeOrFail(res)
    if (!runtime) return
    await respondOperation(res, 'activity-entry', () => runtime.getActivityEntry(req.params.appId, req.params.entryId))
  })
  app.post('/api/apps/:appId/activity/:entryId/adopt-author-version', async (req: Request, res: Response) => {
    const runtime = getRuntimeOrFail(res)
    if (!runtime) return
    await respondOperation(res, 'adopt-author-version', () => runtime.adoptAuthorVersion(req.params.appId, req.params.entryId, req.body?.fields))
  })
  app.get('/api/apps/:appId/author-spec', async (req: Request, res: Response) => {
    const manager = getManagerOrFail(res)
    if (!manager) return
    await respondOperation(res, 'author-spec', () => manager.getAuthorSpec(req.params.appId))
  })
  app.post('/api/apps/:appId/space-preview', async (req: Request, res: Response) => {
    await respondOperation(res, 'space-preview', () => getAppSpaceChangePreview(req.params.appId, req.body.newSpaceId))
  })
  app.post('/api/apps/:appId/escalation/:entryId/retry', async (req: Request, res: Response) => {
    const runtime = getRuntimeOrFail(res)
    if (!runtime) return
    await respondOperation(res, 'retry-continuation', () => runtime.retryEscalationContinuation(req.params.appId, req.params.entryId))
  })
  app.post('/api/apps/:appId/escalation/:entryId/deadline', async (req: Request, res: Response) => {
    const runtime = getRuntimeOrFail(res)
    if (!runtime) return
    await respondOperation(res, 'confirm-deadline', () => runtime.confirmEscalationDeadline(req.params.appId, req.params.entryId, req.body.deadlineAt))
  })
  app.post('/api/apps/:appId/escalation/:entryId/dismiss', async (req: Request, res: Response) => {
    const runtime = getRuntimeOrFail(res)
    if (!runtime) return
    await respondOperation(res, 'dismiss-escalation', () => runtime.dismissEscalation(req.params.appId, req.params.entryId))
  })
  app.post('/api/apps/:appId/runs/:runId/close', async (req: Request, res: Response) => {
    const runtime = getRuntimeOrFail(res)
    if (!runtime) return
    await respondOperation(res, 'close-run', () => runtime.closeRun(req.params.appId, req.params.runId))
  })
  app.post('/api/apps/:appId/runs/start', async (req: Request, res: Response) => {
    const runtime = getRuntimeOrFail(res)
    if (!runtime) return
    await respondOperation(res, 'start-run', () => runtime.startManually(req.params.appId))
  })
  app.post('/api/apps/:appId/runs/:runId/stop', async (req: Request, res: Response) => {
    const runtime = getRuntimeOrFail(res)
    if (!runtime) return
    await respondOperation(res, 'stop-run', () => runtime.stopRun(req.params.appId, req.params.runId))
  })

  // GET /api/apps — list all installed Apps, optional ?spaceId= and ?status=
  app.get('/api/apps', async (req: Request, res: Response) => {
    try {
      const manager = getManagerOrFail(res)
      if (!manager) return
      const filter: AppListFilter = {}
      if (typeof req.query.spaceId === 'string' && req.query.spaceId) {
        filter.spaceId = req.query.spaceId
      }
      if (typeof req.query.status === 'string' && req.query.status) {
        filter.status = req.query.status as AppListFilter['status']
      }
      let apps = manager.listApps(filter)
      // By default, exclude uninstalled apps unless explicitly requested
      if (!req.query.status) {
        apps = apps.filter(app => app.status !== 'uninstalled')
      }
      console.log('[HTTP] GET /api/apps: count=%d', apps.length)
      res.json({ success: true, data: flagListedApps(apps) })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // POST /api/apps/install — install an App
  app.post('/api/apps/install', async (req: Request, res: Response) => {
    const { spaceId, spec, userConfig } = req.body as {
      spaceId?: string | null
      spec?: unknown
      userConfig?: Record<string, unknown>
    }
    // spaceId may be null for global installs (MCP/Skill available across all spaces)
    if (spaceId !== null && spaceId !== undefined && typeof spaceId !== 'string') {
      res.status(400).json({ success: false, error: 'spaceId must be a string or null' })
      return
    }
    const resolvedSpaceId = spaceId || null
    if (!spec || typeof spec !== 'object') {
      res.status(400).json({ success: false, error: 'Missing required field: spec' })
      return
    }
    // Remote-MCP gating is a transport-boundary policy (response shape differs
    // per transport), so it stays here, before the shared controller call.
    if (rejectIfRemoteMcpForbidden(res, () => isMcpAppSpec(spec), 'POST /api/apps/install')) return

    // The local AI creates a digital human the same way create_automation_app
    // does: declared skills are installed and a failure rolls the app back.
    // Authorized HTTP clients keep the raw install below.
    if (assistant && (spec as { type?: unknown }).type === 'automation') {
      const result = await appController.createAutomationApp(resolvedSpaceId, spec, userConfig)
      if (result.success) {
        console.log('[HTTP] POST /api/apps/install (assistant): appId=%s, space=%s', result.data.appId, resolvedSpaceId ?? 'global')
        res.json(result)
        return
      }
      const status = result.code === 'NOT_INITIALIZED' ? 503
        : result.code === 'ALREADY_INSTALLED' ? 409
        : 200
      res.status(status).json(result)
      return
    }

    // Shared install + activate orchestration. HTTP keeps its original
    // "activate automation apps only" semantics via activateNonAutomation:false.
    const result = await appController.installApp(
      resolvedSpaceId,
      spec as import('../../apps/spec').AppSpec,
      userConfig,
      { activateNonAutomation: false },
    )
    if (result.success) {
      console.log('[HTTP] POST /api/apps/install: appId=%s, space=%s', result.data.appId, resolvedSpaceId ?? 'global')
      res.json(result)
      return
    }
    const status = result.code === 'NOT_INITIALIZED' ? 503
      : result.code === 'MCP_COMMAND_BLOCKED' ? 403
      : result.code === 'ALREADY_INSTALLED' ? 409
      : 200
    res.status(status).json(result)
  })

  // GET /api/apps/overview — batched card-wall first paint (state + latest
  // summary + recent runs per automation App). Registered before the
  // single-segment /api/apps/:appId route below so "overview" is never
  // captured as an appId.
  app.get('/api/apps/overview', async (req: Request, res: Response) => {
    try {
      const runtime = getRuntimeOrFail(res)
      if (!runtime) return
      const spaceId = typeof req.query.spaceId === 'string' ? req.query.spaceId : undefined
      const overview = runtime.getOverview(spaceId)
      res.json({ success: true, data: overview })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // GET /api/apps/:appId — get a single App
  app.get('/api/apps/:appId', async (req: Request, res: Response) => {
    try {
      const { appId } = req.params
      if (!appId) {
        res.status(400).json({ success: false, error: 'Missing appId' })
        return
      }
      const manager = getManagerOrFail(res)
      if (!manager) return
      const appData = manager.getApp(appId)
      res.json({ success: true, data: flagAppDetail(appData) })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // GET /api/apps/:appId/available-skills — skills loadable by this digital human
  app.get('/api/apps/:appId/available-skills', async (req: Request, res: Response) => {
    try {
      const { appId } = req.params
      if (!appId) {
        res.status(400).json({ success: false, error: 'Missing appId' })
        return
      }
      const manager = getManagerOrFail(res)
      if (!manager) return
      const appData = manager.getApp(appId)
      if (!appData || !appData.spaceId) {
        res.json({ success: false, error: 'App not found or has no space' })
        return
      }
      res.json({ success: true, data: listAvailableSkills(appData.spaceId) })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // GET /api/spaces/:spaceId/available-skills — same disk scan, keyed by space
  // directly (space resource rail has a space, not a digital human, in hand).
  app.get('/api/spaces/:spaceId/available-skills', async (req: Request, res: Response) => {
    try {
      const { spaceId } = req.params
      if (!spaceId) {
        res.status(400).json({ success: false, error: 'Missing spaceId' })
        return
      }
      res.json({ success: true, data: listAvailableSkills(spaceId) })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // GET /api/spaces/:spaceId/effective-mcp-apps — space-scoped ∪ global MCP
  // apps, for read-only display (not one digital human's declared deps).
  app.get('/api/spaces/:spaceId/effective-mcp-apps', async (req: Request, res: Response) => {
    try {
      const { spaceId } = req.params
      if (!spaceId) {
        res.status(400).json({ success: false, error: 'Missing spaceId' })
        return
      }
      const manager = getManagerOrFail(res)
      if (!manager) return
      res.json({ success: true, data: manager.listEffectiveMcpApps(spaceId) })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // GET /api/skills/command-name — preview the identifier a skill would install
  // under. Kept off the /api/apps/:appId branch so it is not shadowed by it.
  app.get('/api/skills/command-name', async (req: Request, res: Response) => {
    const name = typeof req.query.name === 'string' ? req.query.name.trim() : ''
    res.json({ success: true, data: name ? deriveSkillCommandName(name) : '' })
  })

  // DELETE /api/apps/:appId — uninstall (soft-delete) an App
  app.delete('/api/apps/:appId', async (req: Request, res: Response) => {
    try {
      const { appId } = req.params
      if (!appId) {
        res.status(400).json({ success: false, error: 'Missing appId' })
        return
      }
      const manager = getManagerOrFail(res)
      if (!manager) return

      // Deactivate in runtime first
      const runtime = getAppRuntime()
      if (runtime) {
        await runtime.deactivate(appId).catch((err: Error) => {
          console.warn(`[HTTP] DELETE /api/apps/:appId -- runtime deactivate failed (non-fatal): ${err.message}`)
        })
      }

      const options: UninstallOptions = {}
      if (req.query.purge === 'true') options.purge = true
      await manager.uninstall(appId, { ...options, reason: 'user' })
      console.log('[HTTP] DELETE /api/apps/%s', appId)
      res.json({ success: true })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // POST /api/apps/:appId/reinstall — reinstall a previously uninstalled App
  app.post('/api/apps/:appId/reinstall', async (req: Request, res: Response) => {
    try {
      const { appId } = req.params
      if (!appId) {
        res.status(400).json({ success: false, error: 'Missing appId' })
        return
      }
      const manager = getManagerOrFail(res)
      if (!manager) return

      manager.reinstall(appId)

      // Re-activate in runtime
      const runtime = getAppRuntime()
      let activationWarning: string | undefined
      if (runtime) {
        try {
          await runtime.activate(appId)
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err)
          console.warn(`[HTTP] POST /api/apps/:appId/reinstall -- runtime activate failed: ${errMsg}`)
          activationWarning = errMsg
        }
      }

      console.log('[HTTP] POST /api/apps/%s/reinstall', appId)
      res.json({ success: true, data: { activationWarning } })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // POST /api/apps/:appId/move-space — move an App to a different space (or global)
  app.post('/api/apps/:appId/move-space', async (req: Request, res: Response) => {
    try {
      const { appId } = req.params
      if (!appId) {
        res.status(400).json({ success: false, error: 'Missing appId' })
        return
      }
      const manager = getManagerOrFail(res)
      if (!manager) return

      const { newSpaceId } = req.body as { newSpaceId?: string | null }
      if (newSpaceId !== null && (typeof newSpaceId !== 'string' || !newSpaceId)) {
        res.status(400).json({ success: false, error: 'newSpaceId must be a non-empty string or null' })
        return
      }

      const appData = manager.getApp(appId)
      if (!appData) {
        res.status(404).json({ success: false, error: `App not found: ${appId}` })
        return
      }

      if (appData.spec.type === 'automation') {
        if (!newSpaceId) throw new Error('Digital humans require a work space')
        await moveAppDefaultSpace(appId, newSpaceId)
      } else {
        await manager.moveToSpace(appId, newSpaceId ?? null)
      }

      console.log('[HTTP] POST /api/apps/%s/move-space: newSpaceId=%s', appId, newSpaceId ?? 'global')
      res.json({ success: true, data: {} })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // POST /api/apps/:appId/clear-memory — delete all memory files for an App
  app.post('/api/apps/:appId/clear-memory', async (req: Request, res: Response) => {
    try {
      const { appId } = req.params
      if (!appId) {
        res.status(400).json({ success: false, error: 'Missing appId' })
        return
      }
      const manager = getManagerOrFail(res)
      if (!manager) return

      const filesRemoved = manager.clearAppMemory(appId)
      console.log('[HTTP] POST /api/apps/%s/clear-memory: filesRemoved=%d', appId, filesRemoved)
      res.json({ success: true, data: { filesRemoved } })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // GET /api/apps/:appId/memory — memory size, last consolidation, whether one is running
  app.get('/api/apps/:appId/memory', async (req: Request, res: Response) => {
    try {
      const status = await getDigitalHumanMemoryStatus(req.params.appId)
      res.json(status ? { success: true, data: status } : { success: false, error: 'App not found' })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // POST /api/apps/:appId/memory/consolidate — consolidate now (returns once started)
  app.post('/api/apps/:appId/memory/consolidate', async (req: Request, res: Response) => {
    try {
      const result = consolidateDigitalHumanMemoryNow(req.params.appId)
      console.log('[HTTP] POST /api/apps/%s/memory/consolidate: started=%s', req.params.appId, result.started)
      res.json({ success: true, data: result })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  app.post('/api/apps/reminder-counts', (req: Request, res: Response) => {
    try {
      res.json({ success: true, data: countAppReminders(req.body?.appIds) })
    } catch (error) {
      console.error('[HTTP] Reminder counts unavailable:', error)
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // GET /api/apps/:appId/reminders — reminders the digital human set in its conversations
  app.get('/api/apps/:appId/reminders', async (req: Request, res: Response) => {
    try {
      res.json({ success: true, data: listAppReminders(req.params.appId) })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // DELETE /api/apps/:appId/reminders/:reminderId — cancel one
  app.delete('/api/apps/:appId/reminders/:reminderId', async (req: Request, res: Response) => {
    try {
      const cancelled = cancelAppReminder(req.params.appId, req.params.reminderId)
      console.log('[HTTP] DELETE /api/apps/%s/reminders/%s: cancelled=%s', req.params.appId, req.params.reminderId, cancelled)
      res.json(cancelled ? { success: true } : { success: false, error: 'Reminder not found' })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // DELETE /api/apps/:appId/permanent — permanently delete an App and all its data
  // External callers must NOT be able to bypass the built-in protection guard.
  // We deliberately do NOT forward any options from the request body — built-in
  // apps will fail with BuiltinAppProtectedError as designed.
  app.delete('/api/apps/:appId/permanent', async (req: Request, res: Response) => {
    try {
      const { appId } = req.params
      if (!appId) {
        res.status(400).json({ success: false, error: 'Missing appId' })
        return
      }
      const manager = getManagerOrFail(res)
      if (!manager) return

      await manager.deleteApp(appId)
      broadcastToAll('app:deleted', { appId })
      console.log('[HTTP] DELETE /api/apps/%s/permanent', appId)
      res.json({ success: true })
    } catch (error) {
      const err = error as Error
      // Preserve errorName so HTTP clients can route by discriminator and
      // surface a localized message for built-in protection (and other
      // discriminated errors like AppNotFoundError).
      res.json({ success: false, error: err.message, errorName: err.name })
    }
  })

  // POST /api/apps/:appId/pause — pause an App
  app.post('/api/apps/:appId/pause', async (req: Request, res: Response) => {
    try {
      const { appId } = req.params
      if (!appId) {
        res.status(400).json({ success: false, error: 'Missing appId' })
        return
      }
      const manager = getManagerOrFail(res)
      if (!manager) return
      manager.pause(appId)

      const runtime = getAppRuntime()
      if (runtime) {
        await runtime.deactivate(appId).catch((err: Error) => {
          console.warn(`[HTTP] POST /api/apps/:appId/pause -- runtime deactivate failed (non-fatal): ${err.message}`)
        })
      }

      console.log('[HTTP] POST /api/apps/%s/pause', appId)
      res.json({ success: true })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // POST /api/apps/:appId/resume — resume an App
  app.post('/api/apps/:appId/resume', async (req: Request, res: Response) => {
    try {
      const { appId } = req.params
      if (!appId) {
        res.status(400).json({ success: false, error: 'Missing appId' })
        return
      }
      const manager = getManagerOrFail(res)
      if (!manager) return
      manager.resume(appId)

      const runtime = getAppRuntime()
      if (runtime) {
        await runtime.activate(appId).catch((err: Error) => {
          console.warn(`[HTTP] POST /api/apps/:appId/resume -- runtime activate failed (non-fatal): ${err.message}`)
        })
      }

      console.log('[HTTP] POST /api/apps/%s/resume', appId)
      res.json({ success: true })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // POST /api/apps/:appId/trigger — manually trigger a run
  app.post('/api/apps/:appId/trigger', async (req: Request, res: Response) => {
    try {
      const { appId } = req.params
      if (!appId) {
        res.status(400).json({ success: false, error: 'Missing appId' })
        return
      }
      const runtime = getRuntimeOrFail(res)
      if (!runtime) return
      const result = await runtime.triggerManually(appId)
      console.log('[HTTP] POST /api/apps/%s/trigger: outcome=%s', appId, result.outcome)
      res.json({ success: true, data: result })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // GET /api/apps/:appId/activity — get activity entries
  app.get('/api/apps/:appId/activity', async (req: Request, res: Response) => {
    try {
      const { appId } = req.params
      if (!appId) {
        res.status(400).json({ success: false, error: 'Missing appId' })
        return
      }
      const runtime = getRuntimeOrFail(res)
      if (!runtime) return
      const options: ActivityQueryOptions = {}
      if (req.query.limit) options.limit = Number(req.query.limit)
      if (req.query.before) options.since = Number(req.query.before)
      if (typeof req.query.beforeId === 'string') options.beforeId = req.query.beforeId
      if (req.query.offset) options.offset = Number(req.query.offset)
      const entryTypes = ['run_complete', 'run_skipped', 'run_error', 'milestone', 'escalation', 'output']
      if (typeof req.query.type === 'string' && entryTypes.includes(req.query.type)) options.type = req.query.type as ActivityQueryOptions['type']
      if (typeof req.query.teamId === 'string') options.teamId = req.query.teamId
      if (typeof req.query.epochId === 'string') options.epochId = req.query.epochId
      const entries = runtime.getActivityEntries(appId, options)
      res.json({ success: true, data: entries })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // GET /api/apps/:appId/runs — run history, with each run's last activity summary
  app.get('/api/apps/:appId/runs', async (req: Request, res: Response) => {
    try {
      const { appId } = req.params
      if (!appId) {
        res.status(400).json({ success: false, error: 'Missing appId' })
        return
      }
      const runtime = getRuntimeOrFail(res)
      if (!runtime) return
      const options: { limit?: number; offset?: number } = {}
      if (req.query.limit) options.limit = Number(req.query.limit)
      if (req.query.offset) options.offset = Number(req.query.offset)
      const runs = runtime.getRunsForAppWithSummary(appId, options)
      res.json({ success: true, data: runs })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // GET /api/apps/:appId/run-stats — aggregate outcome/token/duration stats
  app.get('/api/apps/:appId/run-stats', async (req: Request, res: Response) => {
    try {
      const { appId } = req.params
      if (!appId) {
        res.status(400).json({ success: false, error: 'Missing appId' })
        return
      }
      const runtime = getRuntimeOrFail(res)
      if (!runtime) return
      const window = req.query.window ? Number(req.query.window) : undefined
      const stats = runtime.getRunStats(appId, window)
      res.json({ success: true, data: stats })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // POST /api/apps/:appId/escalation/:entryId/respond — respond to escalation
  app.post('/api/apps/:appId/escalation/:entryId/respond', async (req: Request, res: Response) => {
    try {
      const { appId, entryId } = req.params
      if (!appId || !entryId) {
        res.status(400).json({ success: false, error: 'Missing appId or entryId' })
        return
      }
      const runtime = getRuntimeOrFail(res)
      if (!runtime) return
      const { choice, text, answers } = req.body as EscalationAnswerPayload
      const response: EscalationResponse = {
        ts: Date.now(),
        choice,
        text,
        answers,
      }
      const entry = await runtime.respondToEscalation(appId, entryId, response)
      console.log('[HTTP] POST /api/apps/%s/escalation/%s/respond', appId, entryId)
      res.json({ success: true, data: entry })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // POST /api/apps/:appId/runs/:runId/continue — user-initiated continue for premature-stop errors
  app.post('/api/apps/:appId/runs/:runId/continue', async (req: Request, res: Response) => {
    try {
      const { appId, runId } = req.params
      if (!appId || !runId) {
        res.status(400).json({ success: false, error: 'Missing appId or runId' })
        return
      }
      const runtime = getRuntimeOrFail(res)
      if (!runtime) return
      await runtime.continueFailedRun(appId, runId)
      console.log('[HTTP] POST /api/apps/%s/runs/%s/continue', appId, runId)
      res.json({ success: true })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // POST /api/apps/:appId/runs/:runId/inject — inject user text into an active run
  app.post('/api/apps/:appId/runs/:runId/inject', async (req: Request, res: Response) => {
    try {
      const { appId, runId } = req.params
      const { text, references: rawReferences } = (req.body ?? {}) as { text?: string; references?: unknown }
      const references = parseTurnReferences(rawReferences)
      if (!references.ok) {
        res.status(400).json({ success: false, error: references.error })
        return
      }
      if (!appId || !runId || (!text && !references.references)) {
        res.status(400).json({ success: false, error: 'Missing appId, runId, or text' })
        return
      }
      const runtime = getRuntimeOrFail(res)
      if (!runtime) return
      await runtime.injectIntoRun(appId, runId, text ?? '', references.references)
      console.log('[HTTP] POST /api/apps/%s/runs/%s/inject', appId, runId)
      res.json({ success: true })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // GET /api/apps/:appId/runs/:runId/session — get session messages for "View process"
  app.get('/api/apps/:appId/runs/:runId/session', async (req: Request, res: Response) => {
    try {
      const { appId, runId } = req.params
      if (!appId || !runId) {
        res.status(400).json({ success: false, error: 'Missing appId or runId' })
        return
      }
      const manager = getManagerOrFail(res)
      if (!manager) return

      const appData = manager.getApp(appId)
      if (!appData) {
        res.status(404).json({ success: false, error: `App not found: ${appId}` })
        return
      }

      // `since` asks for only what changed after an earlier read (empty: everything, with a cursor).
      if (typeof req.query.since === 'string') {
        res.json({ success: true, data: readAppRunUpdate(appId, runId, req.query.since) })
        return
      }
      const messages = readAppRunMessages(appId, runId)
      res.json({ success: true, data: messages })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message, ...(error instanceof RunProcessClearedError ? { code: error.code } : {}) })
    }
  })

  // POST /api/apps/:appId/config — update user configuration
  app.post('/api/apps/:appId/config', async (req: Request, res: Response) => {
    try {
      const { appId } = req.params
      if (!appId) {
        res.status(400).json({ success: false, error: 'Missing appId' })
        return
      }
      const manager = getManagerOrFail(res)
      if (!manager) return
      const config = req.body as Record<string, unknown>
      manager.updateConfig(appId, config)
      console.log('[HTTP] POST /api/apps/%s/config', appId)
      res.json({ success: true })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // PATCH /api/apps/:appId/overrides — update user overrides (JSON Merge Patch semantics)
  // `null` values delete the corresponding key from the stored overrides object.
  // This mirrors the IPC `app:update-overrides` handler. The null-delete convention is
  // required because JSON serialization strips `undefined`, so the client sends `null`
  // to signal "clear this field" (e.g. reset per-app model to follow global).
  app.patch('/api/apps/:appId/overrides', async (req: Request, res: Response) => {
    try {
      const { appId } = req.params
      if (!appId) {
        res.status(400).json({ success: false, error: 'Missing appId' })
        return
      }
      const manager = getManagerOrFail(res)
      if (!manager) return
      const patch = req.body as Record<string, unknown>
      const result = await appController.updateOverrides(appId, patch)
      if (!result.success) {
        res.json(result)
        return
      }
      console.log('[HTTP] PATCH /api/apps/%s/overrides', appId)
      res.json({ success: true })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // POST /api/apps/:appId/frequency — update subscription frequency override
  app.post('/api/apps/:appId/frequency', async (req: Request, res: Response) => {
    try {
      const { appId } = req.params
      if (!appId) {
        res.status(400).json({ success: false, error: 'Missing appId' })
        return
      }
      const manager = getManagerOrFail(res)
      if (!manager) return
      const { subscriptionId, frequency } = req.body as { subscriptionId?: string; frequency?: string }
      if (!subscriptionId || !frequency) {
        res.status(400).json({ success: false, error: 'Missing subscriptionId or frequency' })
        return
      }
      manager.updateFrequency(appId, subscriptionId, frequency)
      console.log('[HTTP] POST /api/apps/%s/frequency: sub=%s', appId, subscriptionId)

      // Hot-sync scheduler job so the new frequency takes effect immediately
      const runtime = getAppRuntime()
      if (runtime) {
        runtime.syncAppSubscriptions(appId)
      }

      res.json({ success: true })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // POST /api/apps/:appId/permissions/grant — grant an app permission
  app.post('/api/apps/:appId/permissions/grant', async (req: Request, res: Response) => {
    try {
      const { appId } = req.params
      const { permission } = req.body as { permission?: string }
      if (!appId || !permission) {
        res.status(400).json({ success: false, error: 'Missing appId or permission' })
        return
      }
      const manager = getManagerOrFail(res)
      if (!manager) return
      manager.grantPermission(appId, permission)
      console.log('[HTTP] POST /api/apps/%s/permissions/grant: permission=%s', appId, permission)
      res.json({ success: true })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // POST /api/apps/:appId/upgrade-strategy — update store upgrade strategy
  app.post('/api/apps/:appId/upgrade-strategy', async (req: Request, res: Response) => {
    try {
      const { appId } = req.params
      if (!appId) {
        res.status(400).json({ success: false, error: 'Missing appId' })
        return
      }
      const manager = getManagerOrFail(res)
      if (!manager) return
      const { strategy } = req.body as { strategy?: 'auto' | 'notify' | 'manual' }
      if (!strategy) {
        res.status(400).json({ success: false, error: 'Missing strategy' })
        return
      }
      manager.setUpgradeStrategy(appId, strategy)
      console.log('[HTTP] POST /api/apps/%s/upgrade-strategy: strategy=%s', appId, strategy)
      res.json({ success: true })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // POST /api/apps/:appId/permissions/revoke — revoke an app permission
  app.post('/api/apps/:appId/permissions/revoke', async (req: Request, res: Response) => {
    try {
      const { appId } = req.params
      const { permission } = req.body as { permission?: string }
      if (!appId || !permission) {
        res.status(400).json({ success: false, error: 'Missing appId or permission' })
        return
      }
      const manager = getManagerOrFail(res)
      if (!manager) return
      manager.revokePermission(appId, permission)
      console.log('[HTTP] POST /api/apps/%s/permissions/revoke: permission=%s', appId, permission)
      res.json({ success: true })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // PATCH /api/apps/:appId/spec — update app spec (JSON Merge Patch)
  app.patch('/api/apps/:appId/spec', async (req: Request, res: Response) => {
    try {
      const { appId } = req.params
      if (!appId) {
        res.status(400).json({ success: false, error: 'Missing appId' })
        return
      }
      const manager = getManagerOrFail(res)
      if (!manager) return
      const specPatch = req.body as Record<string, unknown>
      // Guard both directions: a patch touching mcp_server/type, OR a patch
      // against an app that is already type=mcp (any field change there
      // could re-persist a malicious command).
      if (
        rejectIfRemoteMcpForbidden(
          res,
          () => patchTouchesMcp(specPatch) || isMcpAppSpec(manager.getApp(appId)?.spec),
          'PATCH /api/apps/:appId/spec',
        )
      ) return
      manager.updateSpec(appId, specPatch)

      // Hot-sync subscriptions if subscriptions changed.
      // Uses syncAppSubscriptions() instead of deactivate/activate to avoid
      // aborting any currently running execution for this app.
      if (specPatch.subscriptions) {
        const runtime = getAppRuntime()
        if (runtime) {
          runtime.syncAppSubscriptions(appId)
        }
      }

      console.log('[HTTP] PATCH /api/apps/%s/spec', appId)
      res.json({ success: true })
    } catch (error) {
      if (error instanceof McpCommandBlockedError) {
        writeMcpCommandBlockedResponse(res, error, 'PATCH /api/apps/:appId/spec')
        return
      }
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // GET /api/apps/:appId/state — get real-time AutomationAppState
  app.get('/api/apps/:appId/state', async (req: Request, res: Response) => {
    try {
      const { appId } = req.params
      if (!appId) {
        res.status(400).json({ success: false, error: 'Missing appId' })
        return
      }
      const runtime = getRuntimeOrFail(res)
      if (!runtime) return
      const state = runtime.getAppState(appId)
      res.json({ success: true, data: state })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // ── App Export / Import Routes ──────────────────────────────────────────

  // Map controller error codes to HTTP status codes
  const appErrorStatus: Record<AppErrorCode, number> = {
    NOT_INITIALIZED: 503,
    NOT_FOUND: 404,
    INVALID_YAML: 400,
    VALIDATION_FAILED: 422,
    ALREADY_INSTALLED: 409,
    MCP_COMMAND_BLOCKED: 403,
  }

  // GET /api/apps/:appId/export-spec — export app spec as YAML
  app.get('/api/apps/:appId/export-spec', async (req: Request, res: Response) => {
    try {
      const { appId } = req.params
      if (!appId) {
        res.status(400).json({ success: false, error: 'Missing appId' })
        return
      }

      const result = appController.exportSpec(appId)
      if (!result.success) {
        const status = result.code ? appErrorStatus[result.code] : 400
        res.status(status).json({ success: false, error: result.error, code: result.code })
        return
      }

      console.log('[HTTP] GET /api/apps/%s/export-spec', appId)
      res.json(result)
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // POST /api/apps/import-spec — install an app from a YAML spec string
  app.post('/api/apps/import-spec', async (req: Request, res: Response) => {
    try {
      const { spaceId, yamlContent, userConfig } = req.body as {
        spaceId?: string
        yamlContent?: string
        userConfig?: Record<string, unknown>
      }

      if (!spaceId || typeof spaceId !== 'string') {
        res.status(400).json({ success: false, error: 'Missing or invalid spaceId' })
        return
      }
      if (!yamlContent || typeof yamlContent !== 'string') {
        res.status(400).json({ success: false, error: 'Missing or invalid yamlContent' })
        return
      }

      if (
        rejectIfRemoteMcpForbidden(
          res,
          () => yamlIsMcpSpec(yamlContent),
          'POST /api/apps/import-spec',
        )
      ) return

      const result = await appController.importSpec({ spaceId, yamlContent, userConfig })
      if (!result.success) {
        const status = result.code ? appErrorStatus[result.code] : 400
        res.status(status).json({ success: false, error: result.error, code: result.code })
        return
      }

      console.log('[HTTP] POST /api/apps/import-spec: appId=%s, space=%s', result.data.appId, spaceId)
      res.json(result)
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // ── App Chat Routes ─────────────────────────────────────────────────────

  // POST /api/apps/:appId/chat/send — send a chat message to an App's AI agent
  app.post('/api/apps/:appId/chat/send', async (req: Request, res: Response) => {
    try {
      const { appId } = req.params
      if (!appId) {
        res.status(400).json({ success: false, error: 'Missing appId' })
        return
      }
      const runtime = getRuntimeOrFail(res)
      if (!runtime) return

      // Built field by field rather than spread from the body (shared with IPC):
      // the request shape carries identity (teamContext, senderIdentity,
      // relayOrigin) that decides how a turn is attributed and what it may do.
      // Everything identity-bearing is derived server-side.
      const built = toAppChatRequest(appId, req.body, appChatClientChannel(req))
      if (!built.ok) {
        res.status(built.status).json({ success: false, error: built.error })
        return
      }
      const request = built.request
      if (assistant && res.locals.selfApiAppId && request.teamContext) {
        console.warn('[HTTP] Team chat refused: digital-human caller', { appId, senderAppId: res.locals.selfApiAppId })
        res.status(403).json({
          success: false,
          code: 'halo.team.use_team_send',
          error: 'In a team conversation use team_send; otherwise use POST /api/teams/:teamId/members/:appId/team-send with the selected epochId. Do not fall back to direct chat.',
        })
        return
      }
      const conversationId = request.conversationId
      sendAppChatMessage(request).catch((error: unknown) => {
        const err = error as Error
        console.error(`[HTTP] POST /api/apps/:appId/chat/send background error:`, err.message)
      })
      // Return the resolved conversationId so the caller can read back / poll it.
      console.log('[HTTP] POST /api/apps/%s/chat/send (conversationId=%s)', appId, conversationId)
      res.json({
        success: true,
        data: { conversationId, correlationId: request.teamContext?.correlationId }
      })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  app.post('/api/apps/chat/receipts', (req: Request, res: Response) => {
    if (assistant) {
      console.warn('[HTTP] Chat receipt lookup refused: self API')
      res.sendStatus(403)
      return
    }
    const keys = req.body?.keys
    if (!Array.isArray(keys) || !keys.length || keys.length > 128 || keys.some(key =>
      typeof key?.conversationId !== 'string' || key.conversationId.length > 512 ||
      typeof key.correlationId !== 'string' || !key.correlationId || key.correlationId.length > 128)) {
      console.warn('[HTTP] Chat receipt lookup refused: invalid keys')
      res.status(400).json({ success: false, error: 'Invalid chat receipt keys' })
      return
    }
    void respondOperation(res, 'Chat receipt lookup', () => {
      const allowed = new Map<string, boolean>()
      return keys.flatMap(({ conversationId, correlationId }) => {
        if (!allowed.has(conversationId)) {
          const team = parseTeamSessionKey(conversationId)
          const target = team && resolveAppChatTarget(team.appId, conversationId)
          const valid = !!(target?.ok && target.teamContext && target.conversationId === conversationId)
          if (!valid) console.warn('[HTTP] Chat receipt lookup skipped: inaccessible team conversation')
          allowed.set(conversationId, valid)
        }
        if (!allowed.get(conversationId)) return []
        const receipt = readRemoteChatInputReceipt({ conversationId, correlationId })
        return receipt ? [receipt] : []
      })
    })
  })

  // POST /api/apps/:appId/chat/inject — the user adds a message to the turn a
  // digital human is running, or is about to run (a starting turn is waited for).
  // Native chats and locally owned team sessions accept owner additions.
  // The runtime keeps them separate from a turn with different permissions.
  app.post('/api/apps/:appId/chat/inject', async (req: Request, res: Response) => {
    try {
      const { appId } = req.params
      const { conversationId, message, references: rawReferences, images } = (req.body ?? {}) as Partial<Record<keyof AppChatInjectRequest, unknown>>
      const references = parseTurnReferences(rawReferences)
      if (!references.ok) {
        res.status(400).json({ success: false, error: references.error })
        return
      }
      const parsed = parseLiveImages(images)
      if (!parsed.ok) {
        console.warn('[HTTP] chat/inject rejected:', parsed.error)
        res.status(400).json({ success: false, error: parsed.error })
        return
      }
      if (typeof conversationId !== 'string' || typeof message !== 'string' || (!message.trim() && !references.references && !parsed.images)) {
        res.status(400).json({ success: false, error: 'Missing required fields: conversationId, message' })
        return
      }
      const target = resolveUserInjectTarget(appId, conversationId)
      if (!target.ok) {
        res.status(target.status).json({ success: false, error: target.error })
        return
      }
      const outcome = await injectIntoAppChatWhenLive(target.conversationId, message.trim(), {
        source: 'injection', ...(target.teamContext ? { metadata: { teamInputAuthor: localTeamInputAuthor() } } : {}),
      }, references.references, parsed.images, appChatClientChannel(req))
      if (outcome === 'refused') {
        res.json({ success: false, error: 'The running turn could not accept this addition. Your message has not been sent.' })
        return
      }
      console.log('[HTTP] POST /api/apps/%s/chat/inject (conversationId=%s, outcome=%s)', appId, conversationId, outcome)
      res.json({ success: true, data: appChatAdditionResult(outcome, target.conversationId) })
    } catch (error) {
      console.error('[HTTP] POST /api/apps/:appId/chat/inject failed:', error)
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // POST /api/apps/:appId/chat/withdraw — the person takes back a message still
  // waiting behind a turn that serves someone else (`afterTurn` from chat/inject).
  // `withdrawn: false` once its own turn has begun.
  app.post('/api/apps/:appId/chat/withdraw', async (req: Request, res: Response) => {
    try {
      const { appId } = req.params
      const { conversationId } = req.body ?? {}
      const selector = withdrawalTarget(req.body ?? {})
      if (typeof conversationId !== 'string' || !selector) {
        console.warn('[HTTP] Withdrawal refused: invalid conversation or message selector')
        res.status(400).json({ success: false, error: 'Missing required fields: conversationId, message' })
        return
      }
      const target = resolveUserInjectTarget(appId, conversationId)
      if (!target.ok) {
        res.status(target.status).json({ success: false, error: target.error })
        return
      }
      const withdrawn = withdrawWaitingAppChatMessage(target.conversationId, selector)
      const status = !assistant && !withdrawn && target.teamContext && typeof selector !== 'string'
        ? remoteChatInputStatus({ conversationId: target.conversationId, correlationId: selector.correlationId }) : undefined
      res.json({ success: true, data: { withdrawn, status } })
    } catch (error) {
      console.error('[HTTP] POST /api/apps/:appId/chat/withdraw failed:', error)
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // POST /api/apps/:appId/chat/stop — stop an active app chat generation
  app.post('/api/apps/:appId/chat/stop', async (req: Request, res: Response) => {
    try {
      const { appId } = req.params
      if (!appId) {
        res.status(400).json({ success: false, error: 'Missing appId' })
        return
      }
      // Stopping every session of a digital human is a much bigger act than
      // stopping the one the caller is looking at — for a team lead it cuts off
      // the run it is coordinating — so it must be asked for, never inferred
      // from an omitted field.
      const rawConvId = (req.body ?? {}).conversationId
      if (typeof rawConvId === 'string' && rawConvId) {
        const target = resolveTargetOrFail(appId, rawConvId, res)
        if (!target) return
        await stopAppChatConversation(target.conversationId)
        console.log('[HTTP] POST /api/apps/%s/chat/stop (conversationId=%s)', appId, target.conversationId)
      } else if ((req.body ?? {}).all === true) {
        await stopAppChat(appId)
        console.log('[HTTP] POST /api/apps/%s/chat/stop (conversationId=%s)', appId, '(all)')
      } else {
        res.status(400).json({
          success: false,
          error: 'Missing conversationId. Pass { "all": true } to stop every session of this app.',
        })
        return
      }
      res.json({ success: true })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // GET /api/apps/:appId/chat/status — get app chat status
  app.get('/api/apps/:appId/chat/status', async (req: Request, res: Response) => {
    try {
      const { appId } = req.params
      if (!appId) {
        res.status(400).json({ success: false, error: 'Missing appId' })
        return
      }
      // Optional conversationId narrows the check to one session; validated
      // through the same trust boundary as send. Without it, report whether ANY
      // of the app's sessions is generating.
      const rawConvId = typeof req.query.conversationId === 'string' ? req.query.conversationId : ''
      if (rawConvId) {
        const target = resolveTargetOrFail(appId, rawConvId, res)
        if (!target) return
        res.json({
          success: true,
          data: {
            isGenerating: isAppChatConversationGenerating(target.conversationId),
            conversationId: target.conversationId,
            ...(appChatTurnServesOther(target.conversationId) ? { servesOther: appChatTurnServesOther(target.conversationId) } : {}),
          }
        })
        return
      }
      res.json({
        success: true,
        data: {
          isGenerating: isAppChatGenerating(appId),
          conversationId: getAppChatConversationId(appId),
        }
      })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // GET /api/apps/:appId/chat/messages — load persisted chat messages
  app.get('/api/apps/:appId/chat/messages', async (req: Request, res: Response) => {
    try {
      const { appId } = req.params
      if (!appId) {
        res.status(400).json({ success: false, error: 'Missing appId' })
        return
      }
      const manager = getManagerOrFail(res)
      if (!manager) return
      const appData = manager.getApp(appId)
      if (!appData) {
        res.status(404).json({ success: false, error: `App not found: ${appId}` })
        return
      }
      const space = appData.spaceId ? getSpace(appData.spaceId) : null
      if (!space?.path) {
        res.json({ success: true, data: [] })
        return
      }
      // Optional conversationId loads a specific session; validated through the
      // same trust boundary as send.
      const rawConvId = req.query.conversationId
      if (typeof rawConvId === 'string' && rawConvId) {
        const target = resolveTargetOrFail(appId, rawConvId, res)
        if (!target) return
        const messages = loadChatMessagesForConversation(space.path, appId, target.conversationId)
        res.json({ success: true, data: messages, ...loadChatEngineMetadata(space.path, appId, target.conversationId) })
        return
      }
      const messages = loadAppChatMessages(space.path, appId)
      res.json({ success: true, data: messages, ...loadChatEngineMetadata(space.path, appId, getAppChatConversationId(appId)) })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // GET /api/apps/:appId/chat/transcript — one page of the transcript, newest
  // first, thought processes left out (see chat/messages/:messageId/thoughts).
  app.get('/api/apps/:appId/chat/transcript', async (req: Request, res: Response) => {
    try {
      const { appId } = req.params
      const manager = getManagerOrFail(res)
      if (!manager) return
      const appData = manager.getApp(appId)
      if (!appData) {
        res.status(404).json({ success: false, error: `App not found: ${appId}` })
        return
      }
      const space = appData.spaceId ? getSpace(appData.spaceId) : null
      if (!space?.path) {
        res.json({ success: true, data: { messages: [], hasMoreBefore: false, cursor: null, total: 0 } })
        return
      }
      const target = resolveTargetOrFail(appId, req.query.conversationId, res)
      if (!target) return
      const limit = Number(req.query.limit)
      const data = loadChatTranscriptForConversation(space.path, appId, target.conversationId, {
        before: typeof req.query.before === 'string' && req.query.before ? req.query.before : undefined,
        limit: Number.isFinite(limit) ? limit : undefined,
        through: typeof req.query.through === 'string' && req.query.through ? req.query.through : undefined,
      })
      res.json({ success: true, data })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // GET /api/apps/:appId/chat/messages/:messageId/thoughts — one message's thought process
  app.get('/api/apps/:appId/chat/messages/:messageId/thoughts', async (req: Request, res: Response) => {
    try {
      const { appId, messageId } = req.params
      const manager = getManagerOrFail(res)
      if (!manager) return
      const appData = manager.getApp(appId)
      if (!appData) {
        res.status(404).json({ success: false, error: `App not found: ${appId}` })
        return
      }
      const space = appData.spaceId ? getSpace(appData.spaceId) : null
      if (!space?.path) {
        res.json({ success: true, data: [] })
        return
      }
      const target = resolveTargetOrFail(appId, req.query.conversationId, res)
      if (!target) return
      res.json({ success: true, data: loadChatMessageThoughts(space.path, appId, target.conversationId, messageId) })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // GET /api/apps/:appId/chat/session-state — get session state for recovery
  app.get('/api/apps/:appId/chat/session-state', async (req: Request, res: Response) => {
    try {
      const { appId } = req.params
      if (!appId) {
        res.status(400).json({ success: false, error: 'Missing appId' })
        return
      }
      // Optional conversationId is validated through the same trust boundary as
      // send before reading session state.
      let conversationId: string | undefined
      const rawConvId = typeof req.query.conversationId === 'string' ? req.query.conversationId : ''
      if (rawConvId) {
        const target = resolveTargetOrFail(appId, rawConvId, res)
        if (!target) return
        conversationId = target.conversationId
      }
      const since = typeof req.query.since === 'string' ? req.query.since : undefined
      const state = getAppChatSessionState(appId, conversationId, since)
      res.json({ success: true, data: state })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // GET /api/apps/:appId/im-chat/messages — load persisted IM chat messages
  app.get('/api/apps/:appId/im-chat/messages', async (req: Request, res: Response) => {
    try {
      const { appId } = req.params
      if (!appId) {
        res.status(400).json({ success: false, error: 'Missing appId' })
        return
      }
      const spaceId = typeof req.query.spaceId === 'string' ? req.query.spaceId : ''
      if (!req.query.channel || !req.query.chatId || !spaceId) {
        res.status(400).json({ success: false, error: 'Missing required query params: channel, chatId, spaceId' })
        return
      }
      const chat = resolveImChatOrFail(req.query.channel, req.query.chatType, req.query.chatId, res)
      if (!chat) return
      const { channel, chatType, chatId } = chat
      const manager = getManagerOrFail(res)
      if (!manager) return
      const appData = manager.getApp(appId)
      if (!appData) {
        res.status(404).json({ success: false, error: 'App not found' })
        return
      }
      const space = getSpace(appData.spaceId ?? spaceId)
      if (!space?.path) {
        // No space yet means nothing was ever transcribed here, which is an
        // empty history — not a failure the caller has to handle separately.
        console.warn('[AppsHTTP] IM history space unavailable; reporting empty history', { appId, spaceId: appData.spaceId ?? spaceId })
        res.json({ success: true, data: [] })
        return
      }
      const messages = loadImChatMessages(space.path, appId, channel, chatType, chatId)
      res.json({ success: true, data: messages, ...loadChatEngineMetadata(space.path, appId, buildImSessionKey(appId, channel, chatType, chatId)) })
    } catch (error) {
      console.error('[AppsHTTP] IM history failed', { appId: req.params.appId, error })
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // POST /api/apps/:appId/chat/clear — clear native Halo chat session
  app.post('/api/apps/:appId/chat/clear', async (req: Request, res: Response) => {
    try {
      const { appId } = req.params
      if (!appId) {
        res.status(400).json({ success: false, error: 'Missing appId' })
        return
      }
      const { spaceId, conversationId } = req.body as { spaceId?: string; conversationId?: string }
      if (!spaceId) {
        res.status(400).json({ success: false, error: 'Missing spaceId in body' })
        return
      }
      // Optional conversationId clears a specific session, validated through the
      // same trust boundary as send.
      let resolvedConvId: string | undefined
      if (typeof conversationId === 'string' && conversationId) {
        const target = resolveTargetOrFail(appId, conversationId, res)
        if (!target) return
        resolvedConvId = target.conversationId
      }
      await clearAppChat(appId, spaceId, resolvedConvId)
      console.log('[HTTP] POST /api/apps/%s/chat/clear (conversationId=%s)', appId, resolvedConvId ?? '(default)')
      res.json({ success: true })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // POST /api/apps/:appId/chat/restart — restart all chat sessions for an app
  // Closes the CC subprocesses so the next message reloads the system prompt
  // and config. Conversation history is preserved via saved sessionId.
  app.post('/api/apps/:appId/chat/restart', async (req: Request, res: Response) => {
    try {
      const { appId } = req.params
      if (!appId) {
        res.status(400).json({ success: false, error: 'Missing appId' })
        return
      }
      // Manual restart: the user clicked "Restart agent", so interrupt in-flight turns.
      const result = await restartAppChat(appId, { interruptActive: true })
      console.log('[HTTP] POST /api/apps/%s/chat/restart: closed=%d', appId, result.sessionsClosed)
      res.json({ success: true, data: result })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // GET /api/apps/:appId/chats/clearable — how many conversations a clear-all would clear
  app.get('/api/apps/:appId/chats/clearable', async (req: Request, res: Response) => {
    try {
      res.json({ success: true, data: countClearableChats(req.params.appId) })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // POST /api/apps/:appId/chats/clear-all — clear every conversation as /clear clears each
  app.post('/api/apps/:appId/chats/clear-all', async (req: Request, res: Response) => {
    try {
      const result = await clearAllChats(req.params.appId)
      console.log('[HTTP] POST /api/apps/%s/chats/clear-all: cleared=%d failed=%d', req.params.appId, result.cleared, result.failed)
      res.json({ success: true, data: result })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // POST /api/apps/:appId/im-chat/clear — clear an IM session
  app.post('/api/apps/:appId/im-chat/clear', async (req: Request, res: Response) => {
    try {
      const { appId } = req.params
      if (!appId) {
        res.status(400).json({ success: false, error: 'Missing appId' })
        return
      }
      const { spaceId, channel, chatType, chatId } = req.body as {
        spaceId?: string; channel?: string; chatType?: string; chatId?: string
      }
      if (!spaceId || !channel || !chatType || !chatId) {
        res.status(400).json({ success: false, error: 'Missing required body params: spaceId, channel, chatType, chatId' })
        return
      }
      const chat = resolveImChatOrFail(channel, chatType, chatId, res)
      if (!chat) return
      await clearImSession(appId, spaceId, chat.channel, chat.chatType, chat.chatId)
      console.log('[HTTP] POST /api/apps/%s/im-chat/clear channel=%s chatId=%s', appId, chat.channel, chat.chatId)
      res.json({ success: true })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // POST /api/apps/:appId/im-chat/stop — stop an IM session's active generation
  // Aborts the current turn only; V2 session and history are preserved so the
  // next inbound message resumes context. Contrast with im-chat/clear.
  app.post('/api/apps/:appId/im-chat/stop', async (req: Request, res: Response) => {
    try {
      const { appId } = req.params
      if (!appId) {
        res.status(400).json({ success: false, error: 'Missing appId' })
        return
      }
      const { channel, chatType, chatId } = req.body as {
        channel?: string; chatType?: string; chatId?: string
      }
      if (!channel || !chatType || !chatId) {
        res.status(400).json({ success: false, error: 'Missing required body params: channel, chatType, chatId' })
        return
      }
      const chat = resolveImChatOrFail(channel, chatType, chatId, res)
      if (!chat) return
      const result = await stopImSession(appId, chat.channel, chat.chatType, chat.chatId)
      console.log('[HTTP] POST /api/apps/%s/im-chat/stop channel=%s chatId=%s stopped=%s', appId, chat.channel, chat.chatId, result.stopped)
      res.json({ success: true, data: result })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // ── Native Multi-Session Lifecycle Routes ───────────────────────────────

  // POST /api/apps/:appId/sessions/create — create a fresh native client session
  app.post('/api/apps/:appId/sessions/create', async (req: Request, res: Response) => {
    try {
      const { appId } = req.params
      if (!appId) {
        res.status(400).json({ success: false, error: 'Missing appId' })
        return
      }
      const result = await createNativeChatSession(appId)
      console.log('[HTTP] POST /api/apps/%s/sessions/create → %s', appId, result.conversationId)
      res.json({ success: true, data: result })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // POST /api/apps/:appId/sessions/fork — fork a session into a new client session
  app.post('/api/apps/:appId/sessions/fork', async (req: Request, res: Response) => {
    try {
      const { appId } = req.params
      if (!appId) {
        res.status(400).json({ success: false, error: 'Missing appId' })
        return
      }
      const { spaceId, sourceConversationId } = req.body as { spaceId?: string; sourceConversationId?: string }
      if (!spaceId || !sourceConversationId) {
        res.status(400).json({ success: false, error: 'Missing required body params: spaceId, sourceConversationId' })
        return
      }
      const result = await forkNativeChatSession(appId, spaceId, sourceConversationId)
      console.log('[HTTP] POST /api/apps/%s/sessions/fork from=%s → %s', appId, sourceConversationId, result.conversationId)
      res.json({ success: true, data: result })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // POST /api/apps/:appId/sessions/delete — delete a native local session
  app.post('/api/apps/:appId/sessions/delete', async (req: Request, res: Response) => {
    try {
      const { appId } = req.params
      if (!appId) {
        res.status(400).json({ success: false, error: 'Missing appId' })
        return
      }
      const { spaceId, conversationId } = req.body as { spaceId?: string; conversationId?: string }
      if (!spaceId || !conversationId) {
        res.status(400).json({ success: false, error: 'Missing required body params: spaceId, conversationId' })
        return
      }
      await deleteNativeChatSession(appId, spaceId, conversationId)
      console.log('[HTTP] POST /api/apps/%s/sessions/delete %s', appId, conversationId)
      res.json({ success: true })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

}
