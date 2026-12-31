/**
 * appsApi — apps domain slice of the unified api object.
 * Split from the monolithic api/index.ts; transport branch (IPC vs HTTP) preserved.
 */
import {
  getAppChatConversationId,
  httpRequest,
  isElectron,
  liveImageRefusal,
  onEvent,
  subscribeToConversation,
} from './_shared'
import type {
  ApiResponse,
} from './_shared'
import type { ActivityEntry, AutomationAppState, AvailableSkill, EscalationAnswerPayload, InstalledApp, PendingDecisionQuery, AppChatEngineMetadata, AppChatTranscriptPage, AppChatInjectRequest, AppChatInjectResult } from '../../shared/apps/app-types'
import { parseTeamSessionKey } from '../../shared/apps/im-keys'
import type { AppSpec } from '../../shared/apps/spec-types'
import type { CapabilityInventory } from '../../shared/apps/capability-inventory'
import type { AppSpaceChangePreview } from '../../shared/apps/app-environment'
import type { ImageAttachment } from '../../shared/types/image-attachment'
import type { CanvasContext } from '../../shared/types/canvas-context'
import type { ContentReference } from '../../shared/types/content-reference'
import type { ReasoningEffortLevel } from '../../shared/constants/reasoning-effort'
import type { MemoryStatus } from '../../shared/types/memory'
import type { ConversationReminderView, ReminderCounts } from '../../shared/apps/conversation-reminders'
import type { Thought, TranscriptMessage } from '../../shared/types/transcript'
import { isCapacitor } from './transport'
import { ensureExtendedServicesReady } from './bootstrap-ready'

export const appsApi = {
  appStartRun: async (appId: string): Promise<ApiResponse<import('../../shared/apps/app-types').AppRunStartInfo>> => {
    if (isElectron()) return window.halo.appStartRun(appId)
    return httpRequest('POST', `/api/apps/${encodeURIComponent(appId)}/runs/start`)
  },
  appGetAllStates: async (): Promise<ApiResponse<Record<string, AutomationAppState>>> => {
    if (isElectron()) {
      await ensureExtendedServicesReady()
      return window.halo.appGetAllStates()
    }
    return httpRequest('GET', '/api/apps/states')
  },
  appGetPendingInbox: async (options?: PendingDecisionQuery): Promise<ApiResponse<import('../../shared/apps/app-types').PendingDecisionInbox>> => {
    if (isElectron()) return window.halo.appGetPendingInbox(options)
    const params = new URLSearchParams()
    if (options?.limit !== undefined) params.set('limit', String(options.limit))
    if (options?.afterTs !== undefined) params.set('afterTs', String(options.afterTs))
    if (options?.afterId) params.set('afterId', options.afterId)
    return httpRequest('GET', `/api/apps/pending-inbox?${params}`)
  },
  appGetActivityEntry: async (appId: string, entryId: string): Promise<ApiResponse<ActivityEntry | null>> => {
    if (isElectron()) return window.halo.appGetActivityEntry({ appId, entryId })
    return httpRequest('GET', `/api/apps/${encodeURIComponent(appId)}/activity/${encodeURIComponent(entryId)}`)
  },
  appGetPendingEntries: async (appId: string, options?: PendingDecisionQuery): Promise<ApiResponse<ActivityEntry[]>> => {
    if (isElectron()) return window.halo.appGetPendingEntries({ appId, options })
    const params = new URLSearchParams()
    if (options?.limit !== undefined) params.set('limit', String(options.limit))
    if (options?.afterTs !== undefined) params.set('afterTs', String(options.afterTs))
    if (options?.afterId) params.set('afterId', options.afterId)
    return httpRequest('GET', `/api/apps/${encodeURIComponent(appId)}/pending-entries?${params}`)
  },
  appRetryEscalationContinuation: async (appId: string, entryId: string): Promise<ApiResponse> => {
    if (isElectron()) return window.halo.appRetryEscalationContinuation({ appId, entryId })
    return httpRequest('POST', `/api/apps/${encodeURIComponent(appId)}/escalation/${encodeURIComponent(entryId)}/retry`)
  },
  appConfirmEscalationDeadline: async (appId: string, entryId: string, deadlineAt: number | null): Promise<ApiResponse> => {
    if (isElectron()) return window.halo.appConfirmEscalationDeadline({ appId, entryId, deadlineAt })
    return httpRequest('POST', `/api/apps/${encodeURIComponent(appId)}/escalation/${encodeURIComponent(entryId)}/deadline`, { deadlineAt })
  },
  appDismissEscalation: async (appId: string, entryId: string): Promise<ApiResponse> => {
    if (isElectron()) return window.halo.appDismissEscalation({ appId, entryId })
    return httpRequest('POST', `/api/apps/${encodeURIComponent(appId)}/escalation/${encodeURIComponent(entryId)}/dismiss`)
  },
  appCloseRun: async (appId: string, runId: string): Promise<ApiResponse> => {
    if (isElectron()) return window.halo.appCloseRun({ appId, runId })
    return httpRequest('POST', `/api/apps/${encodeURIComponent(appId)}/runs/${encodeURIComponent(runId)}/close`)
  },
  appStopRun: async (appId: string, runId: string): Promise<ApiResponse> => {
    if (isElectron()) return window.halo.appStopRun({ appId, runId })
    return httpRequest('POST', `/api/apps/${encodeURIComponent(appId)}/runs/${encodeURIComponent(runId)}/stop`)
  },
  appGetStudioSummary: async (language?: string): Promise<ApiResponse<import('../../shared/apps/people-directory').StudioSummary>> => {
    if (isElectron()) return window.halo.appGetStudioSummary(language)
    return httpRequest('GET', `/api/apps/studio-summary${language ? `?language=${encodeURIComponent(language)}` : ''}`)
  },
  appListPeople: async (query: import('../../shared/apps/people-directory').PeopleDirectoryQuery = {}): Promise<ApiResponse<import('../../shared/apps/people-directory').PeopleDirectoryPage>> => {
    if (isElectron()) return window.halo.appListPeople(query)
    const params = new URLSearchParams()
    for (const [key, value] of Object.entries(query)) if (value !== undefined) params.set(key, String(value))
    return httpRequest('GET', `/api/apps/people?${params.toString()}`)
  },
  appGetCapabilityInventory: async (): Promise<ApiResponse<CapabilityInventory>> => {
    if (isElectron()) return window.halo.appGetCapabilityInventory()
    return httpRequest('GET', '/api/apps/capability-inventory')
  },
  appPreviewSpaceChange: async (appId: string, newSpaceId: string): Promise<ApiResponse<AppSpaceChangePreview>> => {
    if (isElectron()) return window.halo.appPreviewSpaceChange({ appId, newSpaceId })
    return httpRequest('POST', `/api/apps/${encodeURIComponent(appId)}/space-preview`, { newSpaceId })
  },
  // ===== Apps =====
  appList: async (filter?: { spaceId?: string; status?: string; type?: string }): Promise<ApiResponse> => {
    if (isElectron()) {
      return window.halo.appList(filter)
    }
    const params = new URLSearchParams()
    if (filter?.spaceId) params.set('spaceId', filter.spaceId)
    if (filter?.status) params.set('status', filter.status)
    if (filter?.type) params.set('type', filter.type)
    const qs = params.toString()
    return httpRequest('GET', `/api/apps${qs ? '?' + qs : ''}`)
  },

  appGet: async (appId: string): Promise<ApiResponse> => {
    if (isElectron()) {
      return window.halo.appGet(appId)
    }
    return httpRequest('GET', `/api/apps/${appId}`)
  },

  appInstall: async (input: { spaceId: string | null; spec: unknown; userConfig?: Record<string, unknown> }): Promise<ApiResponse> => {
    if (isElectron()) {
      return window.halo.appInstall(input)
    }
    return httpRequest('POST', '/api/apps/install', input as Record<string, unknown>)
  },

  appUninstall: async (appId: string, options?: { purge?: boolean }): Promise<ApiResponse> => {
    if (isElectron()) {
      return window.halo.appUninstall({ appId, options })
    }
    const qs = options?.purge ? '?purge=true' : ''
    return httpRequest('DELETE', `/api/apps/${appId}${qs}`)
  },

  appReinstall: async (appId: string): Promise<ApiResponse> => {
    if (isElectron()) {
      return window.halo.appReinstall({ appId })
    }
    return httpRequest('POST', `/api/apps/${appId}/reinstall`)
  },

  appDelete: async (appId: string): Promise<ApiResponse> => {
    if (isElectron()) {
      return window.halo.appDelete({ appId })
    }
    return httpRequest('DELETE', `/api/apps/${appId}/permanent`)
  },

  appPause: async (appId: string): Promise<ApiResponse> => {
    if (isElectron()) {
      return window.halo.appPause(appId)
    }
    return httpRequest('POST', `/api/apps/${appId}/pause`)
  },

  appResume: async (appId: string): Promise<ApiResponse> => {
    if (isElectron()) {
      return window.halo.appResume(appId)
    }
    return httpRequest('POST', `/api/apps/${appId}/resume`)
  },

  appTrigger: async (appId: string): Promise<ApiResponse> => {
    if (isElectron()) {
      return window.halo.appTrigger(appId)
    }
    return httpRequest('POST', `/api/apps/${appId}/trigger`)
  },

  appGetState: async (appId: string): Promise<ApiResponse> => {
    if (isElectron()) {
      return window.halo.appGetState(appId)
    }
    return httpRequest('GET', `/api/apps/${appId}/state`)
  },

  appGetActivity: async (appId: string, options?: { limit?: number; offset?: number; type?: string; since?: number; beforeId?: string; teamId?: string; epochId?: string }): Promise<ApiResponse> => {
    if (isElectron()) {
      return window.halo.appGetActivity({ appId, options })
    }
    const params = new URLSearchParams()
    if (options?.limit) params.set('limit', String(options.limit))
    if (options?.offset) params.set('offset', String(options.offset))
    if (options?.type) params.set('type', options.type)
    if (options?.teamId) params.set('teamId', options.teamId)
    if (options?.epochId) params.set('epochId', options.epochId)
    if (options?.since) params.set('before', String(options.since))
    if (options?.beforeId) params.set('beforeId', options.beforeId)
    const qs = params.toString()
    return httpRequest('GET', `/api/apps/${appId}/activity${qs ? '?' + qs : ''}`)
  },

  /**
   * A run's transcript. With `since` (an earlier update's cursor, or '' for
   * everything) the answer is a `TranscriptUpdate` carrying only what changed;
   * a desktop that does not know `since` still answers with the message list.
   */
  appGetSession: async (appId: string, runId: string, since?: string): Promise<ApiResponse> => {
    if (isElectron()) {
      return window.halo.appGetSession(since === undefined ? { appId, runId } : { appId, runId, since })
    }
    const query = since === undefined ? '' : `?since=${encodeURIComponent(since)}`
    return httpRequest('GET', `/api/apps/${appId}/runs/${runId}/session${query}`)
  },

  appGetRuns: async (appId: string, options?: { limit?: number; offset?: number }): Promise<ApiResponse> => {
    if (isElectron()) {
      return window.halo.appGetRuns({ appId, options })
    }
    const params = new URLSearchParams()
    if (options?.limit) params.set('limit', String(options.limit))
    if (options?.offset) params.set('offset', String(options.offset))
    const qs = params.toString()
    return httpRequest('GET', `/api/apps/${appId}/runs${qs ? '?' + qs : ''}`)
  },

  appGetRunStats: async (appId: string, runWindow?: number): Promise<ApiResponse> => {
    if (isElectron()) {
      return window.halo.appGetRunStats({ appId, window: runWindow })
    }
    const qs = runWindow ? `?window=${runWindow}` : ''
    return httpRequest('GET', `/api/apps/${appId}/run-stats${qs}`)
  },

  appGetOverview: async (spaceId?: string): Promise<ApiResponse> => {
    if (isElectron()) {
      return window.halo.appGetOverview(spaceId ? { spaceId } : undefined)
    }
    const qs = spaceId ? `?spaceId=${encodeURIComponent(spaceId)}` : ''
    return httpRequest('GET', `/api/apps/overview${qs}`)
  },

  appRespondEscalation: async (appId: string, escalationId: string, response: EscalationAnswerPayload): Promise<ApiResponse> => {
    if (isElectron()) {
      return window.halo.appRespondEscalation({
        appId,
        escalationId,
        response: { ts: Date.now(), ...response },
      })
    }
    return httpRequest('POST', `/api/apps/${appId}/escalation/${escalationId}/respond`, response as Record<string, unknown>)
  },

  appContinueRun: async (appId: string, runId: string): Promise<ApiResponse> => {
    if (isElectron()) {
      return window.halo.appContinueRun({ appId, runId })
    }
    return httpRequest('POST', `/api/apps/${appId}/runs/${runId}/continue`)
  },

  appInjectRun: async (appId: string, runId: string, text: string, references?: ContentReference[]): Promise<ApiResponse> => {
    if (isElectron()) {
      return window.halo.appInjectRun({ appId, runId, text, ...(references ? { references } : {}) })
    }
    return httpRequest('POST', `/api/apps/${appId}/runs/${runId}/inject`, { text, ...(references ? { references } : {}) })
  },

  appUpdateConfig: async (appId: string, config: Record<string, unknown>): Promise<ApiResponse> => {
    if (isElectron()) {
      return window.halo.appUpdateConfig({ appId, config })
    }
    return httpRequest('POST', `/api/apps/${appId}/config`, config)
  },

  appUpdateFrequency: async (appId: string, subscriptionId: string, frequency: string): Promise<ApiResponse> => {
    if (isElectron()) {
      return window.halo.appUpdateFrequency({ appId, subscriptionId, frequency })
    }
    return httpRequest('POST', `/api/apps/${appId}/frequency`, { subscriptionId, frequency })
  },

  appUpdateOverrides: async (appId: string, overrides: Record<string, unknown>): Promise<ApiResponse> => {
    if (isElectron()) {
      return window.halo.appUpdateOverrides({ appId, overrides })
    }
    // JSON serialization strips `undefined` values. Convert them to `null` so the server
    // can apply JSON Merge Patch semantics (null = delete key, e.g. reset model to global).
    const patch: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(overrides)) {
      patch[key] = value === undefined ? null : value
    }
    return httpRequest('PATCH', `/api/apps/${appId}/overrides`, patch)
  },

  appListTags: async (type: import('../../shared/apps/app-tags').TaggableAppType): Promise<ApiResponse<import('../../shared/apps/app-tags').TagCount[]>> => {
    if (isElectron()) return window.halo.appListTags(type)
    return httpRequest('GET', `/api/apps/tags?type=${encodeURIComponent(type)}`)
  },

  appRenameTag: async (input: import('../../shared/apps/app-tags').RenameTagInput): Promise<ApiResponse<{ changed: number }>> => {
    if (isElectron()) return window.halo.appRenameTag(input)
    return httpRequest('POST', '/api/apps/tags/rename', { ...input })
  },

  appUpdateSpec: async (appId: string, specPatch: Record<string, unknown>): Promise<ApiResponse> => {
    if (isElectron()) {
      return window.halo.appUpdateSpec({ appId, specPatch })
    }
    return httpRequest('PATCH', `/api/apps/${appId}/spec`, specPatch)
  },

  /** The author's version a digital human's upgrades compare against; null when none is recorded. */
  appGetAuthorSpec: async (appId: string): Promise<ApiResponse<AppSpec | null>> => {
    if (isElectron()) return window.halo.appGetAuthorSpec(appId)
    return httpRequest('GET', `/api/apps/${encodeURIComponent(appId)}/author-spec`)
  },

  appAdoptAuthorVersion: async (appId: string, entryId: string, fields: string[]): Promise<ApiResponse<ActivityEntry>> => {
    if (isElectron()) return window.halo.appAdoptAuthorVersion({ appId, entryId, fields })
    return httpRequest('POST', `/api/apps/${encodeURIComponent(appId)}/activity/${encodeURIComponent(entryId)}/adopt-author-version`, { fields })
  },

  appGrantPermission: async (appId: string, permission: string): Promise<ApiResponse> => {
    if (isElectron()) {
      return window.halo.appGrantPermission({ appId, permission })
    }
    return httpRequest('POST', `/api/apps/${appId}/permissions/grant`, { permission })
  },

  appRevokePermission: async (appId: string, permission: string): Promise<ApiResponse> => {
    if (isElectron()) {
      return window.halo.appRevokePermission({ appId, permission })
    }
    return httpRequest('POST', `/api/apps/${appId}/permissions/revoke`, { permission })
  },

  appSetUpgradeStrategy: async (
    appId: string,
    strategy: 'auto' | 'notify' | 'manual',
  ): Promise<ApiResponse> => {
    if (isElectron()) {
      return window.halo.appSetUpgradeStrategy({ appId, strategy })
    }
    return httpRequest('POST', `/api/apps/${appId}/upgrade-strategy`, { strategy })
  },

  // App Import / Export
  appExportSpec: async (appId: string): Promise<ApiResponse<{ yaml: string; filename: string }>> => {
    if (isElectron()) {
      return window.halo.appExportSpec(appId)
    }
    return httpRequest('GET', `/api/apps/${appId}/export-spec`)
  },

  appImportSpec: async (input: { spaceId: string; yamlContent: string; userConfig?: Record<string, unknown> }): Promise<ApiResponse> => {
    if (isElectron()) {
      return window.halo.appImportSpec(input)
    }
    return httpRequest('POST', '/api/apps/import-spec', input as Record<string, unknown>)
  },

  appOpenSkillFolder: async (appId: string): Promise<ApiResponse> => {
    if (isElectron()) {
      return window.halo.appOpenSkillFolder(appId)
    }
    // No filesystem access in web mode
    return { success: false, error: 'Not supported outside Electron' }
  },

  appDeriveSkillCommandName: async (name: string): Promise<ApiResponse<string>> => {
    if (isElectron()) {
      return window.halo.appDeriveSkillCommandName(name)
    }
    return httpRequest('GET', `/api/skills/command-name?name=${encodeURIComponent(name)}`)
  },

  appGetDataPath: async (appId: string): Promise<ApiResponse<{ path: string }>> => {
    if (isElectron()) {
      return window.halo.appGetDataPath(appId)
    }
    // No filesystem access in web mode
    return { success: false, error: 'Not supported outside Electron' }
  },

  appListAvailableSkills: async (appId: string): Promise<ApiResponse<AvailableSkill[]>> => {
    if (isElectron()) {
      return window.halo.appListAvailableSkills(appId)
    }
    return httpRequest('GET', `/api/apps/${appId}/available-skills`)
  },

  appListAvailableSkillsForSpace: async (spaceId: string): Promise<ApiResponse<AvailableSkill[]>> => {
    if (isElectron()) {
      return window.halo.appListAvailableSkillsForSpace(spaceId)
    }
    return httpRequest('GET', `/api/spaces/${spaceId}/available-skills`)
  },

  appListEffectiveMcpApps: async (spaceId: string): Promise<ApiResponse<InstalledApp[]>> => {
    if (isElectron()) {
      return window.halo.appListEffectiveMcpApps(spaceId)
    }
    return httpRequest('GET', `/api/spaces/${spaceId}/effective-mcp-apps`)
  },

  appOpenDataFolder: async (appId: string): Promise<ApiResponse> => {
    if (isElectron()) {
      return window.halo.appOpenDataFolder(appId)
    }
    // No filesystem access in web mode
    return { success: false, error: 'Not supported outside Electron' }
  },

  appClearMemory: async (appId: string): Promise<ApiResponse<{ filesRemoved: number }>> => {
    if (isElectron()) {
      return window.halo.appClearMemory(appId)
    }
    return httpRequest('POST', `/api/apps/${appId}/clear-memory`)
  },

  appGetMemoryStatus: async (appId: string): Promise<ApiResponse<MemoryStatus>> => {
    if (isElectron()) {
      return window.halo.appGetMemoryStatus(appId)
    }
    return httpRequest('GET', `/api/apps/${appId}/memory`)
  },

  appConsolidateMemory: async (appId: string): Promise<ApiResponse<{ started: boolean; reason?: string }>> => {
    if (isElectron()) {
      return window.halo.appConsolidateMemory(appId)
    }
    return httpRequest('POST', `/api/apps/${appId}/memory/consolidate`)
  },

  appReminderCounts: async (appIds: string[]): Promise<ApiResponse<ReminderCounts[]>> => {
    if (isElectron()) return window.halo.appReminderCounts(appIds)
    return httpRequest('POST', '/api/apps/reminder-counts', { appIds })
  },

  appListReminders: async (appId: string): Promise<ApiResponse<ConversationReminderView[]>> => {
    if (isElectron()) {
      return window.halo.appListReminders(appId)
    }
    return httpRequest('GET', `/api/apps/${appId}/reminders`)
  },

  appCancelReminder: async (appId: string, reminderId: string): Promise<ApiResponse> => {
    if (isElectron()) {
      return window.halo.appCancelReminder({ appId, reminderId })
    }
    return httpRequest('DELETE', `/api/apps/${appId}/reminders/${encodeURIComponent(reminderId)}`)
  },

  appMoveSpace: async (appId: string, newSpaceId: string | null): Promise<ApiResponse> => {
    if (isElectron()) {
      return window.halo.appMoveSpace({ appId, newSpaceId })
    }
    return httpRequest('POST', `/api/apps/${appId}/move-space`, { newSpaceId })
  },

  // App Chat
  // conversationId addresses a specific native/local session; omit for the app's
  // native default session.
  appChatSend: async (request: { appId: string; spaceId: string; message: string; images?: ImageAttachment[]; thinkingEnabled?: boolean; reasoningEffort?: ReasoningEffortLevel; canvasContext?: CanvasContext; references?: ContentReference[]; conversationId?: string; teamContext?: unknown; trackInput?: boolean }): Promise<ApiResponse<import('../../shared/apps/app-types').AppChatSendReceipt>> => {
    // Subscribe to agent events so remote/Capacitor clients receive streaming updates.
    // The view also subscribes on mount (via useConversationDetail), but the API-level
    // subscription mirrors sendMessage's pattern and ensures coverage if the API is
    // called before the view mounts (e.g. programmatic triggers).
    if (!isElectron()) {
      subscribeToConversation(request.conversationId ?? getAppChatConversationId(request.appId))
    }

    if (isElectron()) {
      return window.halo.appChatSend(request)
    }
    // A body field, not a custom header: an older host must still parse the
    // request, and CORS preflight cannot reject it. Attribution only.
    const { conversationId } = request
    return httpRequest<import('../../shared/apps/app-types').AppChatSendReceipt>('POST', `/api/apps/${request.appId}/chat/send`, {
      ...request,
      clientSource: isCapacitor() ? 'mobile_app' : 'remote_web',
    } as unknown as Record<string, unknown>, conversationId && parseTeamSessionKey(conversationId)
      ? receipt => receipt?.conversationId === conversationId
      : undefined)
  },

  remoteChatReceipts: async (keys: import('../../shared/apps/app-types').AppChatInputKey[]): Promise<ApiResponse<import('../../shared/apps/app-types').AppChatInputReceipt[]>> =>
    httpRequest('POST', '/api/apps/chat/receipts', { keys }),

  appChatStop: async (appId: string, conversationId?: string): Promise<ApiResponse> => {
    if (isElectron()) {
      return window.halo.appChatStop(appId, conversationId)
    }
    return httpRequest('POST', `/api/apps/${appId}/chat/stop`, { conversationId })
  },

  // Add a message to the turn a digital human is running. delivered is false when
  // no turn was in flight to take it — the caller sends it as a new message —
  // and stopped says the user stopped that turn, so the text goes back to them.
  appChatInject: async (input: AppChatInjectRequest): Promise<ApiResponse<AppChatInjectResult>> => {
    if (isElectron()) {
      return window.halo.appChatInject(input)
    }
    const refusal = input.images?.length && liveImageRefusal()
    if (refusal) return refusal
    return httpRequest<AppChatInjectResult>('POST', `/api/apps/${input.appId}/chat/inject`, {
      conversationId: input.conversationId,
      message: input.message,
      ...(input.references ? { references: input.references } : {}),
      ...(input.images ? { images: input.images } : {}),
      clientSource: isCapacitor() ? 'mobile_app' : 'remote_web',
    }, result => typeof result?.delivered === 'boolean')
  },

  // Take back a message still waiting behind a turn that serves someone else
  // (`afterTurn` from appChatInject); withdrawn is false once its turn began.
  appChatWithdraw: async (input: import('../../shared/apps/app-types').AppChatWithdrawRequest): Promise<ApiResponse<import('../../shared/apps/app-types').AppChatWithdrawResult>> => {
    if (isElectron()) {
      return window.halo.appChatWithdraw(input)
    }
    return httpRequest('POST', `/api/apps/${input.appId}/chat/withdraw`, { conversationId: input.conversationId, message: input.message, correlationId: input.correlationId })
  },

  appChatStatus: async (appId: string, conversationId?: string): Promise<ApiResponse<{ isGenerating: boolean; conversationId: string; servesOther?: 'colleague' | 'guest' }>> => {
    if (isElectron()) {
      return window.halo.appChatStatus(appId, conversationId)
    }
    const qs = conversationId ? `?conversationId=${encodeURIComponent(conversationId)}` : ''
    return httpRequest('GET', `/api/apps/${appId}/chat/status${qs}`)
  },

  appChatMessages: async (appId: string, spaceId: string, conversationId?: string): Promise<ApiResponse<TranscriptMessage[]> & AppChatEngineMetadata> => {
    if (isElectron()) {
      return window.halo.appChatMessages({ appId, spaceId, conversationId })
    }
    const convQs = conversationId ? `&conversationId=${encodeURIComponent(conversationId)}` : ''
    return httpRequest('GET', `/api/apps/${appId}/chat/messages?spaceId=${spaceId}${convQs}`)
  },

  /** One page of the transcript, newest first; messages carry `thoughts: null` (see appChatMessageThoughts). */
  appChatTranscript: async (input: { appId: string; spaceId: string; conversationId?: string; before?: string; limit?: number; through?: string }): Promise<ApiResponse<AppChatTranscriptPage>> => {
    if (isElectron()) {
      return window.halo.appChatTranscript(input)
    }
    const params = new URLSearchParams({ spaceId: input.spaceId })
    if (input.conversationId) params.set('conversationId', input.conversationId)
    if (input.before) params.set('before', input.before)
    if (input.limit) params.set('limit', String(input.limit))
    if (input.through) params.set('through', input.through)
    return httpRequest('GET', `/api/apps/${input.appId}/chat/transcript?${params}`)
  },

  /** The thought process of one message, loaded on demand. */
  appChatMessageThoughts: async (input: { appId: string; spaceId: string; conversationId?: string; messageId: string }): Promise<ApiResponse<Thought[]>> => {
    if (isElectron()) {
      return window.halo.appChatMessageThoughts(input)
    }
    const params = new URLSearchParams({ spaceId: input.spaceId })
    if (input.conversationId) params.set('conversationId', input.conversationId)
    return httpRequest('GET', `/api/apps/${input.appId}/chat/messages/${encodeURIComponent(input.messageId)}/thoughts?${params}`)
  },

  /**
   * A chat's running turn. With `since` (the previous answer's
   * `thoughtsRevision`, or '' at first) the thoughts are only those changed
   * since, placed by `thoughtsDelta`; without it, all of them.
   */
  appChatSessionState: async (appId: string, conversationId?: string, since?: string): Promise<ApiResponse> => {
    if (isElectron()) {
      return since === undefined
        ? window.halo.appChatSessionState(appId, conversationId)
        : window.halo.appChatSessionState(appId, conversationId, since)
    }
    const query = [
      ...(conversationId ? [`conversationId=${encodeURIComponent(conversationId)}`] : []),
      ...(since !== undefined ? [`since=${encodeURIComponent(since)}`] : []),
    ].join('&')
    return httpRequest('GET', `/api/apps/${appId}/chat/session-state${query ? `?${query}` : ''}`)
  },

  appChatClear: async (appId: string, spaceId: string, conversationId?: string): Promise<ApiResponse> => {
    if (isElectron()) {
      return window.halo.appChatClear({ appId, spaceId, conversationId })
    }
    return httpRequest('POST', `/api/apps/${appId}/chat/clear`, { spaceId, conversationId })
  },

  appChatRestart: async (appId: string): Promise<ApiResponse<{ sessionsClosed: number }>> => {
    if (isElectron()) {
      return window.halo.appChatRestart(appId)
    }
    return httpRequest('POST', `/api/apps/${appId}/chat/restart`)
  },

  appChatsClearable: async (appId: string): Promise<ApiResponse<{ total: number; im: number; teamIm: number }>> => {
    if (isElectron()) {
      return window.halo.appChatsClearable(appId)
    }
    return httpRequest('GET', `/api/apps/${appId}/chats/clearable`)
  },

  appChatsClearAll: async (appId: string): Promise<ApiResponse<{ cleared: number; failed: number }>> => {
    if (isElectron()) {
      return window.halo.appChatsClearAll(appId)
    }
    return httpRequest('POST', `/api/apps/${appId}/chats/clear-all`)
  },

  appImChatMessages: async (appId: string, spaceId: string, channel: string, chatType: 'direct' | 'group', chatId: string): Promise<ApiResponse<TranscriptMessage[]> & AppChatEngineMetadata> => {
    if (isElectron()) {
      return window.halo.appImChatMessages({ appId, spaceId, channel, chatType, chatId })
    }
    return httpRequest('GET', `/api/apps/${appId}/im-chat/messages?spaceId=${spaceId}&channel=${encodeURIComponent(channel)}&chatType=${chatType}&chatId=${encodeURIComponent(chatId)}`)
  },

  appImChatClear: async (appId: string, spaceId: string, channel: string, chatType: 'direct' | 'group', chatId: string): Promise<ApiResponse> => {
    if (isElectron()) {
      return window.halo.appImChatClear({ appId, spaceId, channel, chatType, chatId })
    }
    return httpRequest('POST', `/api/apps/${appId}/im-chat/clear`, { spaceId, channel, chatType, chatId })
  },

  appImChatStop: async (appId: string, spaceId: string, channel: string, chatType: 'direct' | 'group', chatId: string): Promise<ApiResponse<{ stopped: boolean }>> => {
    if (isElectron()) {
      return window.halo.appImChatStop({ appId, channel, chatType, chatId })
    }
    return httpRequest('POST', `/api/apps/${appId}/im-chat/stop`, { spaceId, channel, chatType, chatId })
  },

  // ── Native multi-session lifecycle ──
  // Listing and renaming reuse imSessionsList / imSessionsSetCustomName (see
  // im.api.ts); local sessions surface there with source==='local'.

  appSessionCreate: async (appId: string): Promise<ApiResponse<{ conversationId: string; record: unknown }>> => {
    if (isElectron()) {
      return window.halo.appSessionCreate({ appId })
    }
    return httpRequest('POST', `/api/apps/${appId}/sessions/create`)
  },

  appSessionFork: async (appId: string, spaceId: string, sourceConversationId: string): Promise<ApiResponse<{ conversationId: string; record: unknown }>> => {
    if (isElectron()) {
      return window.halo.appSessionFork({ appId, spaceId, sourceConversationId })
    }
    return httpRequest('POST', `/api/apps/${appId}/sessions/fork`, { spaceId, sourceConversationId })
  },

  appSessionDelete: async (appId: string, spaceId: string, conversationId: string): Promise<ApiResponse> => {
    if (isElectron()) {
      return window.halo.appSessionDelete({ appId, spaceId, conversationId })
    }
    return httpRequest('POST', `/api/apps/${appId}/sessions/delete`, { spaceId, conversationId })
  },

  // App Event Listeners
  onAppChatReceipt: (callback: (data: import('../../shared/apps/app-types').AppChatInputReceipt) => void) =>
    onEvent('app:chat-receipt', callback),

  onAppStatusChanged: (callback: (data: unknown) => void) =>
    onEvent('app:status_changed', callback),

  onAppListChanged: (callback: (data: unknown) => void) =>
    onEvent('app:list_changed', callback),

  onAppActivityEntry: (callback: (data: unknown) => void) =>
    onEvent('app:activity_entry:new', callback),

  onAppEscalationResolved: (callback: (data: unknown) => void) =>
    onEvent('app:escalation:resolved', callback),

  onAppEscalation: (callback: (data: unknown) => void) =>
    onEvent('app:escalation:new', callback),

  onAppNavigate: (callback: (data: unknown) => void) =>
    onEvent('app:navigate', callback),

  onImSessionUpdated: (callback: (data: unknown) => void) =>
    onEvent('app:im-session-updated', callback),

  /**
   * Subscribe to main-initiated IM channel instance config mutations.
   *
   * Fires when the main process writes a change to an instance's persisted
   * config without renderer involvement — currently used by the WeCom bot
   * scan-auth owner auto-claim flow. Payload: `{ instanceId, instance }`.
   */
  onImChannelInstanceUpdated: (callback: (data: unknown) => void) =>
    onEvent('im-channels:instance-updated', callback),

}
