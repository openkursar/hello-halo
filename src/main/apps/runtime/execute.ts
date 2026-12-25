/**
 * apps/runtime -- Run Execution Engine
 *
 * Core logic for executing a single automation App run.
 * Creates an independent V2 session, injects the App's prompt + MCP tools,
 * processes the stream, and records results to the Activity Store.
 *
 * Design decisions (see DESIGN.md):
 * - Own SDK sessions (no sendMessage modification)
 * - Stateless runs (no cross-run session persistence)
 * - Escalation as run boundary
 * - Stream processing: collect final result only
 */

import { join } from 'path'
import { tmpdir } from 'os'
import { randomUUID } from 'crypto'
import { getAppManager, type InstalledApp } from '../manager'
import { missingConnections, resolveExecutionEnvironment, validateExecutionEnvironment, validateEnvironmentConnections } from './execution-environment'
import { resolvePermission, type ExecutionEnvironment } from '../../../shared/apps/app-types'
import { isModelResponseIntegrityError } from '../../../shared/constants/model-response-integrity'
import { prepareWorkspaceNotice } from './workspace-notice'
import { opensWithSlashCommand } from '../../services/agent/opening-context'
import { resolveMemoryLayout, type MemoryService, type MemoryCallerScope } from '../../platform/memory'
import type { ActivityStore } from './store'
import type {
  TriggerContext,
  AppRunResult,
  RunFinishedEvent,
  RunStatus,
  ActivityEntry,
} from './types'
import { MissingConnectionsError, RunExecutionError } from './errors'
import { buildAppSystemPrompt, buildInitialMessage, buildEscalationResumeMessage } from './prompt'
import { buildDisabledCapabilitiesGuidance, buildUnconfiguredCapabilitiesGuidance } from './prompt/capabilities'
import { resolveNotifyAvailability } from './notify-availability'
import { mergeConfigWithDefaults } from './config-defaults'
import { createReportToolServer } from './report-tool'
import type { ReportToolContext } from './report-tool'
import { TurnCutPoint } from './escalation-cut'
import { createNotifyToolServer } from './notify-tool'
import { FileExportGate } from './file-export-gate'
import { getImSessionRegistry } from './im-session-registry'
import { autoSyncRunResult } from './im-auto-sync'
import { getApiCredentialsForSelection, getHeadlessElectronPath, getMcpServersForRequires } from '../../services/agent/helpers'
import {
  formatReferencesBlock,
  acquireV2Session,
  createSessionState,
  registerActiveSession,
  unregisterActiveSession,
  explainEngineError,
  createSession,
  openAgentExecution,
  captureToolsetExecutionOptions,
  captureDelegatedModelContext,
  getEngineCapabilities,
  resolveCredentialsForSdk,
  buildUserSessionSdkOptions,
  toEngineSystemPrompt,
  waitForSessionCleanup,
  orgConversationKey,
  prepareOrgReminder,
  markMcpServerSettings,
  type AgentExecution,
  type V2SessionLease,
} from '../../services/agent'
import { applyReasoningEffort, pickReasoningEffort } from '../../services/agent/reasoning-effort'
import { admitTransientSession } from './session-budget'
import { createAIBrowserMcpServer, createScopedBrowserContext } from '../../services/ai-browser'
import { createTerminalMcpServer, getGlobalTerminalContext, isTerminalAvailable } from '../../services/ai-terminal'
import { createOcrMcpServer } from '../../services/ocr'
import { createApiRefMcpServer } from '../../services/api-ref'
import { buildBaseToolset } from '../../services/agent/toolsets/base'
import { buildImageTools } from '../../services/agent/image-tools'
import { IMAGE_SERVER_ID } from '../../../shared/apps/builtin-mcp'
import { createEmailMcpServer } from '../../services/email-mcp'
import { calendarOffered, listMailAccounts, mailAccountSource, organizationMailboxSignIn } from './mail-accounts'
import { createConversationCollabMcpServer, resolveConversationCollab } from './conversation-collab'
import { withheldWebSearch, withholdWebSearchBuiltins } from './web-search-switch'
import { buildRunSenderKey } from '../../../shared/apps/im-keys'
import { closeRunSender, openRunSender } from './run-conversation-source'
import { attachSdkUsage, captureSdkUsageReply, finishSdkUsage } from '../../services/agent'
import { trackUsageReply } from './usage-reply'
import type { UsageAttach } from '../../services/usage'
import { runResultFailed, type RunUsageObserver, type RunUsageResult } from '../../../shared/apps/run-usage'
import { getConfig, resolveClaudeConfigDir } from '../../foundation/config.service'
import { openSessionWriter, loadChatEngineState, saveChatEngineBinding, saveChatEngineRouting, type SessionWriter } from './session-store'
import { prepareAppEngineSession, resolveAppSessionEngine } from './engine-selection'
import {
  prepareMemoryForTurn,
  finalizeMemoryAfterTurn,
  memoryPromptOptions,
  loadSpaceTopicsForTurn,
  appMemoryGuard,
  appMemorySettings,
} from './turn/memory-lifecycle'
import { appConsolidationInputs } from './memory-control'
import { registerActiveRun, unregisterActiveRun, notifyActiveRunReady, type RunSupplement } from './active-runs'
import { describeSelfInstance, formatInstanceTag } from './live-instances'
import { renderTriggerContext } from './event-input'
import type { EngineId } from '../../../shared/types/engine'

// ============================================
// Types
// ============================================

/** Options for executing a single run */
export interface ExecuteRunOptions {
  /** The installed App to execute */
  app: InstalledApp
  /** What triggered this run */
  trigger: TriggerContext
  queuedAt?: number
  /** Activity store for recording results */
  store: ActivityStore
  /** Memory service for AI memory tools and prompt instructions */
  memory: MemoryService
  /** Abort signal for cancellation */
  abortSignal?: AbortSignal
  /** Insert an activity entry and broadcast it to renderer + remote clients */
  emitEntry?: (entry: ActivityEntry) => void
  /**
   * Existing run ID to reopen (user-initiated continue).
   *
   * When provided, `executeRun` skips `store.insertRun()` and reuses this run
   * record instead of creating a new one. Used by `continueFailedRun` so the
   * Activity Thread entry updates in-place (error → running → completed) rather
   * than spawning a second timeline entry.
   */
  existingRunId?: string
  /** Existing session key matching the run record (required when existingRunId is set). */
  existingSessionKey?: string
  /** Original inputs retained as separate transcript rows when one turn receives a batch. */
  recordedInputs?: RunSupplement[]
  /** Accepted additions still pending when a safety cut closes the engine remain unprocessed. */
  onPendingInputAbandoned?: () => void
  observeUsage?: RunUsageObserver
  usageStopReason?: (runId: string) => 'user_stop' | 'controller_stop' | 'shutdown' | undefined
  /** Retain failed writer cleanup so workspace maintenance can retry it before moving files. */
  onCleanupFailure?: (cleanup: () => Promise<void>) => void
  /**
   * Fired exactly once, after the run record is inserted/reopened and before
   * the AI session is built. Used by the runtime service to dispatch the
   * `onRunStarted` lifecycle event with the authoritative runId. Errors in
   * the callback are swallowed by the caller — must never throw.
   */
  onRunStarted?: (info: {
    runId: string
    sessionKey: string
    startedAt: number
    isResuming: boolean
  }) => void
}

/** Internal result from stream processing */
interface StreamResult {
  /** Final text content from the AI */
  finalText: string
  /** Accepted input can produce more results in the same submission. The first replay stop wins. */
  engineError?: { detail?: string; blocksAutoContinue: boolean }
  /** Whether a report was saved after the last input the run accepted */
  reportToolCalled: boolean
  /** V2 session ID captured from the system init message (for escalation recovery) */
  sessionId?: string
}

// ============================================
// Constants
// ============================================

/**
 * Max auto-continue attempts when AI ends without calling report_to_user.
 *
 * LLM premature termination is almost always a backend issue (context pressure,
 * transient API behaviour), not a failure to understand the task. A higher limit
 * gives the model more chances to recover without human intervention.
 */
const MAX_AUTO_CONTINUES = 10

/**
 * Message appended to every automatic retry.
 *
 * Prepended with "Continue. " on each auto-retry cycle so the full message reads:
 *   "Continue. You ended your response without calling report_to_user. ..."
 *
 * User-initiated continues send only "Continue." (no suffix) to keep the signal
 * clean and avoid over-constraining the model.
 */
const AUTO_CONTINUE_MESSAGE =
  'You ended your response without calling report_to_user. ' +
  'Every execution MUST end with a report_to_user call. ' +
  'If your task is complete, call report_to_user now with a summary of what you did. ' +
  'If your task is not complete, continue working and call report_to_user when finished.'

/** Full auto-retry prompt: short directive + reminder */
const AUTO_CONTINUE_FULL = `Continue. ${AUTO_CONTINUE_MESSAGE}`

/** User-initiated continue: minimal prompt to avoid over-constraining the model */
const USER_CONTINUE_MESSAGE = 'Continue.'

/** Session key prefix for automation runs */
const SESSION_KEY_PREFIX = 'app-run'

// ============================================
// Core Execution
// ============================================

/**
 * Execute a single automation App run.
 *
 * Lifecycle:
 * 1. Generate run ID and session key
 * 2. Record run start in Activity Store
 * 3. Build system prompt (base + app + memory + reporting)
 * 4. Create V2 session with MCP tools (memory + report_to_user)
 * 5. Send initial message with trigger context
 * 6. Process stream, collecting results
 * 7. Record run completion
 * 8. Close session
 *
 * @param options - Execution options
 * @returns Run result including outcome, timing, and token usage
 * @throws RunExecutionError on unrecoverable failure
 */
export async function executeRun(options: ExecuteRunOptions): Promise<AppRunResult & { recordedStatus: RunFinishedEvent['status'] }> {
  const { trigger, store, memory, abortSignal, emitEntry, existingRunId, existingSessionKey, onRunStarted } = options
  let app = options.app

  // Guard: executeRun is only valid for automation apps.
  // This narrows app.spec to AutomationSpec for the rest of the function.
  if (app.spec.type !== 'automation') {
    throw new RunExecutionError('unknown', 'unknown', `executeRun called for non-automation app type: ${app.spec.type}`)
  }
  const appSpec = app.spec

  // For continue_followup and escalation_followup (with existingRunId), reuse the
  // existing run record. For all other triggers, generate a new run ID and insert fresh.
  const isResuming = trigger.type === 'continue_followup' ||
    (trigger.type === 'escalation_followup' && !!existingRunId)
  const runId = existingRunId ?? randomUUID()
  const sessionKey = existingSessionKey ?? `${SESSION_KEY_PREFIX}-${runId.slice(0, 8)}`
  const startedAt = Date.now()

  const manager = getAppManager()
  if (!manager) throw new RunExecutionError(app.id, runId, 'App manager is unavailable')
  const originalRun = existingRunId ? store.getRun(existingRunId) : undefined
  let selectedEnvironment: ExecutionEnvironment | undefined
  let environmentFailure: unknown
  try {
    const current = manager.getApp(app.id) ?? app
    selectedEnvironment = originalRun?.environment
      ? validateExecutionEnvironment(originalRun.environment, {
        app: current, manager,
        onRecovered: recovered => store.replaceRunEnvironment(runId, recovered),
      })
      : resolveExecutionEnvironment(current, manager)
    if (existingRunId) store.replaceRunEnvironment(existingRunId, selectedEnvironment)
    app = { ...current, spaceId: selectedEnvironment.spaceId }
  } catch (error) {
    environmentFailure = error
  }

  const runTag = runId.slice(0, 8)
  const selfInstance = describeSelfInstance({
    runId,
    triggerType: originalRun?.triggerType ?? trigger.type,
  })
  const selfTag = formatInstanceTag(selfInstance)
  console.log(
    `[Runtime][${runTag}] ▶ Starting run: app=${app.id}, trigger=${trigger.type}, ` +
    `appName="${app.spec.name}", spaceId=${app.spaceId}` +
    (isResuming ? ` (resuming existing run)` : '')
  )

  // Record run start — skip for resuming runs since the run was already
  // reopened (error/waiting_user → running) by the caller before calling executeRun.
  if (!isResuming) {
    store.insertRun({
      runId,
      appId: app.id,
      sessionKey,
      status: 'running',
      triggerType: trigger.type,
      triggerData: trigger.eventPayload ?? (trigger.escalation ? { escalation: trigger.escalation } : undefined),
      startedAt,
      environment: selectedEnvironment,
    })
  }

  const usageTrigger = trigger.usageEvent?.trigger ?? trigger.type
  const executionId = options.observeUsage ? randomUUID() : undefined
  let settleUsage: ReturnType<RunUsageObserver> = undefined
  if (executionId) {
    try {
      settleUsage = options.observeUsage?.({ kind: 'execution_admitted', runId, executionId, resumed: isResuming,
        appId: app.id, appName: app.spec.name, workspaceId: app.spaceId ?? undefined, trigger: usageTrigger, at: options.queuedAt ?? startedAt })
    } catch {
      console.warn('[Runtime] Run admission usage was dropped', { runId })
    }
  }

  // Emit run-started lifecycle hook. Fires after the DB row exists and before
  // the AI session is built, so subscribers see "running" runs in real time.
  // Callback errors are isolated in the caller — this site never throws.
  if (onRunStarted) {
    try {
      onRunStarted({ runId, sessionKey, startedAt, isResuming })
    } catch (err) {
      console.warn(`[Runtime][${runTag}] onRunStarted callback threw:`, err)
    }
  }

  // Track escalation from report_to_user callback
  let escalationEntryId: string | undefined
  const escalationEntryIds = new Set<string>()

  // Session reference for cleanup
  let session: any = null
  let sessionLease: V2SessionLease | undefined
  let managedSessionActive = false
  let execution: AgentExecution | undefined
  // Closed once, through its lease when it has one: by a stop the engine did
  // not answer in time, or when the run ends.
  let sessionClosed = false
  let sentToEngine = false
  let engineEnding: 'failed' | 'interrupted' | undefined
  const abortController = new AbortController()
  const usageStopReason = () => abortController.signal.reason === 'question_delivered' ? 'internal_stop'
    : options.usageStopReason?.(runId) ?? (abortSignal?.aborted ? 'controller_stop' : undefined)
  function finishUsage(status: RunStatus, at: number, missingConnections = false): void {
    if (!settleUsage) return
    try {
      const stopped = usageStopReason()
      const endedBy = stopped === 'internal_stop' ? stopped : engineEnding === 'failed' ? 'error' : stopped ?? (engineEnding === 'interrupted' ? 'internal_stop'
        : status === 'error' ? 'error' : status === 'waiting_user' ? 'internal_stop' : 'completed')
      const result: RunUsageResult = { at, endedBy, outcome: !sentToEngine ? 'never_ran' : endedBy === 'error' ? 'failed'
        : stopped === 'internal_stop' ? (status === 'waiting_user' ? 'awaiting' : 'succeeded')
        : stopped === 'shutdown' ? 'unknown' : stopped ? 'cancelled' : status === 'waiting_user' ? 'awaiting'
        : engineEnding === 'interrupted' ? 'unknown' : 'succeeded' }
      if (!sentToEngine) result.reasonCode = stopped ? 'stopped_before_send' : missingConnections ? 'missing_connections' : 'setup_failed'
      finishSdkUsage(session, result)
      settleUsage(result)
      settleUsage = undefined
    } catch {
      console.warn('[Runtime] Run completion usage was dropped', { runId })
    }
  }
  let sessionPid: number | null | undefined
  const closeSession = (): void => {
    if (sessionClosed) return
    sessionPid ??= session.pid
    if (sessionLease) sessionLease.close()
    else session.close()
    sessionClosed = true
  }

  // Sender key while the run can message other conversations (opened in try, closed in finally)
  let runSenderKey: string | undefined

  // Scoped browser context for this run (created in try, cleaned up in finally)
  let scopedBrowserCtx: ReturnType<typeof createScopedBrowserContext> | undefined

  // ── Build memory scope (before try so it's available in catch) ─────
  const memoryScope: MemoryCallerScope | undefined = selectedEnvironment ? {
    type: 'app',
    spaceId: selectedEnvironment.spaceId!,
    spacePath: selectedEnvironment.spacePath,
    appId: app.id,
    appDataPath: selectedEnvironment.memoryDir,
  } : undefined

  try {
    if (environmentFailure) throw environmentFailure
    if (!selectedEnvironment || !memoryScope) throw new Error('The digital human workspace is unavailable')
    const environment = selectedEnvironment
    if ((trigger.type === 'continue_followup' || trigger.type === 'escalation_followup') &&
      (!existingRunId || !existingSessionKey || !(trigger.continue?.sessionId || trigger.escalation?.sessionId))) {
      throw new Error('The original execution context is unavailable; no replacement task was started')
    }
    validateExecutionEnvironment(environment)
    if (validateEnvironmentConnections(environment, app, manager).changed) {
      store.replaceRunEnvironment(runId, environment)
    }
    // Checked before anything reaches a model: a run short of a connection it
    // declares does not start, and the timeline says what to install or enable.
    const unusable = missingConnections(app, manager, app.spaceId!)
    if (unusable.length > 0) throw new MissingConnectionsError(unusable)
    // ── 1. Resolve credentials and working directory ─────
    //    (needed early: workDir feeds into system prompt,
    //     modelInfo feeds into base prompt's model display)
    const config = getConfig()
    let engineState = loadChatEngineState(environment.spacePath, app.id, runId)
    const legacySessionId = trigger.escalation?.sessionId ?? trigger.continue?.sessionId
    const engineId = await resolveAppSessionEngine({
      engineId: app.userOverrides?.engineId,
      conversationId: sessionKey,
      binding: engineState.binding,
      routingEngine: engineState.routingEngine,
      legacySessionId: engineState.sessionId ?? legacySessionId,
    })
    engineState = saveChatEngineRouting(environment.spacePath, app.id, runId, engineId, engineState)
    // Its own account and model, or the global selection when it has none or
    // its account was removed.
    const credentials = await getApiCredentialsForSelection(app.userOverrides)
    // The digital human's own thinking level, as in its chats; unset, the
    // model's configured effort decides.
    const pickedEffort = pickReasoningEffort(app.userOverrides?.chatReasoningEffort)
    const resolvedCreds = await resolveCredentialsForSdk(credentials, pickedEffort, engineId)
    const electronPath = getHeadlessElectronPath()
    const workDir = environment.workDir

    console.log(
      `[Runtime][${runTag}] Credentials resolved: provider=${credentials.provider}, ` +
      `model=${resolvedCreds.displayModel}, workDir=${workDir}`
    )

    // ── 2. Build system prompt ─────────────────────────────
    const memorySettings = appMemorySettings(app)
    const memoryInstructions = memorySettings.enabled
      ? memory.getPromptInstructions('run', {
          ...memoryPromptOptions(app.id, app.spec),
          layout: resolveMemoryLayout(memoryScope, 'app'),
          authorTag: selfTag,
        })
      : ''
    const usesAIBrowser = resolvePermission(app, 'ai-browser')
    const usesTerminal = resolvePermission(app, 'ai-terminal') && isTerminalAvailable()
    const usesEmail = resolvePermission(app, 'email') // gated on a usable mailbox below
    const usesImPush = resolvePermission(app, 'im-push') // AI-driven IM push
    // Operating Halo is not a switch for a digital human, and a run is always
    // its owner's own; the tool, its credentials and its guide follow this one value.
    const usesHaloApi = true
    // Off unless the owner switched conversation collaboration on. A run is always
    // the owner's, and acts under its own sender key: what it sends is a one-way
    // notice, and nothing sent back can reach its digital human's chats.
    const runSender = buildRunSenderKey(app.id, runId)
    const conversationCollab = resolveConversationCollab(app, { conversationId: runSender, delegated: false, team: false })
    if (conversationCollab) {
      runSenderKey = openRunSender({ appId: app.id, runId, spaceId: app.spaceId!, name: app.spec.name, startedAt })
    }

    if (abortSignal) {
      if (abortSignal.aborted) {
        abortController.abort()
      } else {
        abortSignal.addEventListener('abort', () => abortController.abort(), { once: true })
      }
    }

    // What the run delegates, what reaches it meanwhile, how a stop reaches it and what it all costs belong to the execution.
    const agentExecution = openAgentExecution({
      key: runSender,
      principal: { appId: app.id, permissions: app.permissions, environment, disabledTools: app.userOverrides?.disabledTools },
      modelSelection: { modelSourceId: credentials.sourceId!, modelId: credentials.model },
      grants: () => captureToolsetExecutionOptions(sdkOptions, engineId, sdkOptions.mcpServers ?? {}),
      modelContext: () => captureDelegatedModelContext(
        { modelSourceId: credentials.sourceId!, modelId: credentials.model }, engineId, sdkOptions, undefined, credentials.capabilities),
      // A stop from outside the run (stop, task closed, person removed, quit) is the execution's to carry out.
      signal: abortSignal,
    })
    execution = agentExecution
    // A report counts only while no input has arrived since it was saved.
    let reportedAt = -1

    // ── Merge config_schema defaults into userConfig ─────
    //    Ensures defaults are available even if the user never opened the config panel.
    const mergedConfig = mergeConfigWithDefaults(app.userConfig, app.spec.config_schema)

    console.log(
      `[Runtime][${runTag}] Memory scope: type=${memoryScope.type}, spaceId=${memoryScope.spaceId}, ` +
      `appId=${memoryScope.appId}, hasMemoryInstructions=${memoryInstructions.length > 0}`
    )

    // Auto-sync awareness: include subscribed sessions only when the app has
    // im-push enabled. The prompt builder skips the fragment when the array is
    // empty, so this branch keeps the lookup off the hot path otherwise.
    const autoSyncSessions = usesImPush
      ? (getImSessionRegistry()?.getProactiveSessions(app.id) ?? [])
      : []

    // Pushable IM contacts + notify availability. Resolved before the prompt so
    // capability-awareness and notification guidance reflect the real tool set;
    // reused for the notify MCP server below (one registry lookup).
    const imSessions = usesImPush
      ? (getImSessionRegistry()?.getPushableSessions(app.id) ?? [])
      : []
    const notifyAvail = resolveNotifyAvailability(app, config.notificationChannels, imSessions)
    // A run is always its owner's own, so the mailbox a sign-in brings is theirs to use.
    const mailScope = { organization: true }
    const mailboxes = usesEmail ? await listMailAccounts(mailScope) : []
    const mailboxAvailable = mailboxes.length > 0
    const mailCalendar = calendarOffered(mailboxes)

    const systemPrompt = buildAppSystemPrompt({
      appId: app.id,
      appSpec,
      memoryInstructions,
      triggerContext: trigger.description,
      userConfig: mergedConfig,
      usesAIBrowser,
      usesHaloApi,
      collaborationGuide: agentExecution.mayDelegate() ? agentExecution.guidance : undefined,
      workDir,
      modelInfo: resolvedCreds.displayModel,
      autoSyncSessions,
      disabledCapabilities: buildDisabledCapabilitiesGuidance(app) ?? undefined,
      unconfiguredCapabilities: buildUnconfiguredCapabilitiesGuidance(app, {
        mailboxAvailable,
        organizationMailboxSignIn: organizationMailboxSignIn(mailScope),
        imContactsAvailable: notifyAvail.imContactsAvailable,
      }) ?? undefined,
      notifyToolsAvailable: notifyAvail.anyNotifyToolAvailable,
    })

    console.log(
      `[Runtime][${runTag}] ── SYSTEM PROMPT ──────────────────────────\n` +
      systemPrompt +
      `\n[Runtime][${runTag}] ── END SYSTEM PROMPT ──────────────────────`
    )

    // ── 3. Build initial message ───────────────────────────
    //    Build memory snapshot + pre-insert History heading. With memory off
    //    the run neither reads nor writes it.
    const freshRun = !isResuming
    const memorySnapshot = memorySettings.enabled && freshRun
      ? (await prepareMemoryForTurn(memoryScope, { byLabel: selfTag })).snapshot
      : null
    // Only a fresh run opens with memory; a resumed one already holds it.
    const spaceTopics = memorySnapshot && freshRun
      ? await loadSpaceTopicsForTurn(memoryScope, { enabledForApp: app.userOverrides?.spaceMemoryAccess === true })
      : null

    // Resuming runs (continue or escalation follow-up) send minimal messages
    // so the model can resume naturally from its restored session context.
    // A full trigger message would interfere with the in-progress task state.
    const initialMessage = trigger.type === 'continue_followup'
      ? (trigger.continue?.userMessage ?? USER_CONTINUE_MESSAGE)
      : (trigger.type === 'escalation_followup' && existingRunId && trigger.escalation)
        ? buildEscalationResumeMessage(trigger.escalation)
        : buildInitialMessage({
            triggerContext: renderTriggerContext(trigger),
            userConfig: mergedConfig,
            appName: app.spec.name,
            memorySnapshot,
            spaceTopics,
          })

    console.log(
      `[Runtime][${runTag}] ── INITIAL MESSAGE ────────────────────────\n` +
      initialMessage +
      `\n[Runtime][${runTag}] ── END INITIAL MESSAGE ────────────────────`
    )

    // ── 3b. Create scoped browser context for this run ────
    //    Scoped context isolates activeViewId from user's interactive browser
    //    and other concurrent runs, while sharing the same session/cookies.
    //    A run the user started from the desktop carries its run key, so its
    //    pages open in the main window and the live-session tray names them
    //    after the digital human; every other run stays in the hidden host.
    scopedBrowserCtx = usesAIBrowser
      ? createScopedBrowserContext(trigger.watchable ? { liveView: { conversationId: runSender, spaceId: app.spaceId! } } : undefined)
      : undefined

    // ── 4. Create MCP servers ──────────────────────────────
    // Resolve plans directory for file-based data_path guidance in report_to_user.
    // Uses the same CC config directory that the SDK session uses for consistency.
    const configDir = resolveClaudeConfigDir()
    const plansDir = join(configDir, 'plans')

    const reportContext: ReportToolContext = {
      appId: app.id,
      appName: app.spec.name,
      runId,
      sessionKey,
      notificationLevel: app.userOverrides.notificationLevel,
      workDir,
      plansDir,
      canComplete: () => agentExecution.canComplete(),
      onReported: () => { reportedAt = agentExecution.inputRevision },
    }

    const reportMcpServer = createReportToolServer(
      store,
      reportContext,
      (entryId: string) => {
        escalationEntryId = entryId
        escalationEntryIds.add(entryId)
        console.log(`[Runtime] Escalation created: entry=${entryId}, app=${app.id}`)
      },
      emitEntry
    )

    // Create halo-notify MCP server for AI-driven notifications.
    // FileExportGate roots = the space's working directory (matches the AI's
    // cwd) + tmpdir. memoryScope.spacePath is intentionally NOT reused here:
    // memory lives under space.path (internal storage), while exportable
    // files live under workingDir||path — see getSpaceDir().
    const exportGate = new FileExportGate([environment.workDir, tmpdir()])
    const notifyMcpServer = createNotifyToolServer({
      appId: app.id,
      appName: app.spec.name,
      runId,
      usage: { workKind: 'automation', trigger: trigger.usageEvent?.trigger ?? trigger.type,
        initiator: 'ai', channel: 'internal', conversationId: runSender, runId,
        app: { key: app.id, name: app.spec.name }, workspace: { key: environment.spaceId! } },
      imSessions,
      usesImPush,
      exportGate,
      // Relay provenance: automation runs act for the owner and have no human
      // subject; the trigger description gives the recipient AI the push context.
      relay: {
        sessionKey,
        isOwner: true,
        permissionIdentity: () => 'owner',
        quote: trigger.description,
      },
    })

    // ── 5. Create V2 session ───────────────────────────────
    //    (credentials, electronPath, workDir resolved in step 1)

    // Resolve MCPs declared in requires.mcps from the installed apps database.
    // Only injects explicitly declared MCPs (least-privilege: automation gets only what it declares).
    // Automation apps always have a spaceId (enforced earlier in this function).
    const requiredMcpServers = getMcpServersForRequires(
      app.spec.requires?.mcps,
      app.spaceId!
    )

    // Starts from the base toolset. Excluded: `halo-apps` — an unattended run
    // does not manage digital humans. Documentation stays: a run has no person
    // to ask what a screen looks like. Web search goes when the owner switched it off.
    const webSearch = withheldWebSearch(app)
    const baseToolset = buildBaseToolset({ spaceId: app.spaceId!, exclude: ['halo-apps', ...webSearch.servers] })

    const sdkOptions = await buildUserSessionSdkOptions({
      engineId,
      selfApiAccess: usesHaloApi,
      organizationAccess: true,
      credentials: resolvedCreds,
      workDir,
      electronPath,
      spaceId: app.spaceId!,
      conversationId: sessionKey, // Use session key as conversation ID
      stderrHandler: (data: string) => {
        console.error(`[Runtime][${app.id}] CLI stderr:`, data)
      },
      memoryGuard: appMemoryGuard(memoryScope, runTag, memorySettings),
      // Built-in server ids below are mirrored in shared/apps/builtin-mcp.ts — keep in sync.
      mcpServers: {
        ...requiredMcpServers,              // declared MCP dependencies
        'halo-report': reportMcpServer,     // built-in: completion signal
        'halo-notify': notifyMcpServer,     // built-in: user notification
        ...baseToolset,                     // built-in: web search, Halo documentation
        'ocr': createOcrMcpServer(),              // built-in: on-device image OCR
        ...(!app.spec.requires?.mcps?.some(dep => dep.id === IMAGE_SERVER_ID && dep.enabled === false)
          ? buildImageTools(workDir, requiredMcpServers, abortController.signal) : {}),
        ...(usesAIBrowser ? { 'ai-browser': createAIBrowserMcpServer(scopedBrowserCtx, workDir) } : {}),
        ...(usesTerminal
          ? { 'ai-terminal': createTerminalMcpServer(getGlobalTerminalContext(workDir), { spaceId: app.spaceId!, workDir, conversationId: runSender }) }
          : {}),
        ...(usesHaloApi ? { 'halo-api-ref': createApiRefMcpServer() } : {}),
        // Acts under the run's own sender key: what it sends is a one-way notice,
        // and only a reply to a wait the run is blocked in reaches it.
        ...(conversationCollab
          ? { 'halo-conversations': await createConversationCollabMcpServer({ spaceId: app.spaceId!, conversationId: runSender }, conversationCollab) }
          : {}),
        ...(mailboxAvailable
          ? {
              'halo-email': markMcpServerSettings(
                createEmailMcpServer(mailAccountSource(mailScope), { calendar: mailCalendar }),
                { ...mailScope, calendar: mailCalendar },
              ),
            }
          : {}),
      },
    })

    Object.assign(sdkOptions.mcpServers, agentExecution.tools)

    // Override SDK options for automation context
    // An unattended run is not a conversation the owner opened; desktop plugin instructions stay out.
    sdkOptions.omitClaudePluginSkills = true
    sdkOptions.systemPrompt = toEngineSystemPrompt(systemPrompt, engineId)
    withholdWebSearchBuiltins(sdkOptions, webSearch)
    // Token-level partials OFF: a run is headless and emits no renderer events,
    // so there is no live consumer for token frames. processStream persists one
    // aggregate block-level message (thinking / tool-call / tool-result / text) per
    // completed block to the run JSONL; the run-detail view reads that transcript
    // back by polling (see DESIGN.md §2.10), which is enough to watch a run's steps.
    sdkOptions.includePartialMessages = false
    // Enable extended thinking for automation runs (same as interactive chat)
    applyReasoningEffort(sdkOptions, true, resolvedCreds.capabilities, pickedEffort)

    const mcpServerNames = sdkOptions.mcpServers ? Object.keys(sdkOptions.mcpServers) : []
    console.log(
      `[Runtime][${runTag}] Creating V2 session: workDir=${workDir}, ` +
      `promptLen=${systemPrompt.length}, maxTurns=${sdkOptions.maxTurns}, ` +
      `mcpServers=[${mcpServerNames.join(', ')}], aiBrowser=${usesAIBrowser}, email=${usesEmail}`
    )
    console.debug(`[Runtime][${runTag}] SDK options: model=${sdkOptions.model}, allowedTools=${(sdkOptions.allowedTools || []).length}, disallowedTools=${(sdkOptions.disallowedTools || []).length}, effort=${sdkOptions.reasoningEffort}, maxThinkingTokens=${sdkOptions.maxThinkingTokens}`)

    // Session creation strategy:
    //   escalation_followup / continue_followup → restore existing session via
    //     acquireV2Session to recover full conversation context.
    //   All other triggers → create a fresh session.
    const escalationResumeId = trigger.escalation?.sessionId
    const continueResumeId = trigger.continue?.sessionId
    const sessionPlan = prepareAppEngineSession({ engineId, explicitEngine: Boolean(app.userOverrides?.engineId), state: engineState, legacySessionId, spacePath: environment.spacePath, appId: app.id, runId, conversationId: sessionKey })
    if (engineId === 'anthropic' && sessionPlan.resumeSessionId && engineState.useCurrentInstructions) {
      sdkOptions.systemPromptSnapshot = false
    }
    if (sessionPlan.engineHandoffContent) sdkOptions.engineHandoffContent = sessionPlan.engineHandoffContent
    if (sessionPlan.strictNativeResume) sdkOptions.strictNativeResume = true
    const resumeGates = { streamOwner: 'caller' as const, recoverNativeSession: sessionPlan.recoverNativeSession, maintenanceSignal: abortSignal }

    // No displayModel: automation runs drive their own processStream(), so they
    // must not start a persistent session consumer (that would fight over the
    // stream). workDir is the 5th positional arg — passing it as displayModel
    // would silently spawn a consumer.
    abortSignal?.throwIfAborted()
    if (trigger.type === 'escalation_followup' && escalationResumeId) {
      console.log(`[Runtime][${runTag}] Restoring session for escalation followup: ${escalationResumeId}`)
      sessionLease = await acquireV2Session(
        app.spaceId!,
        sessionKey,
        sdkOptions,
        sessionPlan.resumeSessionId,
        workDir,
        undefined, undefined, undefined, undefined, resumeGates
      )
    } else if (trigger.type === 'continue_followup' && continueResumeId) {
      console.log(`[Runtime][${runTag}] Restoring session for user-initiated continue: ${continueResumeId}`)
      sessionLease = await acquireV2Session(
        app.spaceId!,
        sessionKey,
        sdkOptions,
        sessionPlan.resumeSessionId,
        workDir,
        undefined, undefined, undefined, undefined, resumeGates
      )
    } else {
      admitTransientSession(runTag)
      session = await createSession(sdkOptions)
    }
    if (sessionLease) session = sessionLease.session
    if (isResuming) {
      registerActiveSession(sessionKey, createSessionState(app.spaceId!, sessionKey, abortController))
      managedSessionActive = true
    }
    const usageInitiator = usageTrigger === 'manual' || usageTrigger === 'continue_followup' || usageTrigger === 'escalation_followup' ? 'owner' : 'system'
    if (executionId) attachSdkUsage(session, { executionId, runStopReason: usageStopReason,
      context: { workKind: 'automation', trigger: usageTrigger, initiator: usageInitiator, channel: usageTrigger === 'http' || usageTrigger === 'webhook' ? 'http' : 'internal',
        app: { key: app.id, name: app.spec.name }, workspace: { key: app.spaceId! }, conversationId: runSender, runId },
      queuedAt: options.queuedAt ?? startedAt, preparingAt: startedAt, provenance: isResuming ? 'resumed' : 'new',
    } satisfies UsageAttach)
    console.log(`[Runtime][${runTag}] V2 session created, sending initial message`)

    // ── 5b. Open session writer for "View process" ────────
    const spacePath = environment.spacePath
    const sessionWriter = spacePath ? openSessionWriter(spacePath, app.id, runId) : undefined
    // A follow-up from the run-detail view may carry the places the user pointed
    // at: recorded as references, read by the engine expanded ahead of the text.
    const followupReferences = trigger.type === 'continue_followup' ? trigger.continue?.references : undefined
    const workspaceNotice = prepareWorkspaceNotice(environment,
      text => !!sessionWriter?.writeTrigger(text, undefined, undefined, { source: 'workspace-notice' }),
      () => store.replaceRunEnvironment(runId, environment))
    if (sessionWriter) {
      if (options.recordedInputs?.length) {
        for (const input of options.recordedInputs) sessionWriter.writeTrigger(input.text, undefined, undefined, undefined, input.references)
      } else {
        sessionWriter.writeTrigger(initialMessage, undefined, undefined, undefined, followupReferences)
      }
    }

    // ── 5c. Make the run injectable ────────────────────────
    //    Registering in the active-run registry lets the run-detail input box
    //    inject a mid-run supplement (active-runs.ts): it writes the supplement to
    //    the run JSONL and pushes it into the live SDK session. The run itself is
    //    headless — it emits no renderer events; the run-detail view reads the JSONL.
    agentExecution.bind(session, {
      send: sessionLease ? message => sessionLease!.send(message) : undefined,
      record: sessionWriter
        ? input => { sessionWriter!.writeTrigger(input.content, undefined, undefined, input.provenance) }
        : undefined,
      engine: {
        interrupt: session.interrupt?.bind(session),
        close: closeSession,
        canInterrupt: getEngineCapabilities(engineId)?.features.interrupt ?? false,
      },
    })
    const activeRunHandle = {
      runId,
      appId: app.id,
      spaceId: app.spaceId!,
      triggerType: trigger.type,
      startedAt,
      session: agentExecution.session,
      writer: sessionWriter,
    }
    registerActiveRun(activeRunHandle)
    const hasUnansweredEscalation = (): boolean => {
      for (const entryId of escalationEntryIds) {
        if (store.getEntry(entryId)?.userResponse) escalationEntryIds.delete(entryId)
      }
      escalationEntryId = escalationEntryIds.values().next().value
      return escalationEntryIds.size > 0
    }

    // ── 6. Process stream (headless: persist JSONL + detect report_to_user) ──
    let expectedEngineState = engineState
    const persistEngineSession = (sessionId: string) => {
      if (expectedEngineState.binding?.engineId === engineId && expectedEngineState.binding.sessionId === sessionId) return
      const binding = { version: 1 as const, engineId, sessionId }
      if (saveChatEngineBinding(environment.spacePath, app.id, runId, binding, expectedEngineState)) {
        expectedEngineState = { sessionId, binding }
        store.updateRunSessionId(runId, sessionId)
      }
    }
    const orgReminder = prepareOrgReminder(orgConversationKey(app.spaceId, sessionKey), initialMessage, true)
    const turnContext = {
      execution: agentExecution,
      abortController,
      runTag,
      writer: sessionWriter,
      usageReply: trackUsageReply(),
      captureUsageReply: () => captureSdkUsageReply(session!),
      turnAskedUser: hasUnansweredEscalation,
      runId,
      onPendingInputAbandoned: options.onPendingInputAbandoned,
      engineId,
      onSessionId: persistEngineSession,
      reportSaved: () => reportedAt === agentExecution.inputRevision,
      observeResult: settleUsage ? (frame: Record<string, unknown>) => {
        engineEnding = runResultFailed(frame) ? 'failed'
          : frame.subtype === 'error_during_execution' || frame.subtype === 'error_interrupted' || frame.stop_reason === 'interrupted' ? 'interrupted' : undefined
      } : undefined,
      onSent: () => {
        orgReminder.delivered()
        engineEnding = undefined
        sentToEngine = true
        if (!opensWithSlashCommand(initialMessage)) workspaceNotice.delivered()
      },
      spaceId: app.spaceId ?? undefined,
    }
    let streamResult = await processStream(
      formatReferencesBlock(followupReferences, workDir)
        + orgReminder.context
        + (workspaceNotice.context && !opensWithSlashCommand(initialMessage) ? `${workspaceNotice.context}\n\n` : '') + initialMessage,
      turnContext
    )

    // A free-text follow-up to an already-completed run (continue.interactive) is
    // a conversational turn: reply once and stop. The report_to_user auto-continue
    // enforcement below applies only to autonomous execution and the premature-error
    // "Continue" recovery — never to a chat follow-up, which must not be nagged.
    const isInteractiveFollowup =
      trigger.type === 'continue_followup' && trigger.continue?.interactive === true

    // A report reminder is a new instruction, not a safe retry of a damaged tool response.
    let autoContinueCount = 0
    while (
      !isInteractiveFollowup &&
      !streamResult.engineError?.blocksAutoContinue &&
      !streamResult.reportToolCalled &&
      !abortController.signal.aborted &&
      autoContinueCount < MAX_AUTO_CONTINUES
    ) {
      autoContinueCount++

      console.log(
        `[Runtime][${runTag}] ⟳ Auto-continue #${autoContinueCount}/${MAX_AUTO_CONTINUES}: ` +
        `AI ended without calling report_to_user`
      )

      // Log the continue prompt to the session file for "View process" drill-down
      if (sessionWriter) {
        sessionWriter.writeTrigger(`[Auto-continue #${autoContinueCount}] ${AUTO_CONTINUE_FULL}`)
      }

      registerActiveRun(activeRunHandle)
      const nextResult = await processStream(AUTO_CONTINUE_FULL, turnContext)

      streamResult = {
        ...nextResult,
        finalText: streamResult.finalText + nextResult.finalText,
        sessionId: streamResult.sessionId || nextResult.sessionId,
      }
    }

    if (autoContinueCount > 0) {
      console.log(
        `[Runtime][${runTag}] Auto-continue finished: attempts=${autoContinueCount}, ` +
        `reportCalled=${streamResult.reportToolCalled}, ` +
        `error=${!!streamResult.engineError}`
      )
    }
    // Everything the run owns is stopped before its cost is read.
    await agentExecution.close()
    const usage = agentExecution.usage()
    const totalTokens = usage ? usage.inputTokens + usage.outputTokens : 0

    // ── 7. Record completion ───────────────────────────────
    const finishedAt = Date.now()
    const durationMs = finishedAt - startedAt

    let finalStatus: RunFinishedEvent['status']
    let outcome: AppRunResult['outcome']
    let finalErrorMessage: string | undefined
    // Stopped from outside: the stop, not the model, is why nothing was reported.
    const stopped = abortSignal?.aborted === true

    // Escalation is detected via the onEscalation callback closure,
    // which sets escalationEntryId when report_to_user(type="escalation") is called.
    if (hasUnansweredEscalation()) {
      finalStatus = 'waiting_user'
      outcome = 'useful'
    } else if (streamResult.engineError) {
      finalStatus = 'error'
      outcome = 'error'
      finalErrorMessage = streamResult.engineError.detail || 'AI reported an error without details'
    } else if (!streamResult.reportToolCalled && !isInteractiveFollowup) {
      // AI never called report_to_user despite auto-continue prompts —
      // treat as error so it shows in Activity Thread and counts toward
      // consecutive error tracking. Interactive chat follow-ups are exempt:
      // a conversational reply has nothing to report, so it completes normally.
      finalStatus = 'error'
      outcome = 'error'
      if (stopped) {
        finalErrorMessage = 'Stopped before reporting results'
      } else {
        finalErrorMessage = `AI ended without reporting results after ${autoContinueCount} auto-continue attempt(s)`
        console.warn(
          `[Runtime][${runTag}] AI never called report_to_user after ` +
          `${autoContinueCount} auto-continue attempt(s) — marking as error`
        )
      }
    } else {
      finalStatus = 'ok'
      outcome = streamResult.finalText.length > 0 ? 'useful' : 'noop'
    }

    store.completeRun(runId, {
      status: finalStatus,
      finishedAt,
      durationMs,
      tokensUsed: totalTokens || undefined,
      errorMessage: finalErrorMessage,
    })

    finishUsage(finalStatus, finishedAt)

    // Persist the CC session id for every outcome. The subprocess is closed in
    // `finally` to free resources, but the on-disk session stays resumable — this
    // is what lets a user reopen a finished run and keep talking to it with full
    // context (escalation reply, "Continue", or a free-text follow-up correction).
    if (streamResult.sessionId) {
      store.updateRunSessionId(runId, streamResult.sessionId)
      console.log(
        `[Runtime][${runTag}] Session ID saved for resume (${finalStatus}): ${streamResult.sessionId}`
      )
    }

    // Every run recorded as failed gets a failure entry that says why — also one
    // that reported before the engine failed, whose report alone reads as success.
    if (outcome === 'error' && !escalationEntryId) {
      const reason = finalErrorMessage ?? 'No reason was given'
      const failureEntry: ActivityEntry = {
        id: randomUUID(),
        appId: app.id,
        runId,
        type: 'run_error',
        ts: finishedAt,
        sessionKey,
        content: streamResult.engineError
          ? {
            summary: streamResult.reportToolCalled
              ? `This run finally ended with an error: ${reason}`
              : `Run failed: ${reason}`,
            status: 'error',
            durationMs,
            error: reason,
          }
          : stopped
            ? { summary: 'Stopped before it reported results.', status: 'error', durationMs }
            : {
              summary: `AI ended without reporting results after ${autoContinueCount} auto-continue attempt(s). ` +
                'The model may have encountered an issue or exhausted its context.',
              status: 'error',
              durationMs,
              error: 'report_to_user not called',
            },
      }
      try {
        emitEntry ? emitEntry(failureEntry) : store.insertEntry(failureEntry)
      } catch (insertErr) {
        console.error('[Runtime] Failed to insert run failure entry:', insertErr)
      }
    }

    console.log(
      `[Runtime][${runTag}] ✓ Run completed: outcome=${outcome}, status=${finalStatus}, ` +
      `duration=${durationMs}ms, tokens=${totalTokens}, ` +
      `textLen=${streamResult.finalText.length}, ` +
      `escalation=${escalationEntryId ? 'yes' : 'no'}`
    )

    // ── 7b. Auto-sync result to subscribed IM contacts ────
    //    Fires only on a clean completion (no escalation, no error). The
    //    function internally short-circuits when no contacts have been
    //    subscribed, so the call is cheap and safe to make unconditionally
    //    on success.
    if (finalStatus === 'ok') {
      await autoSyncRunResult({
        appId: app.id,
        appName: app.spec.name,
        runId,
        finalText: streamResult.finalText,
        runTag,
      })
    }

    // ── 7c. Save session summary + size-guarded compaction ─
    await finalizeMemoryAfterTurn(memory, memoryScope, {
      appName: app.spec.name,
      runId,
      trigger,
      outcome,
      durationMs,
      tokensUsed: totalTokens,
      finalText: streamResult.finalText,
      escalation: !!escalationEntryId,
      runTag,
    }, appConsolidationInputs(app, selfInstance.id))

    return {
      appId: app.id,
      runId,
      sessionKey,
      recordedStatus: finalStatus,
      outcome,
      startedAt,
      finishedAt,
      durationMs,
      tokensUsed: totalTokens || undefined,
      tokenUsage: usage,
      finalText: streamResult.finalText || undefined,
      errorMessage: finalErrorMessage,
    }
  } catch (err) {
    try { await execution?.close() }
    catch (error) { console.error(`[Runtime][run=${runId}] Execution cleanup failed after execution error`, error) }
    const usage = execution?.usage()
    const totalTokens = usage ? usage.inputTokens + usage.outputTokens : 0
    const finishedAt = Date.now()
    const durationMs = finishedAt - startedAt
    const errorMessage = err instanceof Error ? err.message : String(err)

    const missing = err instanceof MissingConnectionsError ? err.missing : undefined
    if (missing) console.warn(`[Runtime][${runTag}] ✗ Run not started: app=${app.id}: ${errorMessage}`)
    else console.error(`[Runtime][${runTag}] ✗ Run failed: app=${app.id}, duration=${durationMs}ms:`, err)

    // Record failure
    store.completeRun(runId, {
      status: 'error',
      finishedAt,
      durationMs,
      tokensUsed: totalTokens || undefined,
      errorMessage,
    })
    finishUsage('error', finishedAt, !!missing)

    // Insert a run_error activity entry so it shows in the Activity Thread
    const errorEntry: ActivityEntry = {
      id: randomUUID(),
      appId: app.id,
      runId,
      type: 'run_error',
      ts: finishedAt,
      sessionKey,
      content: missing
        ? { summary: errorMessage, status: 'error', durationMs, missingConnections: missing }
        : {
          summary: `Run failed: ${errorMessage}`,
          status: 'error',
          durationMs,
          error: errorMessage,
        },
    }

    try {
      emitEntry ? emitEntry(errorEntry) : store.insertEntry(errorEntry)
    } catch (insertErr) {
      console.error('[Runtime] Failed to insert error activity entry:', insertErr)
    }

    // Save error session summary to memory (no compaction on the error path)
    if (memoryScope) await finalizeMemoryAfterTurn(memory, memoryScope, {
      appName: app.spec.name,
      runId,
      trigger,
      outcome: 'error',
      durationMs,
      tokensUsed: totalTokens,
      finalText: `Error: ${errorMessage}`,
      escalation: false,
      runTag,
    }, appConsolidationInputs(app, selfInstance.id), { saveSessionSummary: true, consolidate: false })

    return {
      appId: app.id,
      runId,
      sessionKey,
      recordedStatus: 'error',
      outcome: 'error',
      startedAt,
      finishedAt,
      durationMs,
      tokensUsed: totalTokens || undefined,
      tokenUsage: usage,
      errorMessage,
    }
  } finally {
    // ── 8. Stop accepting injections ───────────────────────
    //    Unregister BEFORE closing the session so a late injection can't push into
    //    a closing session. No renderer event is emitted here: runs are headless.
    //    The run-detail view detects completion from the app runtime status
    //    (broadcast separately by the service) and reloads the JSONL transcript.
    unregisterActiveRun(runId)
    try { await execution?.close() }
    catch (error) { console.error(`[Runtime][${runTag}] Execution cleanup failed`, error) }
    if (runSenderKey) closeRunSender(runSenderKey)

    // ── 9. Close session ────────────────────────────────────
    // Always close the session. Escalation follow-up recovers context
    // via CC's disk-based resume (sessionId), not process reuse.
    try {
      if (session) {
        const cleanup = async (): Promise<void> => {
          closeSession()
          await waitForSessionCleanup(session, sessionPid)
        }
        try {
          await cleanup()
          console.log(`[Runtime][${runTag}] Session closed`)
        } catch (closeErr) {
          console.error(`[Runtime] Failed to close session: run=${runId}:`, closeErr)
          options.onCleanupFailure?.(cleanup)
          throw closeErr
        } finally {
          sessionLease?.release()
          if (managedSessionActive) unregisterActiveSession(sessionKey)
        }
      }
    } finally {
      // ── 10. Destroy scoped browser context (cleans up owned views) ──
      if (scopedBrowserCtx) {
        scopedBrowserCtx.destroy()
        console.log(`[Runtime][${runTag}] Scoped browser context destroyed`)
      }
    }
  }
}

// ============================================
// Stream Processing
// ============================================

/** What one stream cycle of a run needs from its entry. */
interface RunTurnContext {
  execution: AgentExecution
  abortController: AbortController
  runTag: string
  writer?: SessionWriter
  observeResult?: (frame: Record<string, unknown>) => void
  usageReply: ReturnType<typeof trackUsageReply>
  captureUsageReply: () => ReturnType<typeof captureSdkUsageReply>
  /** Whether this turn has raised an escalation; when it has, the run ends at the next safe point (see escalation-cut.ts). */
  turnAskedUser?: () => boolean
  runId?: string
  onPendingInputAbandoned?: () => void
  engineId: EngineId
  onSessionId: (sessionId: string) => void
  /** A report was saved and no input has arrived since. */
  reportSaved: () => boolean
  onSent?: () => void
}

/**
 * Process one message of a headless automation run.
 *
 * Runs are headless: this reads the execution's engine messages to (a) persist each
 * assistant/user message to the run JSONL (the run-detail view reads it back via
 * app:get-session), (b) collect the final text and the CC session id, and (c) end
 * the run when it asks the user something. It deliberately emits NO `agent:*`
 * renderer events — watching a run is a read over its JSONL transcript
 * (SessionDetailView polls), not a live event subscription. This keeps the
 * unwatched majority of runs (up to maxConcurrent at once) off the renderer
 * event path entirely. `includePartialMessages` is false, so only aggregate
 * block-level messages arrive — one JSONL append per completed block.
 *
 * When the engine stops, the execution keeps the run reading while work it owns
 * is unfinished or input is unread, and counts every turn's usage.
 *
 * Returns the StreamResult shape the completion logic in executeRun expects.
 */
async function processStream(message: string, turn: RunTurnContext): Promise<StreamResult> {
  const {
    execution,
    abortController,
    runTag,
    writer,
    turnAskedUser,
    runId,
    onPendingInputAbandoned,
    engineId,
  } = turn
  const result: StreamResult = {
    finalText: '',
    reportToolCalled: false,
  }

  // Stopped before this turn was sent (e.g. while the engine was starting): do not start it.
  if (abortController.signal.aborted) {
    console.log(`[Runtime][${runTag}] Run stopped before its turn was sent`)
    if (runId) unregisterActiveRun(runId)
    return result
  }

  let messageCount = 0
  let toolUseCount = 0
  const cutPoint = new TurnCutPoint()
  let stopNoticed = false

  const readMessage = (sdkMessage: unknown): 'stop' | void => {
    if (!sdkMessage || typeof sdkMessage !== 'object') return
    const msgType = (sdkMessage as { type?: string }).type
    if (msgType === 'result') turn.observeResult?.(sdkMessage as Record<string, unknown>)

    // Stopped: nothing more is handled, but the interrupted turn still reports
    // its tokens in the result that ends the stream, which the execution counts
    // (a stop that is not answered closes the engine, which ends it too — see engine-stop.ts).
    if (abortController.signal.aborted) {
      if (!stopNoticed) {
        stopNoticed = true
        console.log(`[Runtime][${runTag}] Run aborted during stream processing`)
      }
      return
    }

    messageCount++

    // Store turn boundaries so the incremental reader can resume from them.
    // No stream_event frames arrive — partials are off.
    if (msgType === 'system' && (sdkMessage as { subtype?: string }).subtype === 'init') {
      turn.usageReply.reset(turn.captureUsageReply())
      writer?.writeEvent({ type: 'system', subtype: 'init' })
    }
    if (writer && (msgType === 'assistant' || msgType === 'user' || msgType === 'result')) {
      const event = sdkMessage as Record<string, unknown>
      const record = msgType === 'result' ? { type: 'result', subtype: event.subtype, is_error: event.is_error } : event
      turn.usageReply.record(writer, record)
    }

    // A failed model request told as an assistant message carrying `error`
    // is the run's error, which its result reports — never its output.
    if (msgType === 'assistant' && !(sdkMessage as { error?: unknown }).error) {
      const content = (sdkMessage as any).message?.content
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block.type === 'text' && typeof block.text === 'string') {
            result.finalText += block.text
          }
          if (block.type === 'tool_use') toolUseCount++
        }
      }
    }

    if (msgType === 'result') {
      const m = sdkMessage as { is_error?: boolean; error_during_execution?: boolean; result?: unknown }
      if (m.is_error || m.error_during_execution) {
        if (result.engineError?.blocksAutoContinue) {
          console.warn(`[Runtime][${runTag}] Later engine error; retaining the first response integrity failure`)
        } else {
          const detail = typeof m.result === 'string' && m.result.length > 0
            ? explainEngineError(m.result, engineId)
            : result.engineError?.detail
          const blocksAutoContinue = isModelResponseIntegrityError(detail)
          result.engineError = { detail, blocksAutoContinue }
          console.warn(`[Runtime][${runTag}] Engine error${blocksAutoContinue ? ': response integrity failure, auto-continue blocked' : ''}`)
        }
      }
    }

    // Capture the CC session id so a user can later resume / continue this run.
    if (msgType === 'system' && (sdkMessage as any).subtype === 'init' && (sdkMessage as any).session_id) {
      result.sessionId = (sdkMessage as any).session_id
      turn.onSessionId(result.sessionId!)
    }

    // The run asked the user something: it is over, and the transcript the
    // answer will resume against is now complete.
    if (cutPoint.observe(sdkMessage) && turnAskedUser?.()) {
      console.log(`[Runtime][${runTag}] Escalation raised — ending the run here; the answer resumes it`)
      abortController.abort('question_delivered')
      return 'stop'
    }
  }

  try {
    await execution.submit(message, {
      onSent: () => { turn.onSent?.(); if (runId) notifyActiveRunReady(runId) },
      onMessage: readMessage,
    })
  } catch (streamErr) {
    if (abortController.signal.aborted) {
      console.log(`[Runtime][${runTag}] Stream aborted (expected)`)
    } else if (result.engineError?.blocksAutoContinue) {
      console.warn(`[Runtime][${runTag}] Stream failed after a response integrity failure; retaining the original reason`)
    } else {
      console.error(`[Runtime][${runTag}] Stream processing error:`, streamErr)
      throw new RunExecutionError(
        'unknown',
        'unknown',
        streamErr instanceof Error ? streamErr.message : String(streamErr)
      )
    }
  } finally {
    // Close acceptance before any asynchronous run finalization can receive a late message.
    if (runId) unregisterActiveRun(runId)
    if (abortController.signal.aborted && execution.session.hasPendingInput?.()) onPendingInputAbandoned?.()
  }
  result.reportToolCalled = turn.reportSaved()

  console.log(
    `[Runtime][${runTag}] Stream cycle finished: messages=${messageCount}, ` +
    `toolCalls=${toolUseCount}, textLen=${result.finalText.length}, ` +
    `reportToolCalled=${result.reportToolCalled}`
  )

  return result
}
