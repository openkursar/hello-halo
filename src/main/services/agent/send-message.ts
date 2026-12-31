import { prepareConversationContinuation, resolveConversationEngine } from './engine-routing'
/**
 * Agent Module - Send Message
 *
 * Sends a user message to the CC subprocess's REPL.
 *
 * Architecture (REPL consumer model):
 *   This module is responsible ONLY for sending. Consuming the response is handled
 *   by the persistent session consumer (session-consumer.ts), which runs for the
 *   lifetime of the V2 session.
 *
 *   Flow:
 *     1. Resolve API credentials and prepare SDK options
 *     2. Get or create V2 session (starts consumer if new session)
 *     3. Add user message to conversation (assistant placeholder is NOT created here)
 *     4. v2Session.send(message) → CC emits system:init → consumer creates placeholder
 *     5. Return immediately (no await on stream processing)
 */

import { randomUUID } from 'crypto'
import { getConfig } from '../../foundation/config.service'
import { addMessage, getConversation, updateMessageById } from '../conversation.service'
import { buildCreationTimeServers, openToolset } from './toolsets/broker'
import { buildToolsetSection } from './toolsets/capability-index'
import type { ToolsetContextMode } from './toolsets/types'
import { getToolsetContextMode } from './toolsets/state'
// The toolset broker (above) supplies AI Browser / web-search / apps as
// on-demand toolsets; only the knowledge-base helpers are still called directly.
import { getKBChatContext } from '../tlon'
import { resolveConversationKnowledgeBases, resolveConversationKnowledgeBaseIds } from './knowledge-context'
import type {
  AgentRequest,
} from './types'
import {
  getHeadlessElectronPath,
  getWorkingDir,
  getApiCredentialsForSelection,
  getDbMcpServers,
  buildInstalledMcpServers,
} from './helpers'
import { emitAgentEvent, emitHumanRequest } from './events'
import {
  acquireV2Session,
  v2Sessions,
  getSessionEngineId,
  isSessionBusy,
  hasDispatchedTurn,
  updateConsumerDisplayModel,
  type V2SessionLease,
} from './session-manager'
import {
  formatCanvasContext,
  buildMessageContent,
} from './message-utils'
import { formatReferencesBlock, formatTaskBlock } from './references'
import { inputProfile, type InputSegment } from './input-profile'
import { orgConversationKey, prepareOrgReminder } from './org-context'
import { opensWithSlashCommand } from './opening-context'
import { prepareNonVisionImageFallback, OCR_TOOLSET_ID } from './image-attachments'
import { captureToolsetExecutionOptions, resolveCredentialsForSdk, buildUserSessionSdkOptions } from './sdk-config'
import { captureDelegatedModelContext, getSessionDelegatedModelContext, setSessionDelegatedModelContext } from './delegated-model'
import { resolveSpaceMemorySession, buildSpaceMemoryPreamble } from './space-memory'
import { getProjectMcpMount, type ProjectMcpConfig } from './project-mcp'
import { applyReasoningEffort, pickReasoningEffort } from './reasoning-effort'
import { createConversationSink } from './conversation-sink'
import { attachSdkUsage } from './sdk-frame-observer'
import { prepareGoalInput, setGoalForTurn } from './goal'
import { workingDirErrorDetail } from './working-dir'
import { engineErrorDetail } from './engine-error'
import { onAgentError, runPpidScanAndCleanup } from '../health'
import { analytics } from '../analytics/analytics.service'
import { AnalyticsEvents } from '../analytics/types'
import { COMMAND_ENVIRONMENT_NOT_INSTALLED_ERROR } from '../../../shared/constants/agent-errors'
import type { TranscriptMessageMetadata } from '../../../shared/types/transcript'
import { assertSpaceOperationCurrent, isSpaceUnderMaintenance, runSpaceOperation } from './space-maintenance'

// ============================================
// Send Message
// ============================================

export interface InternalSendOptions {
  inputSegments?: InputSegment[]
  onUserMessageRecorded?: (messageId: string) => void
  excludedHistoryMessageIds?: readonly string[]
}

function isCommandEnvironmentFailure(message: string, stderr: string | undefined): boolean {
  return message.includes('exited with code 1') || message.includes('process exited') ||
    message.includes('spawn ENOENT') || message.includes('ENOENT') ||
    !!stderr?.includes('bash') || !!stderr?.includes('ENOENT')
}

/**
 * Send a user message to the CC subprocess's REPL.
 *
 * Resolves credentials, ensures the V2 session exists (with a persistent
 * consumer), persists the user message, and calls v2Session.send().
 * Returns immediately — the session consumer handles the response.
 */

export async function sendMessage(
  request: AgentRequest,
  internal?: InternalSendOptions,
  requester?: 'desktop-owner',
): Promise<void> {
  return runSpaceOperation(request.spaceId, request.conversationId, async signal => {
    try {
      await sendMessageInner(request, signal, internal, requester)
    } catch (error) {
      if (signal.aborted && !hasDispatchedTurn(request.conversationId)) emitAgentEvent('agent:complete', request.spaceId, request.conversationId, { type: 'complete', duration: 0 })
      throw error
    }
  })
}

async function sendMessageInner(
  request: AgentRequest,
  maintenanceSignal: AbortSignal,
  internal?: InternalSendOptions,
  requester?: 'desktop-owner',
): Promise<void> {
  const preparingAt = Date.now()
  const {
    spaceId,
    conversationId,
    message,
    resumeSessionId,
    images,
    canvasContext,
    references,
    task
  } = request
  const resident = v2Sessions.get(conversationId)
  if (request.expectedTurnId && (resident?.inputTurnId !== request.expectedTurnId || resident.spaceId !== spaceId || hasDispatchedTurn(conversationId))) {
    console.warn(`[Agent][${conversationId}] Late addition refused: original turn stopped or replaced`)
    throw new Error('The original reply was stopped or replaced. Your message has not been sent.')
  }
  if (requester !== 'desktop-owner' && resident && getProjectMcpMount(resident.session) && hasDispatchedTurn(conversationId)) {
    console.warn(`[Agent][${conversationId}] Separate send refused while a project-tools turn owns the conversation`)
    throw new Error('This conversation is still working. Add to the current reply or send again when it finishes.')
  }
  if (!internal) emitHumanRequest(conversationId, randomUUID())
  // Validated before the message is recorded, so a refused goal leaves no trace.
  const originalConversation = getConversation(spaceId, conversationId)
  let inheritedReasoning: TranscriptMessageMetadata['reasoning']
  if (internal) {
    const messages = originalConversation?.messages ?? []
    for (let index = messages.length - 1; index >= 0; index--) {
      const previous = messages[index]
      if (previous.role === 'user' && !previous.source && previous.metadata?.inputOutcome !== 'stopped'
        && typeof previous.metadata?.reasoning?.thinkingEnabled === 'boolean') {
        inheritedReasoning = previous.metadata.reasoning
        break
      }
    }
  }
  const thinkingEnabled = request.thinkingEnabled ?? (internal ? inheritedReasoning?.thinkingEnabled ?? true : false)
  const requestedEffort = pickReasoningEffort(request.reasoningEffort, inheritedReasoning?.effort)
  const engineId = await resolveConversationEngine(originalConversation, getSessionEngineId(conversationId), isSessionBusy(conversationId))
  assertSpaceOperationCurrent(maintenanceSignal)
  const turnGoal = request.goal ? prepareGoalInput(request.goal, engineId) : null

  console.log(`[Agent] sendMessage: conv=${conversationId}${images && images.length > 0 ? `, images=${images.length}` : ''}${thinkingEnabled ? ', thinking=ON' : ''}${canvasContext?.isOpen ? `, canvas tabs=${canvasContext.tabCount}` : ''}${references?.length ? `, references=${references.length}` : ''}${task ? `, task=${task.type}/${task.variant}` : ''}`)

  // Counted here, not at the IPC handler, so every transport that reaches
  // space chat (desktop IPC and remote HTTP) goes through one call site.
  void analytics.track(AnalyticsEvents.MESSAGE_SENT, {
    source: 'agent',
    direction: 'inbound',
    spaceId,
    conversationId,
    engine: engineId,
    hasImages: Array.isArray(images) && images.length > 0,
  })

  const config = getConfig()
  // "Chat with this KB" turns (knowledgeBaseId set) target one KB directly: the
  // working dir becomes that KB's text/ dir so Read/Glob/Grep search its
  // extracted documents. Resolved up front so the working dir is correct for
  // MCP setup below too.
  const kbChatCtx = request.knowledgeBaseId ? getKBChatContext(request.knowledgeBaseId) : null
  if (request.knowledgeBaseId && !kbChatCtx) {
    console.warn(`[Agent] knowledgeBaseId ${request.knowledgeBaseId} has no chat context; falling back to space context`)
  }
  let workDir = kbChatCtx ? kbChatCtx.workDir : getWorkingDir(spaceId)
  if (request.knowledgeBaseId) {
    console.log(`[Agent] KB chat turn: knowledgeBaseId=${request.knowledgeBaseId} ctx=${kbChatCtx ? 'resolved' : 'NULL'} workDir=${workDir}`)
  }

  // Accumulate stderr for detailed error messages
  let stderrBuffer = ''
  let sessionLease: V2SessionLease | undefined

  // Add user message to conversation (with images if provided).
  // Assistant placeholder is NOT created here — it is created by the session
  // consumer when CC emits system:init (unified for user + autonomous turns).
  const messageMetadata = {
    ...(request.usageChannel === 'remote_web' && { fromClient: request.fromClient === true }),
    reasoning: { thinkingEnabled, ...(requestedEffort ? { effort: requestedEffort } : {}) },
    ...(turnGoal ? { goal: turnGoal } : {}),
    ...(references && references.length > 0 ? { references } : {}),
    ...(task ? { task } : {}),
  }
  const userMessage = addMessage(spaceId, conversationId, {
    role: 'user', content: message, images, metadata: messageMetadata,
  })
  let goalApplied = false
  let dispatchAttempted = false
  let discardUsageInput: ReturnType<typeof attachSdkUsage>
  let failureReported = false
  let failureSettlement: Promise<void> | undefined
  let failureSignal: AbortSignal | undefined

  // Resolves once the failure is in the chat; the pre-dispatch path awaits it
  // so a late error cannot land on the user's next send.
  const reportFailure = (error: unknown): Promise<void> => {
    discardUsageInput?.()
    if (failureReported || maintenanceSignal.aborted) return Promise.resolve()
    failureReported = true
    if (hasDispatchedTurn(conversationId) && !dispatchAttempted) {
      console.warn(`[Agent][${conversationId}] Send failed before dispatch while another turn owns the conversation`)
      throw error
    }
    const err = error as Error
    if (err.name === 'AbortError') {
      console.log(`[Agent][${conversationId}] Aborted by user`)
      return Promise.resolve()
    }

    console.error(`[Agent][${conversationId}] Error during send:`, error)

    if (turnGoal && !goalApplied) {
      const { goal: _goal, ...metadata } = userMessage.metadata ?? {}
      updateMessageById(spaceId, conversationId, userMessage.id, { metadata })
      console.warn(`[Agent][${conversationId}] Send failed before its goal was set; dropped the goal from the message`)
    }

    const fallbackMessage = err.message || 'Unknown error. Check logs in Settings > System > Logs.'
    if (process.platform === 'win32' && isCommandEnvironmentFailure(fallbackMessage, stderrBuffer)) {
      // Loaded on demand: git-bash (and its installer) stays out of the first startup phase.
      if (isSpaceUnderMaintenance(spaceId)) return Promise.resolve()
      return failureSettlement = runSpaceOperation(spaceId, conversationId, async signal => {
        failureSignal = signal
        await import('../git-bash')
        .then(({ detectGitBash }) => detectGitBash().found ? fallbackMessage : COMMAND_ENVIRONMENT_NOT_INSTALLED_ERROR)
        .catch(e => {
          console.error(`[Agent][${conversationId}] Git Bash check after failed send failed:`, e)
          return fallbackMessage
        })
        .then(message => deliverFailure(error, message))
        .catch(e => console.error(`[Agent][${conversationId}] Failed to report send failure:`, e))
      }).catch(e => console.error(`[Agent][${conversationId}] Failure settlement was cancelled:`, e))
    }
    deliverFailure(error, fallbackMessage)
    return Promise.resolve()
  }

  const deliverFailure = (error: unknown, detectedMessage: string): void => {
    if (maintenanceSignal.aborted || failureSignal?.aborted || isSpaceUnderMaintenance(spaceId)) return
    const err = error as Error
    let errorMessage = detectedMessage
    if (stderrBuffer && errorMessage !== COMMAND_ENVIRONMENT_NOT_INSTALLED_ERROR) {
      const mcpErrorMatch = stderrBuffer.match(/Error: Invalid MCP configuration:[\s\S]*?(?=\n\s*at |$)/m)
      const genericErrorMatch = stderrBuffer.match(/Error: [\s\S]*?(?=\n\s*at |$)/m)
      if (mcpErrorMatch) errorMessage = mcpErrorMatch[0].trim()
      else if (genericErrorMatch) errorMessage = genericErrorMatch[0].trim()
    }

    analytics.trackErrorSurface('agent-send', err)

    emitAgentEvent('agent:error', spaceId, conversationId, { type: 'error', error: errorMessage, ...workingDirErrorDetail(error, spaceId), ...engineErrorDetail(error) })
    try {
      addMessage(spaceId, conversationId, {
        role: 'assistant', content: '', error: errorMessage, toolCalls: [],
      })
    } finally {
      emitAgentEvent('agent:complete', spaceId, conversationId, { type: 'complete', duration: 0 })
    }

    onAgentError(conversationId, errorMessage)
    void runPpidScanAndCleanup().catch(e => {
      console.error('[Agent] PPID scan after error failed:', e)
    })
  }

  try {
    internal?.onUserMessageRecorded?.(userMessage.id)
    // Load the conversation first: it carries both the resume sessionId and the
    // per-conversation model pin used to resolve credentials.
    const conversation = getConversation(spaceId, conversationId)
    if (!conversation) throw new Error('Conversation not found')
    const continuation = await prepareConversationContinuation(spaceId, conversationId, conversation, engineId, {
      beforeMessageId: userMessage.id, legacySessionId: resumeSessionId,
      excludedHistoryMessageIds: internal?.excludedHistoryMessageIds,
    })
    assertSpaceOperationCurrent(maintenanceSignal)
    const sessionId = continuation.resumeSessionId

    // The conversation's pinned account, or the global selection when it has
    // no pin or the pinned account was removed.
    const credentials = await getApiCredentialsForSelection(conversation)
    console.log(`[Agent] sendMessage using: ${credentials.provider}, model: ${credentials.model}`)
    console.log(`[Agent] turn_start conv=${conversationId} model=${credentials.model} ts=${Date.now()}`)

    // The conversation's own level wins over one the send carries (API callers).
    const pickedEffort = pickReasoningEffort(conversation?.reasoningEffort, requestedEffort)
    const resolvedCredentials = await resolveCredentialsForSdk(credentials, pickedEffort, engineId)
    assertSpaceOperationCurrent(maintenanceSignal)
    const electronPath = getHeadlessElectronPath()

    // Non-vision models can't receive image blocks: persist images to files and
    // inject their paths for the ocr_image tool instead. Runs before session
    // creation — the OCR auto-open below schedules a rebuild that must be
    // seeded into this turn's session.
    const toolsetScope = { spaceId, conversationId, workDir }
    const imageFallback = prepareNonVisionImageFallback({
      scope: toolsetScope,
      credentials,
      images
    })
    if (imageFallback && (engineId !== 'halo' || getToolsetContextMode(conversationId) === 'manual')) {
      const opened = openToolset(toolsetScope, OCR_TOOLSET_ID, 'system')
      if (!opened.ok) {
        // Non-fatal: the paths are still injected; the model can request_toolset.
        console.warn(`[Agent][${conversationId}] Failed to auto-open OCR toolset: ${opened.error}`)
      }
    }

    // Creation-time MCP servers: external process-based servers (user-installed
    // apps) plus the complete in-process set (always-on web-search / halo-apps,
    // broker meta tools, and currently-enabled toolsets). Assembled lazily by
    // getOrCreateV2Session only when a session is actually created — in-process
    // instances bind to one session, so instantiating them before the
    // reuse/rebuild decision would hand a rebuilt session dead instances.
    const buildMcpServers = (toolContextMode?: ToolsetContextMode, projectMcp?: ProjectMcpConfig): Record<string, unknown> | null => {
      const dbMcpServers = projectMcp ? buildInstalledMcpServers(projectMcp.installed) : getDbMcpServers(spaceId)
      const record: Record<string, unknown> = dbMcpServers ? { ...dbMcpServers } : {}
      Object.assign(record, buildCreationTimeServers({
        spaceId, conversationId, workDir, toolContextMode,
        executionOptions: () => captureToolsetExecutionOptions(sdkOptions, engineId, record),
        modelContext: credentials.sourceId ? () => getSessionDelegatedModelContext(v2Sessions.get(conversationId)?.session) ?? captureDelegatedModelContext(
          { modelSourceId: credentials.sourceId!, modelId: credentials.model }, engineId, sdkOptions, undefined, credentials.capabilities) : undefined,
        requiredToolsets: imageFallback ? [OCR_TOOLSET_ID] : undefined,
        modelSelection: credentials.sourceId
          ? { modelSourceId: credentials.sourceId, modelId: credentials.model }
          : undefined,
      }, record))
      return Object.keys(record).length > 0 ? record : null
    }

    // Knowledge context for the session. A KB-chat turn targets just its KB; a
    // normal turn uses the conversation's own knowledge set — snapshotted at
    // creation from the space's bindings plus the default KB
    // (conversation.service), then user-editable per conversation. Must match
    // ensureSessionWarm exactly so a warmed session isn't reused without the
    // Knowledge section on the first turn. Ids are resolved cheaply for the
    // per-message fingerprint; the index.md reads happen only if a session is
    // actually created (resolveKnowledgeBases, invoked by getOrCreateV2Session).
    const resolvedKbIds = kbChatCtx
      ? [kbChatCtx.reference.id]
      : resolveConversationKnowledgeBaseIds(conversation)
    const resolveKnowledgeBases = () => kbChatCtx
      ? [kbChatCtx.reference]
      : resolveConversationKnowledgeBases(conversation)

    // Space memory — not for a KB-chat turn, which works on one KB's documents.
    const spaceMemory = kbChatCtx ? null : resolveSpaceMemorySession(spaceId, conversationId)

    const desktopProjectTools = engineId === 'halo' && requester === 'desktop-owner' && !internal && !task && !request.knowledgeBaseId

    const sdkOptions = await buildUserSessionSdkOptions({
      engineId,
      // Same switch that loads the halo_api_ref tool: a session without the
      // manual has no way to discover the API, so the credentials would only
      // widen what an injected instruction can reach.
      selfApiAccess: true,
      organizationAccess: true,
      credentials: resolvedCredentials,
      workDir,
      electronPath,
      spaceId,
      conversationId,
      stderrHandler: (data: string) => {
        console.error(`[Agent][${conversationId}] CLI stderr:`, data)
        stderrBuffer += data
      },
      toolsetIndex: engineId === 'halo' ? '' : buildToolsetSection(spaceId, conversationId),
      memoryInstructions: spaceMemory?.instructions,
      memoryGuard: spaceMemory?.guard,
    })

    assertSpaceOperationCurrent(maintenanceSignal)
    if (engineId === 'halo' && !internal && !task) sdkOptions.pluginSkillConversationId = conversationId
    sdkOptions.strictNativeResume = continuation.strictNativeResume
    if (continuation.engineHandoffContent) sdkOptions.engineHandoffContent = continuation.engineHandoffContent

    const thinkingBudget = applyReasoningEffort(
      sdkOptions, thinkingEnabled, resolvedCredentials.capabilities, pickedEffort
    )

    assertSpaceOperationCurrent(maintenanceSignal)
    const t0 = Date.now()
    console.log(`[Agent][${conversationId}] Getting or creating V2 session...`)

    // The lease protects asynchronous preparation before the consumer sees a turn.
    sessionLease = await acquireV2Session(
      spaceId, conversationId, sdkOptions, sessionId, workDir,
      {
        displayModel: resolvedCredentials.displayModel,
        contextWindow: resolvedCredentials.capabilities?.contextWindow,
        sink: createConversationSink(spaceId, conversationId, continuation.engineState),
      },
      resolvedKbIds,
      buildMcpServers,
      resolveKnowledgeBases,
      {
        maintenanceSignal,
        desktopProjectTools: desktopProjectTools || undefined,
        creationContext: spaceMemory?.contextKey,
        toolsetInstructions: (mode: ToolsetContextMode) => engineId === 'halo' ? buildToolsetSection(spaceId, conversationId, mode) : '',
        recoverNativeSession: sessionId ? async () => (await prepareConversationContinuation(
          spaceId, conversationId, conversation, engineId, {
            beforeMessageId: userMessage.id, forceHandoff: true,
            excludedHistoryMessageIds: internal?.excludedHistoryMessageIds,
          }
        )).engineHandoffContent ?? '' : undefined,
      },
      reportFailure
    )

    assertSpaceOperationCurrent(maintenanceSignal)
    const v2Session = sessionLease.session

    // Ensure consumer's displayModel is up-to-date.
    // When the session is reused (no rebuild), the consumer retains the old displayModel.
    // This keeps thought parsing ("Connected | Model: X") in sync after model switches.
    updateConsumerDisplayModel(
      conversationId, resolvedCredentials.displayModel, resolvedCredentials.capabilities?.contextWindow
    )

    // Dynamic runtime parameter adjustment. Model is intentionally NOT set
    // here: model changes rebuild the session via credentialsFingerprint, and
    // the CLI's set_model handler injects "/model" replay messages into the
    // transcript on every call, polluting context and surfacing in the chat UI.
    try {
      if (v2Session.setMaxThinkingTokens) {
        await v2Session.setMaxThinkingTokens(thinkingBudget)
      }
      if (credentials.sourceId) setSessionDelegatedModelContext(v2Session, captureDelegatedModelContext(
        { modelSourceId: credentials.sourceId, modelId: credentials.model }, engineId, sdkOptions, undefined, credentials.capabilities))
    } catch (e) {
      console.error(`[Agent][${conversationId}] Failed to set dynamic params:`, e)
    }
    console.log(`[Agent][${conversationId}] ⏱️ V2 session ready: ${Date.now() - t0}ms`)

    if (!sessionLease.isCurrent) throw new Error('The acquired session is no longer available')

    if (turnGoal) {
      await setGoalForTurn(spaceId, conversationId, v2Session, turnGoal, Boolean(sessionId))
      goalApplied = true
    }

    // Prepare message content (canvas context prefix + multi-modal images).
    // With the non-vision fallback active, image blocks are replaced by the
    // injected attachment-paths block.
    const canvasPrefix = engineId === 'halo' && opensWithSlashCommand(message) ? '' : formatCanvasContext(canvasContext)
    // The space's memory opens a new conversation only: a resumed one carries
    // it forward in its own transcript.
    const attachments = formatReferencesBlock(references, workDir)
    const instructions = formatTaskBlock(task, request.taskInstructions)
    const orgReminder = prepareOrgReminder(orgConversationKey(spaceId, conversationId), message, true)
    const turnMessage = canvasPrefix + orgReminder.context + attachments + instructions + (imageFallback?.contextBlock ?? '') + message
    const memoryPreamble = spaceMemory && !sessionId && !opensWithSlashCommand(turnMessage)
      ? await buildSpaceMemoryPreamble(spaceMemory.layout, conversationId)
      : ''
    assertSpaceOperationCurrent(maintenanceSignal)
    const profile = inputProfile(engineId)
    profile?.add('memory', memoryPreamble)
    profile?.add('canvas', canvasPrefix)
    profile?.add('environment', orgReminder.context)
    profile?.add('attachment', attachments)
    profile?.add('instructions', instructions)
    profile?.add('attachment', imageFallback?.contextBlock ?? '')
    if (internal?.inputSegments) profile?.append(message, internal.inputSegments)
    else profile?.add(internal ? 'collaboration' : 'user', message)
    const messageWithContext = memoryPreamble + turnMessage
    const messageContent = buildMessageContent(messageWithContext, imageFallback ? undefined : images)
    const ranges = typeof messageContent === 'string' || messageContent[0]?.type === 'text' ? profile?.result(messageWithContext) : undefined

    discardUsageInput = attachSdkUsage(v2Session, {
      context: { workKind: 'space_chat', feature: kbChatCtx ? 'knowledge_ask' : task ? 'code_review' : undefined,
        trigger: internal ? 'conversation_send' : 'user_message', initiator: internal ? 'ai' : 'owner', channel: request.usageChannel ?? 'internal',
        conversationId, workspace: { key: spaceId } },
      preparingAt,
      provenance: sessionId ? 'resumed' : 'new',
    })
    // Dispatch transfers lease protection to awaiting-init before releasing it.
    dispatchAttempted = true
    const payload = typeof messageContent === 'string' ? messageContent : { type: 'user', message: { role: 'user', content: messageContent } }
    if (ranges) await sessionLease.send(payload, reportFailure, images, ranges)
    else await sessionLease.send(payload, reportFailure, images)
    orgReminder.delivered()

    console.log(`[Agent][${conversationId}] Message sent to REPL (${typeof messageContent === 'string' ? messageContent.length : 'multi-modal'} chars). Consumer handles response.`)

  } catch (error: unknown) {
    discardUsageInput?.()
    if (maintenanceSignal.aborted) {
      if (!dispatchAttempted && !hasDispatchedTurn(conversationId)) emitAgentEvent('agent:complete', spaceId, conversationId, { type: 'complete', duration: 0 })
    } else if (!dispatchAttempted) {
      if (!sessionLease || sessionLease.isCurrent) {
        await reportFailure(error)
      } else {
        console.warn(`[Agent][${conversationId}] Discarded retired session's preparation failure`)
      }
      sessionLease?.close()
    }
    if (dispatchAttempted && !failureReported) throw error
  } finally {
    sessionLease?.release()
    await failureSettlement
  }
}
