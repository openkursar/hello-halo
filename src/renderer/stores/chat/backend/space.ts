/**
 * Space conversations: stored by the space (`conversation.service`), addressed
 * by the space's own conversation ids. Everything here is the behavior the chat
 * store always had for them, gathered behind the backend interface.
 */
import { api } from '../internal'
import { startStarRead } from '../stars'
import { selectActiveConversationId } from '../active'
import type { Conversation, ConversationMeta, Thought } from '../internal'
import i18n from '../../../i18n'
import { useNotificationStore } from '../../notification.store'
import { previewFromMessages, titleFromFirstMessage } from '../../../../shared/conversation-title'
import type { QueuedMessage } from '../../../types'
import type { ContentReference } from '../../../../shared/types/content-reference'
import { buildCanvasContext } from './canvas-context'
import { cacheConversation, cacheLoadedThoughts } from './cache'
import { recoverSessionState, trackSpaceSend } from './recover'
import { captureAdditionTarget, endTurnWithError, finishedTurnState, reportAdditionFailure, startedTurnState } from './turn'
import { createPendingUserMessage, isPendingMessage, joinFromAnchor, reconcileTranscript, rereadAnchor } from './reconcile'
import type { ChatBackend, SendRequest, BackendContext, OpenOptions } from './types'
import { noteTurnEnded } from '../../../services/home-telemetry'
import { mergeArrivingMessages } from '../../../utils/live-inputs'

function metaFromConversation(conversation: Conversation): ConversationMeta {
  return {
    id: conversation.id,
    spaceId: conversation.spaceId,
    title: conversation.title,
    createdAt: conversation.createdAt,
    updatedAt: conversation.updatedAt,
    messageCount: conversation.messages?.length || 0,
    // Same rule as main's index, so a reload does not change the line.
    preview: previewFromMessages(conversation.messages ?? []),
    starred: conversation.starred,
    // Carried through reloads so the engine badge does not blink off between turns.
    engineId: conversation.engineId,
    titleCustomized: conversation.titleCustomized
  }
}

let loadsInFlight = 0

function withLoadError(state: { conversationLoadErrors: Map<string, string> }, conversationId: string, error: string | null) {
  const errors = new Map(state.conversationLoadErrors)
  if (error === null) errors.delete(conversationId)
  else errors.set(conversationId, error)
  return errors
}

async function load(ctx: BackendContext, spaceId: string, conversationId: string): Promise<void> {
  const { set } = ctx
  const stars = startStarRead(spaceId, conversationId)
  loadsInFlight++
  set({ isLoadingConversation: true })
  console.log(`[ChatStore] Loading full conversation: ${conversationId}`)
  try {
    const response = await api.getConversation(spaceId, conversationId)
    if (!response.success || !response.data) throw new Error(response.error || i18n.t('Failed to load chat'))
    const fullConversation = response.data as Conversation
    set((state) => ({
      conversationCache: cacheConversation(state, stars.merge(fullConversation)),
      conversationLoadErrors: withLoadError(state, conversationId, null),
    }))
    console.log(`[ChatStore] Loaded conversation with ${fullConversation.messages?.length || 0} messages`)
  } catch (error) {
    // Recorded so the page shows the failure with a retry, instead of an
    // empty conversation that looks like it has no messages.
    console.error(`[ChatStore] Failed to load conversation ${conversationId}:`, error)
    set((state) => ({ conversationLoadErrors: withLoadError(state, conversationId, String((error as Error)?.message ?? error)) }))
  } finally {
    stars.close()
    loadsInFlight--
    if (loadsInFlight === 0) set({ isLoadingConversation: false })
  }
}

async function open(ctx: BackendContext, { spaceId, conversationId }: { spaceId: string; conversationId: string }, options?: OpenOptions): Promise<void> {
  if (!ctx.get().conversationCache.has(conversationId)) await load(ctx, spaceId, conversationId)

  const cached = ctx.get().conversationCache.get(conversationId)
  await recoverSessionState(ctx, conversationId)
  if (cached && ctx.get().sessions.get(conversationId)?.isGenerating) {
    const anchor = cached.messages.findLast(message => !isPendingMessage(message))?.id
    await refresh(ctx, { spaceId, conversationId }, anchor)
  }
  if (options?.warm === false || !cached) return
  scheduleWarm(ctx, spaceId, conversationId)
}

/**
 * How long a conversation stays open before its engine session is warmed.
 * Warming spawns an engine process (costly on Windows, where it also competed
 * with drawing the conversation just opened), so clicking through several
 * conversations warms only the one the person stops at. Sending before then
 * starts the session itself, as it does for any cold conversation.
 */
export const WARM_DWELL_MS = 1200
let pendingWarm: ReturnType<typeof setTimeout> | undefined

function scheduleWarm(ctx: BackendContext, spaceId: string, conversationId: string): void {
  const selected = () => {
    const state = ctx.get()
    return state.currentSpaceId === spaceId && selectActiveConversationId(state) === conversationId
  }
  if (!selected()) return
  clearTimeout(pendingWarm)
  pendingWarm = setTimeout(() => {
    pendingWarm = undefined
    if (!selected() || ctx.get().visibleConversationId !== conversationId) return
    // A ready V2 session means the first message does not pay the cold start.
    try {
      api.ensureSessionWarm(spaceId, conversationId)
        .catch((error) => console.error('[ChatStore] Session warm up failed:', error))
    } catch (error) {
      console.error('[ChatStore] Failed to trigger session warm up:', error)
    }
  }, WARM_DWELL_MS)
}

/**
 * A fresh read merged into the cached conversation: unchanged messages keep
 * their objects (memoized rows skip rendering) and loaded thoughts, and the
 * optimistic bubble hands its row identity to its persisted twin.
 */
function merged(state: { conversationCache: Map<string, Conversation> }, read: Conversation, dropUnconfirmed: boolean): Conversation {
  const cached = state.conversationCache.get(read.id)
  if (!cached) return read
  return { ...read, messages: reconcileTranscript(cached.messages, read.messages, { dropUnconfirmed }).messages }
}

/** Read the changed tail; the view already holds everything before its anchor. */
async function readFromAnchor(ctx: BackendContext, spaceId: string, conversationId: string, fromMessageId?: string): Promise<Conversation | null> {
  const response = await api.getConversation(spaceId, conversationId, fromMessageId ? { fromMessageId } : undefined)
  if (!response.success || !response.data) return null
  const { messagesFrom, ...read } = response.data as Conversation & { messagesFrom?: string }
  if (!messagesFrom) return read
  const messages = joinFromAnchor(ctx.get().conversationCache.get(conversationId)?.messages ?? [], read.messages, messagesFrom)
  if (messages) return { ...read, messages }
  // The cache changed underneath (cleared, evicted): read it whole.
  const whole = await api.getConversation(spaceId, conversationId)
  return whole.success && whole.data ? whole.data as Conversation : null
}

async function refresh(ctx: BackendContext, { spaceId, conversationId }: { spaceId: string; conversationId: string }, fromMessageId?: string): Promise<void> {
  const held = ctx.get().conversationCache.get(conversationId)
  const turn = ctx.get().sessions.get(conversationId)
  const stars = startStarRead(spaceId, conversationId)
  try {
    const read = await readFromAnchor(ctx, spaceId, conversationId, fromMessageId)
    if (!read) return
    ctx.set((state) => {
      const cached = state.conversationCache.get(conversationId)
      const session = state.sessions.get(conversationId)
      if (held && !cached) return state
      if ((session?.turnId ?? 0) !== (turn?.turnId ?? 0) || !!session?.isGenerating !== !!turn?.isGenerating) return state
      let updated = merged(state, stars.merge(read), !session?.isGenerating)
      if (held && cached && cached.messages !== held.messages) {
        // Input events can overtake an earlier transcript response.
        const known = new Set(held.messages.map(message => message.id))
        const arrivals = cached.messages.filter(message => !known.has(message.id)
          && (message.role === 'system' || message.source === 'injection' || message.source === 'push'))
        const messages = mergeArrivingMessages(updated.messages, arrivals)
        updated = { ...updated, messages, messageCount: updated.messageCount + messages.length - updated.messages.length }
      }
      return {
        conversationCache: cacheConversation(state, updated),
        conversationLoadErrors: withLoadError(state, conversationId, null),
      }
    })
  } catch (error) {
    console.error('[ChatStore] Failed to refresh conversation:', error)
  } finally {
    stars.close()
  }
}

async function send(ctx: BackendContext, conversationId: string, request: SendRequest): Promise<boolean> {
  const { set, get } = ctx
  const conversation = get().conversationCache.get(conversationId) ?? null
  const currentSpaceId = get().currentSpaceId
  const conversationMeta = currentSpaceId
    ? get().spaceStates.get(currentSpaceId)?.conversations.find((c) => c.id === conversationId) ?? null
    : null

  if ((!conversation && !conversationMeta) || !currentSpaceId) {
    console.error('[ChatStore] No conversation or space selected')
    return false
  }

  const { content, images, thinkingEnabled, options } = request
  const goal = options?.goal
  const references = options?.references?.length ? options.references : undefined
  const starting = { ...startedTurnState(get().sessions.get(conversationId)), inputTurnId: null }
  const userMessage = createPendingUserMessage(content, images, {
    ...(goal ? { goal } : {}),
    ...(references ? { references } : {}),
  })

  // Main titles a conversation from its first message the moment it records
  // it; mirror that now instead of waiting for the turn-end reload.
  const titleSource = conversationMeta ?? conversation
  const previousTitle = titleSource?.title
  const autoTitle = titleSource && titleSource.messageCount === 0 && !titleSource.titleCustomized
    ? titleFromFirstMessage(content, references)
    : null
  const withTitle = <T extends { title: string }>(item: T, title: string | null | undefined): T =>
    title ? { ...item, title } : item
  const restoreOwnedTitle = <T extends { title: string; titleCustomized?: boolean }>(item: T): T =>
    autoTitle && item.title === autoTitle && !item.titleCustomized && previousTitle
      ? { ...item, title: previousTitle }
      : item

  // A refusal can arrive after a different client has started the next reply.
  const withdraw = (error: string | null) => set((state) => {
    const current = state.sessions.get(conversationId)
    const ownsTurn = current?.turnId === starting.turnId && !current.stopRequested
    const sessions = new Map(state.sessions)
    if (ownsTurn) sessions.set(conversationId, endTurnWithError(current, error))

    const conversationCache = new Map(state.conversationCache)
    const cached = conversationCache.get(conversationId)
    if (cached) {
      const updated = { ...cached, messages: cached.messages.filter(m => m !== userMessage) }
      conversationCache.set(conversationId, ownsTurn ? restoreOwnedTitle(updated) : updated)
    }

    const spaceStates = new Map(state.spaceStates)
    const spaceState = spaceStates.get(currentSpaceId)
    if (ownsTurn && spaceState) {
      spaceStates.set(currentSpaceId, {
        ...spaceState,
        conversations: spaceState.conversations.map((c) =>
          c.id === conversationId ? restoreOwnedTitle({ ...c, messageCount: Math.max(0, c.messageCount - 1) }) : c
        )
      })
    }
    return { sessions, conversationCache, spaceStates }
  })

  const finishSend = trackSpaceSend(conversationId, starting.turnId)
  try {
    set((state) => {
      const sessions = new Map(state.sessions)
      sessions.set(conversationId, starting)
      const conversationCache = new Map(state.conversationCache)
      const cached = conversationCache.get(conversationId)
      if (cached) {
        conversationCache.set(conversationId, withTitle({
          ...cached,
          messages: [...cached.messages, userMessage],
          updatedAt: new Date().toISOString()
        }, autoTitle))
      }

      const spaceStates = new Map(state.spaceStates)
      const spaceState = spaceStates.get(currentSpaceId)
      if (spaceState) {
        spaceStates.set(currentSpaceId, {
          ...spaceState,
          conversations: spaceState.conversations.map((c) =>
            c.id === conversationId
              ? withTitle({ ...c, messageCount: c.messageCount + 1, updatedAt: new Date().toISOString() }, autoTitle)
              : c
          )
        })
      }
      return { sessions, spaceStates, conversationCache }
    })

    const response = await api.sendMessage({
      spaceId: currentSpaceId,
      conversationId,
      message: content,
      ...(request.expectedTurnId ? { expectedTurnId: request.expectedTurnId } : {}),
      images,
      thinkingEnabled,
      canvasContext: buildCanvasContext(),
      ...(goal ? { goal } : {}),
      ...(references ? { references } : {})
    })
    // A refusal comes back before main records the message or starts a turn,
    // so no agent event will ever end this one.
    if (response && response.success === false) {
      console.error(`[ChatStore] Message refused for ${conversationId}: ${response.error ?? 'unknown error'}`)
      // A goal send reports its own failure.
      const failure = response.code === 'PI_UNAVAILABLE'
        ? i18n.t('This installation changed or moved. Reconnect it to use Pi.')
        : response.code === 'PAYLOAD_TOO_LARGE' ? response.error : undefined
      withdraw(goal ? null : failure ?? i18n.t('Failed to send message'))
      return false
    }
    return true
  } catch (error) {
    console.error('Failed to send message:', error)
    // A goal send reports its own failure and rolls back the goal shown for
    // it; its bubble goes too, since the composer hands the text back.
    if (goal) {
      withdraw(null)
      return false
    }
    const current = get().sessions.get(conversationId)
    if (current?.turnId !== starting.turnId || current.stopRequested) return true
    noteTurnEnded(conversationId, 'error')
    set((state) => {
      const sessions = new Map(state.sessions)
      sessions.set(conversationId, endTurnWithError(sessions.get(conversationId), i18n.t('Failed to send message')))
      return { sessions }
    })
    return true
  } finally {
    finishSend()
  }
}

async function stop(ctx: BackendContext, conversationId: string): Promise<void> {
  const turnId = ctx.get().sessions.get(conversationId)?.turnId
  try {
    await api.stopGeneration(conversationId)
    if (ctx.get().sessions.get(conversationId)?.turnId === turnId) ctx.get().markSessionStopped(conversationId)
  } catch (error) {
    console.error('Failed to stop generation:', error)
  }
}

async function inject(ctx: BackendContext, conversationId: string, message: string, queued: QueuedMessage, references?: ContentReference[]): Promise<boolean> {
  const { images } = queued
  const session = ctx.get().sessions.get(conversationId)
  const expectedTurnId = session?.inputTurnId
  if (expectedTurnId === null || session?.stopRequested) {
    console.warn('[ChatStore] Addition withheld while reply is starting or stopping', { conversationId })
    ctx.get().dequeueMessage(conversationId, queued)
    return false
  }
  const canStart = captureAdditionTarget(ctx.get, conversationId)
  const response = await api.injectMessage({ conversationId, message, ...(expectedTurnId ? { expectedTurnId } : {}),
    ...(images?.length ? { images } : {}), ...(references?.length ? { references } : {}) })
  if (response?.success === true) return true
  ctx.get().dequeueMessage(conversationId, queued)
  if (response?.code === 'PROJECT_TURN_DESKTOP_ONLY') {
    useNotificationStore.getState().show({
      title: i18n.t('Only the desktop app can add to this reply while it uses project tools.'),
      variant: 'warning',
      duration: 6000,
    })
    return false
  }
  if (response?.code === 'STALE_TURN') return false
  if (response?.success === false && response.code === 'NO_ACTIVE_TURN') {
    return canStart() && send(ctx, conversationId, { content: message, images, expectedTurnId, ...(references?.length ? { options: { references } } : {}) })
  }
  reportAdditionFailure(response)
  return false
}

async function settleTurn(ctx: BackendContext, { spaceId, conversationId }: { spaceId: string; conversationId: string }, turnId: number): Promise<void> {
  const { set } = ctx
  const stars = startStarRead(spaceId, conversationId)
  try {
    const held = ctx.get().conversationCache.get(conversationId)
    const read = await readFromAnchor(ctx, spaceId, conversationId, held ? rereadAnchor(held.messages) : undefined)
    if (read) {
      // One commit for cache, metadata and session, so the streamed turn is
      // replaced by its persisted form without a frame in between.
      set((state) => {
        // A turn sent while this read was in flight keeps its optimistic bubble.
        const newTurnStarted = (state.sessions.get(conversationId)?.turnId ?? turnId) !== turnId
        const updatedConversation = merged(state, stars.merge(read), !newTurnStarted)
        const updatedMeta = metaFromConversation(updatedConversation)
        const conversationCache = cacheConversation(state, updatedConversation)

        const spaceStates = new Map(state.spaceStates)
        const spaceState = spaceStates.get(spaceId)
        if (spaceState) {
          spaceStates.set(spaceId, {
            ...spaceState,
            conversations: spaceState.conversations.map((c) => c.id === conversationId ? updatedMeta : c)
          })
        }

        // A new turn may have started while the read was in flight; its state
        // must not be overwritten.
        const sessions = new Map(state.sessions)
        const current = sessions.get(conversationId)
        if (current && current.turnId === turnId) {
          sessions.set(conversationId, finishedTurnState(current))
        } else if (current) {
          console.log(`[ChatStore] Skipping session clear for [${conversationId}]: new turn started (completeTurnId=${turnId}, currentTurnId=${current.turnId})`)
        }

        return { spaceStates, sessions, conversationCache }
      })
      console.log(`[ChatStore] Conversation reloaded from backend [${conversationId}]`)
      return
    }
  } catch (error) {
    console.error('[ChatStore] Failed to reload conversation:', error)
  } finally {
    stars.close()
  }

  // The reload failed (or the conversation is gone): the turn is over either
  // way, so unblock the page instead of leaving it generating.
  set((state) => {
    const sessions = new Map(state.sessions)
    const current = sessions.get(conversationId)
    if (current && current.turnId === turnId) {
      sessions.set(conversationId, { ...finishedTurnState(current), isThinking: false, thoughts: [] })
    }
    return { sessions }
  })
}

async function loadThoughts(ctx: BackendContext, { spaceId, conversationId }: { spaceId: string; conversationId: string }, messageId: string): Promise<Thought[]> {
  const cached = ctx.get().conversationCache.get(conversationId)
  const message = cached?.messages.find(m => m.id === messageId)
  if (message && Array.isArray(message.thoughts)) return message.thoughts

  try {
    const response = await api.getMessageThoughts(spaceId, conversationId, messageId)
    if (response.success && response.data) {
      const thoughts = response.data as Thought[]
      ctx.set((state) => ({ conversationCache: cacheLoadedThoughts(state, conversationId, messageId, thoughts) }))
      return thoughts
    }
  } catch (error) {
    console.error(`[ChatStore] Failed to load thoughts for ${conversationId}/${messageId}:`, error)
  }
  return []
}

// A space conversation is read whole: nothing is ever older than what is loaded.
async function loadEarlier(): Promise<void> {}
async function loadThrough(): Promise<void> {}

export const spaceBackend: ChatBackend = {
  open,
  refresh,
  send,
  stop,
  inject,
  settleTurn,
  loadThoughts,
  loadEarlier,
  loadThrough,
}
