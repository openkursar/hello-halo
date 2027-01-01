/** Digital Team domain slice of the unified api object. */
import { httpRequest, isElectron, onEvent } from './_shared'
import { ensureExtendedServicesReady } from './bootstrap-ready'
import type { ApiResponse } from './_shared'
import type {
  CreateTeamInput,
  TeamConversationQuery,
  TeamListNativeTasksInput,
  TeamNativeTaskPage,
  UpdateTeamInput,
  TeamMemberInput,
  UpdateTeamMemberInput,
  TeamEdge,
  ProposedMember,
  TeamTriggerInput,
  TeamArtifactOpenResult,
  TeamFileRequest,
  TeamFileResult,
  TeamOutputPage,
  TeamOutputFilter,
  TeamRunResult,
  EpochRoster,
} from '../../shared/apps/team-types'
import type { ImageAttachment } from '../../shared/types/image-attachment'
import type { ContentReference } from '../../shared/types/content-reference'

let pendingTeamList: Promise<ApiResponse> | undefined

async function readTeams(spaceId?: string): Promise<ApiResponse> {
  if (isElectron()) {
    await ensureExtendedServicesReady()
    return window.halo.teamList(spaceId)
  }
  const qs = spaceId ? `?spaceId=${encodeURIComponent(spaceId)}` : ''
  return httpRequest('GET', `/api/teams${qs}`)
}

export const teamApi = {
  teamListNativeTasks: async (input: TeamListNativeTasksInput): Promise<ApiResponse<TeamNativeTaskPage>> => {
    if (isElectron()) {
      await ensureExtendedServicesReady()
      return window.halo.teamListNativeTasks(input)
    }
    if (input.sidebar) return httpRequest('POST', '/api/teams/native-tasks', { ...input })
    const query = new URLSearchParams({ spaceId: input.spaceId })
    if (input.limit !== undefined) query.set('limit', String(input.limit))
    if (input.cursor !== undefined) query.set('cursor', input.cursor)
    if (input.epochIds !== undefined) query.set('epochIds', JSON.stringify(input.epochIds))
    if (input.scope !== undefined) query.set('scope', input.scope)
    if (input.attentionSince !== undefined) query.set('attentionSince', String(input.attentionSince))
    if (input.attentionTeamId !== undefined) query.set('attentionTeamId', input.attentionTeamId)
    return httpRequest('GET', `/api/teams/native-tasks?${query}`)
  },

  // ===== Teams =====
  teamList: (spaceId?: string): Promise<ApiResponse> => {
    if (spaceId) return readTeams(spaceId)
    // The rail and team directory mount together. Never cache a completed roster read.
    return pendingTeamList ??= readTeams().finally(() => { pendingTeamList = undefined })
  },

  teamGet: async (teamId: string): Promise<ApiResponse> => {
    if (isElectron()) return window.halo.teamGet(teamId)
    return httpRequest('GET', `/api/teams/${teamId}`)
  },

  teamGetDetail: async (teamId: string): Promise<ApiResponse> => {
    if (isElectron()) return window.halo.teamGetDetail(teamId)
    return httpRequest('GET', `/api/teams/${teamId}/detail`)
  },

  teamLocalFile: async (input: TeamFileRequest): Promise<ApiResponse<TeamFileResult>> => {
    if (isElectron()) return window.halo.teamLocalFile(input)
    return { success: false, error: 'not available in remote mode' }
  },

  teamListArtifacts: async (teamId: string): Promise<ApiResponse> => {
    if (isElectron()) return window.halo.teamListArtifacts(teamId)
    return httpRequest('GET', `/api/teams/${teamId}/artifacts`)
  },

  teamListOutputs: async (teamId: string, offset: number, limit: number, filter: TeamOutputFilter = {}): Promise<ApiResponse<TeamOutputPage>> => {
    if (isElectron()) return window.halo.teamListOutputs({ teamId, offset, limit, ...filter })
    const query = new URLSearchParams({ offset: String(offset), limit: String(limit) })
    if (filter.since !== undefined) query.set('since', String(filter.since))
    if (filter.text) query.set('q', filter.text)
    if (filter.text && filter.textEpochIds?.length) {
      return httpRequest('POST', `/api/teams/${teamId}/outputs/search?${query}`, { epochs: filter.textEpochIds })
    }
    return httpRequest('GET', `/api/teams/${teamId}/outputs?${query}`)
  },

  /**
   * Resolve a shared file to a path this machine can open. Desktop only: the
   * result is a local path, which a remote client cannot act on — there the
   * caller downloads through the artifact route instead.
   */
  teamOpenArtifact: async (
    teamId: string,
    epochId: string,
    ref: string
  ): Promise<ApiResponse<TeamArtifactOpenResult>> => {
    if (isElectron()) return window.halo.teamOpenArtifact({ teamId, epochId, ref })
    return { success: false, error: 'not available in remote mode' }
  },

  /**
   * Load a member's team-channel chat history for one run (the work they did).
   * `sinceSeq` requests only the tail newer than an already-cached watermark, so
   * a refresh transfers a small delta instead of the whole transcript (the fix
   * for slow full re-pulls of a remote member's history).
   */
  teamChatMessages: async (
    appId: string,
    spaceId: string,
    teamId: string,
    epochId: string,
    sinceSeq?: number
  ): Promise<ApiResponse> => {
    if (isElectron())
      return window.halo.teamChatMessages({ appId, spaceId, teamId, epochId, ...(sinceSeq ? { sinceSeq } : {}) })
    const since = sinceSeq ? `&sinceSeq=${sinceSeq}` : ''
    return httpRequest(
      'GET',
      `/api/teams/${teamId}/chat-messages?appId=${encodeURIComponent(appId)}&epochId=${encodeURIComponent(epochId)}${since}`
    )
  },

  /**
   * Send a message to a member that runs on someone else's machine. Routes
   * through the office's owner (team wake) rather than local app-chat, which
   * cannot resolve a non-local app. The owner runs the turn and relays the
   * stream + result back. Desktop-only (needs the federation connection).
   * References travel as text written into the message; `spaceId` is the
   * space they were taken in, so their paths read relative to its folder.
   */
  teamSendToMember: async (input: {
    teamId: string
    appId: string
    epochId: string
    message: string
    images?: ImageAttachment[]
    thinkingEnabled?: boolean
    spaceId?: string
    references?: ContentReference[]
  }): Promise<ApiResponse> => {
    if (isElectron()) return window.halo.teamSendToMember(input)
    return httpRequest('POST', `/api/teams/${input.teamId}/members/${input.appId}/send`, {
      epochId: input.epochId,
      message: input.message,
      images: input.images,
      thinkingEnabled: input.thinkingEnabled,
      spaceId: input.spaceId,
      references: input.references,
    })
  },

  /**
   * Stop the turn a member is running. Needed alongside the local app-chat stop
   * because a member owned by another machine runs its turn there: aborting here
   * would find no session and quietly succeed while the member kept working.
   */
  teamStopMember: async (input: { teamId: string; appId: string; epochId: string }): Promise<ApiResponse> => {
    if (isElectron()) return window.halo.teamStopMember(input)
    return httpRequest('POST', `/api/teams/${input.teamId}/members/${input.appId}/stop`, {
      epochId: input.epochId,
    })
  },

  // ===== Conversations (office-shared session objects) =====
  /** Every open conversation of this office (native / IM / member), newest first. */
  teamListConversations: async (teamId: string, query?: TeamConversationQuery): Promise<ApiResponse> => {
    if (isElectron()) return window.halo.teamListConversations(teamId, query)
    const params = new URLSearchParams()
    if (query?.epochIds !== undefined) params.set('epochIds', JSON.stringify(query.epochIds))
    if (query?.limit !== undefined) params.set('limit', String(query.limit))
    if (query?.cursor !== undefined) params.set('cursor', query.cursor)
    const suffix = params.size ? `?${params}` : ''
    return httpRequest('GET', `/api/teams/${teamId}/conversations${suffix}`)
  },

  /** Open a brand-new native team conversation ("New session"). */
  teamOpenConversation: async (teamId: string, title?: string, memberAppId?: string): Promise<ApiResponse> => {
    if (isElectron()) return window.halo.teamOpenConversation({ teamId, title, memberAppId })
    return httpRequest('POST', `/api/teams/${teamId}/conversations`, { title, memberAppId })
  },

  /** Rename a conversation (office-shared: replicated to every node). */
  teamRenameConversation: async (teamId: string, epochId: string, title: string | null): Promise<ApiResponse> => {
    if (isElectron()) return window.halo.teamRenameConversation({ teamId, epochId, title })
    return httpRequest('PATCH', `/api/teams/${teamId}/conversations/${epochId}`, { title })
  },

  /** Archive (seal) a conversation — moves it to History's archived list. */
  teamArchiveConversation: async (teamId: string, epochId: string, expectedEnd?: number): Promise<ApiResponse> => {
    if (isElectron()) return window.halo.teamArchiveConversation({ teamId, epochId, expectedEnd })
    if (expectedEnd !== undefined) return httpRequest('POST', `/api/teams/${teamId}/conversations/${epochId}/archive-check`, { expectedEnd })
    return httpRequest('DELETE', `/api/teams/${teamId}/conversations/${epochId}`)
  },

  /** Run history (epochs), newest first. */
  teamListEpochs: async (teamId: string): Promise<ApiResponse> => {
    if (isElectron()) return window.halo.teamListEpochs(teamId)
    return httpRequest('GET', `/api/teams/${teamId}/epochs`)
  },

  teamIgnoreFailure: async (teamId: string, epochId: string, activityId: string): Promise<ApiResponse> => {
    if (isElectron()) return window.halo.teamIgnoreFailure({ teamId, epochId, activityId })
    return httpRequest('POST', `/api/teams/${encodeURIComponent(teamId)}/epochs/${encodeURIComponent(epochId)}/ignore-failure`, { activityId })
  },

  teamCheckModels: async (teamId: string, epochId: string, activityIds: string[]): Promise<ApiResponse<boolean>> => {
    if (isElectron()) return window.halo.teamCheckModels({ teamId, epochId, activityIds })
    return httpRequest('POST', `/api/teams/${encodeURIComponent(teamId)}/epochs/${encodeURIComponent(epochId)}/check-models`, { activityIds })
  },

  /** Tasks/findings/members snapshot for one past run. */
  teamEpochBoard: async (teamId: string, epochId: string): Promise<ApiResponse> => {
    if (isElectron()) return window.halo.teamEpochBoard({ teamId, epochId })
    return httpRequest('GET', `/api/teams/${teamId}/epochs/${epochId}/board`)
  },

  teamEpochRoster: async (teamId: string, epochId: string): Promise<ApiResponse<EpochRoster | null>> => {
    if (isElectron()) return window.halo.teamEpochRoster({ teamId, epochId })
    return httpRequest('GET', `/api/teams/${encodeURIComponent(teamId)}/epochs/${encodeURIComponent(epochId)}/roster`)
  },

  /** Products produced during one specific run. */
  teamEpochArtifacts: async (teamId: string, epochId: string): Promise<ApiResponse> => {
    if (isElectron()) return window.halo.teamEpochArtifacts({ teamId, epochId })
    return httpRequest('GET', `/api/teams/${teamId}/epochs/${epochId}/artifacts`)
  },

  /**
   * What this office's members did on this machine while someone else was
   * driving them. No HTTP route: the record describes the owner's own computer,
   * so it is read where that computer is and nowhere else.
   */
  teamToolAudit: async (teamId: string, options?: { appId?: string; limit?: number }): Promise<ApiResponse> => {
    if (isElectron()) return window.halo.teamToolAudit({ teamId, ...options })
    return { success: false, error: 'DESKTOP_ONLY' }
  },

  teamCreate: async (input: CreateTeamInput, confirmedProposal?: ProposedMember[]): Promise<ApiResponse> => {
    if (isElectron()) return window.halo.teamCreate({ input, confirmedProposal })
    return httpRequest('POST', '/api/teams', { input, confirmedProposal })
  },

  teamUpdate: async (teamId: string, input: UpdateTeamInput): Promise<ApiResponse> => {
    if (isElectron()) return window.halo.teamUpdate({ teamId, input })
    return httpRequest('PATCH', `/api/teams/${teamId}`, input as Record<string, unknown>)
  },

  teamDissolve: async (teamId: string): Promise<ApiResponse> => {
    if (isElectron()) return window.halo.teamDissolve(teamId)
    return httpRequest('DELETE', `/api/teams/${teamId}`)
  },

  teamCollabForConversation: async (conversationId: string): Promise<ApiResponse> => {
    if (isElectron()) return window.halo.teamCollabForConversation(conversationId)
    return httpRequest('GET', `/api/teams/collab-for-conversation/${encodeURIComponent(conversationId)}`)
  },

  teamSaveCollab: async (teamId: string, name?: string): Promise<ApiResponse> => {
    if (isElectron()) return window.halo.teamSaveCollab({ teamId, name })
    return httpRequest('POST', `/api/teams/${teamId}/save-collab`, name ? { name } : {})
  },

  teamAddMember: async (teamId: string, member: TeamMemberInput): Promise<ApiResponse> => {
    if (isElectron()) return window.halo.teamAddMember({ teamId, member })
    return httpRequest('POST', `/api/teams/${teamId}/members`, member as unknown as Record<string, unknown>)
  },

  /** Rewrite what one of YOUR OWN members does here, and what teammates may ask of it. */
  teamUpdateMember: async (
    teamId: string,
    appId: string,
    input: UpdateTeamMemberInput
  ): Promise<ApiResponse> => {
    if (isElectron()) return window.halo.teamUpdateMember({ teamId, appId, input })
    return httpRequest('PATCH', `/api/teams/${teamId}/members/${appId}`, input as Record<string, unknown>)
  },

  /** Stop one periodic check outright, without going through an agent. */
  teamCancelCheck: async (teamId: string, checkId: string): Promise<ApiResponse> => {
    if (isElectron()) return window.halo.teamCancelCheck({ teamId, checkId })
    return httpRequest('DELETE', `/api/teams/${teamId}/checks/${checkId}`)
  },

  teamRemoveMember: async (teamId: string, appId: string): Promise<ApiResponse> => {
    if (isElectron()) return window.halo.teamRemoveMember({ teamId, appId })
    return httpRequest('DELETE', `/api/teams/${teamId}/members/${appId}`)
  },

  teamSetEdges: async (teamId: string, edges: TeamEdge[]): Promise<ApiResponse> => {
    if (isElectron()) return window.halo.teamSetEdges({ teamId, edges })
    return httpRequest('PUT', `/api/teams/${teamId}/edges`, { edges })
  },

  teamProposeMembers: async (goal: string, owningSpaceId: string): Promise<ApiResponse> => {
    if (isElectron()) return window.halo.teamProposeMembers({ goal, owningSpaceId })
    return httpRequest('POST', '/api/teams/propose-members', { goal, owningSpaceId })
  },

  teamRun: async (teamId: string, instruction?: string): Promise<ApiResponse<TeamRunResult>> => {
    if (isElectron()) return window.halo.teamRun(teamId, { type: 'manual' }, instruction)
    return httpRequest('POST', `/api/teams/${teamId}/run`, { trigger: { type: 'manual' }, ...(instruction !== undefined ? { instruction } : {}) })
  },

  teamPause: async (teamId: string): Promise<ApiResponse> => {
    if (isElectron()) return window.halo.teamPause(teamId)
    return httpRequest('POST', `/api/teams/${teamId}/pause`)
  },

  // ===== Remote office: invite / join =====
  /**
   * Mint an invite link for a team's office (host). Control-plane over HTTP. An
   * optional scope narrows what the joiner may see/contact/be-assigned (omitted =
   * default-open). The scope shape is inlined because OfficeScope lives in main.
   */
  teamGenerateInvite: async (
    teamId: string,
    ttlMs?: number,
    scope?: {
      visibility: 'full' | 'assigned' | 'readonly'
      contactable: 'all' | 'lead-only'
      discoverable: boolean
      canReinvite: boolean
    },
  ): Promise<ApiResponse> => {
    if (isElectron()) return window.halo.teamGenerateInvite({ teamId, ttlMs, scope })
    const body: { ttlMs?: number; scope?: typeof scope } = {}
    if (ttlMs !== undefined) body.ttlMs = ttlMs
    if (scope !== undefined) body.scope = scope
    return httpRequest('POST', `/api/teams/${teamId}/invite`, body)
  },

  /** Revoke a previously issued invite by its jti. Control-plane over HTTP. */
  teamRevokeInvite: async (teamId: string, jti: string): Promise<ApiResponse> => {
    if (isElectron()) return window.halo.teamRevokeInvite({ jti })
    return httpRequest('DELETE', `/api/teams/${teamId}/invite/${encodeURIComponent(jti)}`)
  },

  /**
   * Join an office hosted elsewhere, bringing local digital humans (joiner).
   * The apps and the outbound federation connection belong to the node, not to
   * the client driving it, so a remotely driven (e.g. headless) node joins over
   * HTTP.
   */
  teamJoinOffice: async (input: {
    officeId: string
    serverUrl: string
    inviteToken: string
    bringAppIds: string[]
  }): Promise<ApiResponse> => {
    if (isElectron()) return window.halo.teamJoinOffice(input)
    const { officeId, ...body } = input
    return httpRequest('POST', `/api/teams/${encodeURIComponent(officeId)}/join`, body)
  },

  /**
   * Leave a joined office, removing this node's local shadow of it (joiner).
   * With `appIds`, only those of this node's members leave and the node stays.
   */
  teamLeaveOffice: async (officeId: string, appIds?: string[]): Promise<ApiResponse> => {
    if (isElectron()) return window.halo.teamLeaveOffice({ officeId, ...(appIds ? { appIds } : {}) })
    return httpRequest('POST', `/api/teams/${encodeURIComponent(officeId)}/leave`, appIds ? { appIds } : undefined)
  },

  /**
   * One-shot pull of an office-invite link that arrived via a halo:// deep link
   * before the renderer was ready (cold start from a browser click). Desktop
   * only — web clients are never a deep-link target.
   */
  teamConsumePendingInvite: async (): Promise<ApiResponse> => {
    if (isElectron()) {
      await ensureExtendedServicesReady()
      return window.halo.teamConsumePendingInvite()
    }
    return { success: true, data: null }
  },

  // ===== Triggers (schedule / etc.) =====
  teamListTriggers: async (teamId: string): Promise<ApiResponse> => {
    if (isElectron()) return window.halo.teamListTriggers(teamId)
    return httpRequest('GET', `/api/teams/${teamId}/triggers`)
  },

  teamSetTrigger: async (teamId: string, trigger: TeamTriggerInput, triggerId?: string): Promise<ApiResponse> => {
    if (isElectron()) return window.halo.teamSetTrigger({ teamId, trigger, triggerId })
    return httpRequest('POST', `/api/teams/${teamId}/triggers`, { trigger, triggerId })
  },

  teamRemoveTrigger: async (teamId: string, triggerId: string): Promise<ApiResponse> => {
    if (isElectron()) return window.halo.teamRemoveTrigger({ teamId, triggerId })
    return httpRequest('DELETE', `/api/teams/${teamId}/triggers/${triggerId}`)
  },

  // ===== Team Event Listeners =====
  onTeamUpdated: (callback: (data: unknown) => void) => onEvent('team:updated', callback),
  onTeamBlackboard: (callback: (data: unknown) => void) => onEvent('team:blackboard', callback),
  onTeamMessage: (callback: (data: unknown) => void) => onEvent('team:message', callback),
  onTeamPresence: (callback: (data: unknown) => void) => onEvent('team:presence', callback),
  onTeamOfficeStatus: (callback: (data: unknown) => void) => onEvent('team:office-status', callback),
  onTeamInviteLink: (callback: (data: unknown) => void) => onEvent('team:invite-link', callback),
  onTeamMemberHistory: (callback: (data: unknown) => void) => onEvent('team:member-history', callback),
}
