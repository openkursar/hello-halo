/**
 * createConversationsSlice — conversations slice of the chat store.
 */
import type { ChatSlice, ChatState } from './internal'
import { api, createEmptySpaceState } from './internal'
import type { Conversation, ConversationMeta } from './internal'
import { readTransition } from './task-read'
import { listPatch, notifyStarViews, refreshStarIndex, startStarRead, starPatch } from './stars'
import { categoryScope, saveOrganizationAction } from '../conversation-categories.store'
import { useNotificationStore } from '../notification.store'
import { useGoalStore } from '../goal.store'
import { useThinkingLevelStore } from '../thinking-level.store'
import { useGoalUiStore } from '../goal-ui.store'
import { forgetReturnedInputs } from '../returned-inputs.store'
import { cacheConversation } from './backend/cache'
import { deleteAppChatSession, digitalHumanSpaceId, backendFor, openOnce } from './backend'
import i18n from '../../i18n'
import { recoverSessionState } from './backend/recover'

/**
 * Optimistically write a conversation's knowledgeBaseIds into the cache, then
 * persist via updateConversation. On failure the previous value is restored;
 * the response seeds the cache when the conversation wasn't cached yet (a new
 * chat exists only as meta until selected) so chips render.
 */
async function persistKnowledgeBaseIds(
  spaceId: string,
  conversationId: string,
  ids: string[],
  set: (fn: (state: ChatState) => Partial<ChatState>) => void,
  get: () => ChatState
): Promise<void> {
  const prev = get().conversationCache.get(conversationId)?.knowledgeBaseIds
  const writeCache = (value: string[] | undefined) => {
    set((state) => {
      const newCache = new Map(state.conversationCache)
      const conversation = newCache.get(conversationId)
      if (conversation) newCache.set(conversationId, { ...conversation, knowledgeBaseIds: value })
      return { conversationCache: newCache }
    })
  }
  writeCache(ids)
  const stars = startStarRead(spaceId, conversationId)
  try {
    const res = await api.updateConversation(spaceId, conversationId, { knowledgeBaseIds: ids })
    if (!res.success) {
      writeCache(prev)
      return
    }
    if (res.data && !get().conversationCache.has(conversationId)) {
      set((state) => {
        const newCache = new Map(state.conversationCache)
        newCache.set(conversationId, stars.merge(res.data as Conversation))
        return { conversationCache: newCache }
      })
    }
  } catch (err) {
    console.error('[ChatStore] persistKnowledgeBaseIds error:', err)
    writeCache(prev)
  } finally {
    stars.close()
  }
}

/** Where a conversation lives, for the verbs that are not handed a space. */
function refFor(state: ChatState, conversationId: string): { spaceId: string; conversationId: string } | null {
  const cached = state.conversationCache.get(conversationId)
  const spaceId = cached?.spaceId
    ?? [...state.spaceStates].find(([, ss]) => ss.conversations.some(c => c.id === conversationId))?.[0]
    ?? digitalHumanSpaceId(state, conversationId)
  return spaceId ? { spaceId, conversationId } : null
}

/** Title of a new conversation until its first message names it, in the UI language. */
function defaultConversationTitle(now: Date): string {
  const time = `${now.getMonth() + 1}-${now.getDate()} ${now.getHours()}:${String(now.getMinutes()).padStart(2, '0')}`
  return i18n.t('Chat {{time}}', { time })
}

function warnNoSpace(action: string, conversationId: string): void {
  console.warn(`[ChatStore] ${action}: space of ${conversationId} unknown, skipped`)
}

export const createConversationsSlice: ChatSlice<'setCurrentSpace' | 'openConversation' | 'loadEarlierMessages' | 'ensureMessageLoaded' | 'refreshConversation' | 'recoverRunningTurn' | 'clearConversation' | 'deleteAppChatSession' | 'loadConversations' | 'preloadAllSpaceConversations' | 'createConversation' | 'selectConversation' | 'deleteConversation' | 'renameConversation' | 'toggleStarConversation' | 'setConversationModel' | 'setConversationReasoningEffort' | 'attachKnowledgeBase' | 'detachKnowledgeBase'> = (set, get) => ({
  setCurrentSpace: (spaceId: string) => {
    set({ currentSpaceId: spaceId })
  },

  // Load conversations for a space (returns lightweight metadata)
  loadConversations: async (spaceId) => {
    const stars = startStarRead(spaceId)
    try {
      set({ isLoading: true })

      const response = await api.listConversations(spaceId)

      if (response.success && response.data) {
        const conversations = response.data as ConversationMeta[]
        set(state => listPatch(state, spaceId, stars.changes.size ? conversations.map(stars.merge) : conversations))
        return true
      }
      return false
    } catch (error) {
      console.error('Failed to load conversations:', error)
      return false
    } finally {
      stars.close()
      set({ isLoading: false })
    }
  },

  // Preload conversation metadata for all spaces (background, non-blocking).
  // Ensures PULSE can see starred conversations from spaces the user hasn't visited yet.
  preloadAllSpaceConversations: (spaceIds: string[]) => {
    const { spaceStates } = get()
    const unloaded = spaceIds.filter(id => !spaceStates.has(id))
    if (unloaded.length === 0) return

    // Fire-and-forget: load each unloaded space in parallel
    for (const spaceId of unloaded) {
      const stars = startStarRead(spaceId)
      api.listConversations(spaceId)
        .then((response) => {
          if (response.success && response.data) {
            const conversations = response.data as ConversationMeta[]
            set((state) => {
              // Don't overwrite if another load already populated this space
              if (state.spaceStates.has(spaceId)) return state
              return listPatch(state, spaceId, stars.changes.size ? conversations.map(stars.merge) : conversations)
            })
          }
        })
        .catch((err) => console.error(`[ChatStore] Preload failed for space ${spaceId}:`, err))
        .finally(stars.close)
    }
  },

  // Create new conversation
  createConversation: async (spaceId) => {
    try {
      // A new conversation starts at the last level picked anywhere, like its
      // model; set at creation so the warm-up below spawns the session at it.
      const lastLevel = useThinkingLevelStore.getState().level ?? undefined
      const response = await api.createConversation(spaceId, defaultConversationTitle(new Date()), lastLevel)

      if (response.success && response.data) {
        const newConversation = response.data as Conversation

        // Extract metadata for the list
        const meta: ConversationMeta = {
          id: newConversation.id,
          spaceId: newConversation.spaceId,
          title: newConversation.title,
          createdAt: newConversation.createdAt,
          updatedAt: newConversation.updatedAt,
          messageCount: newConversation.messages?.length || 0,
          preview: undefined,
          engineId: newConversation.engineId
        }

        set((state) => {
          const newSpaceStates = new Map(state.spaceStates)
          const existingState = newSpaceStates.get(spaceId) || createEmptySpaceState()

          // Starting a regular conversation also leaves any digital-human selection.
          newSpaceStates.set(spaceId, {
            conversations: [meta, ...existingState.conversations],
            currentConversationId: newConversation.id
          })

          // A new conversation is complete; it enters the cache as the newest entry.
          return { spaceStates: newSpaceStates, conversationCache: cacheConversation(state, newConversation) }
        })

        // Warm up V2 Session for new conversation - non-blocking
        // This ensures first message doesn't have cold start delay
        try {
          api.ensureSessionWarm(spaceId, newConversation.id)
            .catch((error) => console.error('[ChatStore] Session warm up failed:', error))
        } catch (error) {
          console.error('[ChatStore] Failed to trigger session warm up:', error)
        }

        // Knowledge bases (space bindings + default KB) are snapshotted onto the
        // conversation by the main process at creation, so newConversation already
        // carries knowledgeBaseIds — no renderer-side attach needed.
        return newConversation
      }

      return null
    } catch (error) {
      console.error('Failed to create conversation:', error)
      return null
    }
  },

  // Select conversation (changes pointer, loads full conversation on-demand)
  selectConversation: async (conversationId) => {
    let { currentSpaceId } = get()
    if (!currentSpaceId) return

    let spaceState = get().spaceStates.get(currentSpaceId)
    if (!spaceState) return

    let conversationMeta = spaceState.conversations.find((c) => c.id === conversationId)

    // Conversation may have been created remotely — reload and retry
    if (!conversationMeta) {
      console.log(`[ChatStore] selectConversation: meta not found for ${conversationId}, reloading space ${currentSpaceId}`)
      await get().loadConversations(currentSpaceId)
      spaceState = get().spaceStates.get(currentSpaceId)
      if (!spaceState) return
      conversationMeta = spaceState.conversations.find((c) => c.id === conversationId)

      if (!conversationMeta) {
        // An unavailable or incomplete index is not proof of deletion. Main owns gone checks.
        console.warn(`[ChatStore] Cannot select conversation ${conversationId} in space ${currentSpaceId}: metadata unavailable; task state retained`)
        return
      }
    }

    // Update the pointer, and move a pending finish/error into the task
    // panel's read grace period (persisted once set() resolves).
    let persistRead: (() => void) | undefined

    set((state) => {
      const newSpaceStates = new Map(state.spaceStates)
      const latestSpaceState = newSpaceStates.get(currentSpaceId!)
      if (!latestSpaceState) return state
      newSpaceStates.set(currentSpaceId!, {
        ...latestSpaceState,
        currentConversationId: conversationId,
        // Explicitly picking a regular conversation exits digital-human mode.
        selectedAppChat: null,
        selectedTeamChat: null
      })

      let meta: ConversationMeta | undefined
      for (const [, ss] of state.spaceStates) {
        meta = ss.conversations.find(c => c.id === conversationId)
        if (meta) break
      }
      const read = readTransition(state, conversationId, {
        spaceId: meta?.spaceId || currentSpaceId!,
        title: meta?.title || 'Conversation'
      })
      persistRead = read?.persist
      return { spaceStates: newSpaceStates, ...read?.patch }
    })

    persistRead?.()

    // Ensure store-level cleanup is scheduled (independent of sidebar mount state)
    get().cleanupPulseReadAt()

    // Read it in (if not cached), pick up a running turn, warm the session.
    await openOnce({ set, get }, { spaceId: currentSpaceId, conversationId })
  },

  // Older page of a paged conversation (digital-human transcripts).
  loadEarlierMessages: async (conversationId) => {
    const ref = refFor(get(), conversationId)
    if (!ref) return warnNoSpace('loadEarlierMessages', conversationId)
    await backendFor(conversationId).loadEarlier({ set, get }, ref)
  },

  ensureMessageLoaded: async (conversationId, messageId) => {
    const ref = refFor(get(), conversationId)
    if (!ref) return warnNoSpace('ensureMessageLoaded', conversationId)
    await backendFor(conversationId).loadThrough({ set, get }, ref, messageId)
  },

  // Reconnect: events during the gap are gone, so re-read the conversation and
  // settle a turn the page still believes is running but the backend finished.
  refreshConversation: async (conversationId) => {
    const ref = refFor(get(), conversationId)
    if (!ref) return warnNoSpace('refreshConversation', conversationId)
    await backendFor(conversationId).refresh({ set, get }, ref)
    await get().recoverRunningTurn(conversationId, { spaceId: ref.spaceId })
  },

  recoverRunningTurn: async (conversationId, resume) => {
    if (!get().sessions.get(conversationId)?.isGenerating) return
    await recoverSessionState({ set, get }, conversationId, resume)
  },

  clearConversation: async (conversationId) => {
    const ref = refFor(get(), conversationId)
    const backend = backendFor(conversationId)
    if (!ref || !backend.clear) {
      console.warn(`[ChatStore] clearConversation: nothing to clear for ${conversationId} (${ref ? 'not clearable' : 'space unknown'})`)
      return false
    }
    return backend.clear({ set, get }, ref)
  },

  deleteAppChatSession: (appId, spaceId, conversationId) =>
    deleteAppChatSession({ set, get }, { appId, spaceId, conversationId }),

  openConversation: async (conversationId, options) => {
    const ref = refFor(get(), conversationId)
    if (!ref) {
      warnNoSpace('openConversation', conversationId)
      // Recorded so a page waiting for this conversation stops showing it as loading.
      set((state) => {
        const errors = new Map(state.conversationLoadErrors)
        errors.set(conversationId, i18n.t('Conversation not found'))
        return { conversationLoadErrors: errors }
      })
      return
    }
    await openOnce({ set, get }, ref, options)
  },

  // Delete conversation
  deleteConversation: async (spaceId, conversationId) => {
    try {
      const response = await api.deleteConversation(spaceId, conversationId)

      if (response.success) {
        const space = get().spaceStates.get(spaceId)
        const wasCurrent = space?.currentConversationId === conversationId && !space.selectedTeamChat && !space.selectedAppChat

        set((state) => {
          // Clean up session state
          const newSessions = new Map(state.sessions)
          newSessions.delete(conversationId)

          // Clean up cache
          const newCache = new Map(state.conversationCache)
          newCache.delete(conversationId)

          // Clean up unseen completions
          const newUnseenCompletions = new Map(state.unseenCompletions)
          newUnseenCompletions.delete(conversationId)

          // Clean up pulse read-at grace period
          const newPulseReadAt = new Map(state.pulseReadAt)
          newPulseReadAt.delete(conversationId)

          // Update space state
          const newSpaceStates = new Map(state.spaceStates)
          const existingState = newSpaceStates.get(spaceId) || createEmptySpaceState()
          const newConversations = existingState.conversations.filter((c) => c.id !== conversationId)

          newSpaceStates.set(spaceId, {
            ...existingState,
            conversations: newConversations,
            currentConversationId:
              existingState.currentConversationId === conversationId
                ? (newConversations[0]?.id || null)
                : existingState.currentConversationId
          })

          return {
            spaceStates: newSpaceStates,
            sessions: newSessions,
            conversationCache: newCache,
            unseenCompletions: newUnseenCompletions,
            pulseReadAt: newPulseReadAt
          }
        })
        useGoalStore.getState().forget(conversationId)
        useGoalUiStore.getState().forget(conversationId)
        forgetReturnedInputs(conversationId)

        // Deleting the last conversation would leave the space with no current
        // conversation — every consumer (sendMessage, toolsets, KB) degrades to
        // null and user input is silently dropped. The space page's own init
        // treats "no conversations" the same way, so auto-create a fresh empty
        // conversation through the normal creation path here too.
        const remaining = get().spaceStates.get(spaceId)?.conversations ?? []
        if (wasCurrent && remaining.length === 0) {
          await get().createConversation(spaceId)
        }

        return true
      }

      return false
    } catch (error) {
      console.error('Failed to delete conversation:', error)
      return false
    }
  },

  // Rename conversation
  renameConversation: async (spaceId, conversationId, newTitle) => {
    try {
      const response = await api.updateConversation(spaceId, conversationId, { title: newTitle })

      if (response.success) {
        set((state) => {
          // Update cache if exists
          const newCache = new Map(state.conversationCache)
          const cached = newCache.get(conversationId)
          if (cached) {
            newCache.set(conversationId, {
              ...cached,
              title: newTitle,
              titleCustomized: true,
              updatedAt: new Date().toISOString()
            })
          }

          // Update space state metadata
          const newSpaceStates = new Map(state.spaceStates)
          const existingState = newSpaceStates.get(spaceId)
          if (existingState) {
            newSpaceStates.set(spaceId, {
              ...existingState,
              conversations: existingState.conversations.map((c) =>
                c.id === conversationId
                  ? { ...c, title: newTitle, titleCustomized: true, updatedAt: new Date().toISOString() }
                  : c
              )
            })
          }

          return {
            spaceStates: newSpaceStates,
            conversationCache: newCache
          }
        })

        return true
      }

      return false
    } catch (error) {
      console.error('Failed to rename conversation:', error)
      return false
    }
  },

  toggleStarConversation: async (spaceId, conversationId, starred, view) => {
    const action = { type: 'pin', ref: { kind: 'chat', conversationId }, pinned: starred } as const
    const stars = startStarRead(spaceId, conversationId)
    try {
      const scope = categoryScope()
      if (scope && !view?.revision) {
        // A failed sidebar read need not block a pin or bypass its conflict check.
        const result = await api.getConversationCategories(spaceId, undefined, undefined, 'stars')
        if (categoryScope() !== scope || stars.changes.has(conversationId)) {
          console.warn('[ChatStore] Pin superseded while retrieving its version', { spaceId, conversationId })
          return false
        }
        if (!result.success || !result.data || !('context' in result.data)) throw new Error('Missing pin revision')
        view = { context: result.data.context, revision: result.data.revision }
      }
      if (view && 'groups' in view && view.revision) {
        const saved = await saveOrganizationAction(spaceId, view, action)
        if (!saved || !stars.changes.has(conversationId)) void refreshStarIndex({ getState: get, setState: set }, spaceId)
        return saved
      } else if (view && 'context' in view && view.revision) {
        const result = await api.saveConversationCategories(spaceId, view.context, view.revision, { state: action })
        if (result.success && result.data) {
          if (!stars.changes.has(conversationId)) {
            set(state => starPatch(state, spaceId, conversationId, starred, result.data?.delta?.updatedAt))
            notifyStarViews(spaceId, false)
          }
          return true
        }
      } else if (!scope) {
        // Ordinary pins are independent of enterprise sign-in.
        const result = await api.toggleStarConversation(spaceId, conversationId, starred)
        if (result.success && result.data) {
          const meta = result.data as ConversationMeta
          if (!stars.changes.has(conversationId)) set(state => starPatch(state, spaceId, conversationId, !!meta.starred, meta.updatedAt))
          return true
        }
      }
    } catch (error) {
      console.warn('[ChatStore] Pin not confirmed', { spaceId, conversationId, error })
    } finally {
      stars.close()
    }
    useNotificationStore.getState().show({ title: i18n.t('Could not update conversation. Please try again.'), variant: 'warning', duration: 6000 })
    void refreshStarIndex({ getState: get, setState: set }, spaceId)
    notifyStarViews(spaceId, false)
    return false
  },

  // Set the per-conversation model pin (Cursor-style). Persists the source +
  // model to the conversation and updates the cache so the selector reflects it
  // immediately. The session rebuilds lazily on the next send (credential
  // fingerprint change), matching the historical global model-switch behavior.
  setConversationModel: async (spaceId, conversationId, modelSourceId, modelId) => {
    try {
      const response = await api.updateConversation(spaceId, conversationId, { modelSourceId, modelId })
      if (response.success) {
        set((state) => {
          const newCache = new Map(state.conversationCache)
          const cached = newCache.get(conversationId)
          if (cached) {
            newCache.set(conversationId, { ...cached, modelSourceId, modelId })
          }
          return { conversationCache: newCache }
        })
        return true
      }
      return false
    } catch (error) {
      console.error('Failed to set conversation model:', error)
      return false
    }
  },
  // How hard this conversation thinks. Cached optimistically so the slider
  // follows the drag; reverted if the write fails.
  setConversationReasoningEffort: async (spaceId, conversationId, level) => {
    const previous = get().conversationCache.get(conversationId)?.reasoningEffort
    const apply = (value: typeof level | undefined) => set((state) => {
      const cached = state.conversationCache.get(conversationId)
      if (!cached) return state
      const newCache = new Map(state.conversationCache)
      newCache.set(conversationId, { ...cached, reasoningEffort: value })
      return { conversationCache: newCache }
    })
    apply(level)
    try {
      const response = await api.updateConversation(spaceId, conversationId, { reasoningEffort: level })
      if (response.success) {
        // The engine fixes its level at spawn, so the session is rebuilt now
        // rather than on the next send.
        api.ensureSessionWarm(spaceId, conversationId)
          .catch((error) => console.error('[ChatStore] Session warm up failed:', error))
        return true
      }
    } catch (error) {
      console.error('Failed to set conversation reasoning effort:', error)
    }
    apply(previous)
    return false
  },
  // Knowledge bases (Tlon) loaded into a conversation. Persisted via
  // updateConversation; the cache is updated optimistically so chips re-render.
  attachKnowledgeBase: async (spaceId, conversationId, kbId) => {
    const current = get().conversationCache.get(conversationId)?.knowledgeBaseIds ?? []
    if (current.includes(kbId)) return
    await persistKnowledgeBaseIds(spaceId, conversationId, [...current, kbId], set, get)
  },
  detachKnowledgeBase: async (spaceId, conversationId, kbId) => {
    const current = get().conversationCache.get(conversationId)?.knowledgeBaseIds ?? []
    if (!current.includes(kbId)) return
    await persistKnowledgeBaseIds(spaceId, conversationId, current.filter(id => id !== kbId), set, get)
  },
})
