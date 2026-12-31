/**
 * Chat Store — conversation and messaging state.
 *
 * The implementation is split by concern into ./chat/* slices (shared types,
 * helpers, and the slice-creator contract live in ./chat/internal). This file
 * holds the initial state and composes the slices into the Zustand store. The
 * public entry (`useChatStore`) is unchanged, so consumers are unaffected.
 *
 * Architecture:
 * - spaceStates: Map<spaceId, SpaceState> — conversation metadata per space
 * - conversationCache: Map<conversationId, Conversation> — LRU full conversations
 * - sessions: Map<conversationId, SessionState> — runtime state per conversation
 */
import { create } from 'zustand'
import { api } from '../api'
import type { MemoryPressureLevel } from '../../shared/types/memory-pressure'
import { PULSE_READ_GRACE_PERIOD_MS } from './chat/internal'
import type { ChatState, SpaceState, SessionState } from './chat/internal'
import type { Conversation, ConversationMeta, SessionInitInfo, PulseItem, TaskStatus } from './chat/internal'
import type { ConversationTaskStatus } from '../types'
import { createGettersSlice } from './chat/getters'
import { createConversationsSlice } from './chat/conversations'
import { starPatch, refreshStarIndex, notifyStarViews } from './chat/stars'
import { createMessagingSlice } from './chat/messaging'
import { createAgentEventsSlice } from './chat/agent-events'
import { createSessionSlice } from './chat/session'
import { createAppChatSelectionSlice } from './chat/app-chat-selection'
import { conversationKind, digitalHumanAppId } from './chat/backend'
import { selectActiveConversationId, selectActiveSession } from './chat/active'

export { selectActiveConversationId, selectActiveConversation, selectActiveSession } from './chat/active'
export { conversationKind, digitalHumanAppId } from './chat/backend'
export type { ChatState, TeamChatTarget } from './chat/internal'
export { holdOpenThoughts } from './chat/open-thoughts'

export const useChatStore = create<ChatState>((set, get) => ({
  spaceStates: new Map<string, SpaceState>(),
  conversationCache: new Map<string, Conversation>(),
  sessions: new Map<string, SessionState>(),
  sessionInitInfo: new Map<string, SessionInitInfo>(),
  unseenCompletions: new Map<string, { spaceId: string; title: string }>(),
  pulseReadAt: new Map<string, { readAt: number; originalStatus: 'completed-unseen' | 'error'; spaceId: string; title: string }>(),
  currentSpaceId: null,
  visibleConversationId: null,
  pendingPulseNavigation: null,
  pendingAppChatNavigation: null,
  pendingComposerInput: null,
  artifacts: [],
  isLoading: false,
  isLoadingConversation: false,
  conversationLoadErrors: new Map<string, string>(),
  composerDrafts: new Map<string, string>(),
  _pulseItems: [],
  _pulseCount: 0,

  ...createGettersSlice(set, get),
  ...createConversationsSlice(set, get),
  ...createMessagingSlice(set, get),
  ...createAgentEventsSlice(set, get),
  ...createSessionSlice(set, get),
  ...createAppChatSelectionSlice(set, get),
}))

/** Called by the organization subscription after ordering an ordinary pin event. */
export function applyConversationStar(spaceId: string, id: string, pinned: boolean, updatedAt?: string) {
  useChatStore.setState(state => starPatch(state, spaceId, id, pinned, updatedAt))
  notifyStarViews(spaceId, false)
}

/** Reconcile only the visible workspace and workspaces retained by an open task panel. */
export function refreshConversationStars(spaceId?: string) {
  const active = useChatStore.getState().currentSpaceId
  if (active && (!spaceId || spaceId === active)) void refreshStarIndex(useChatStore, active)
  notifyStarViews(spaceId, true)
}

// ==========================================
// Derived Pulse State — recalculates only when pulse-relevant fields change.
// During streaming, sessions change every token (streamingContent, thoughts, etc.)
// but pulse-relevant fields (isGenerating, pendingToolApproval, error, pendingQuestion)
// stay the same. We extract a fingerprint of only these fields and skip recalculation
// when the fingerprint is unchanged.
// ==========================================

/**
 * Extract a pulse-relevant fingerprint from sessions.
 * Only includes fields that affect deriveTaskStatus().
 */
function _extractPulseFingerprint(sessions: Map<string, SessionState>): string {
  const parts: string[] = []
  for (const [id, s] of sessions) {
    // Only include sessions that could produce non-idle status
    if (s.isGenerating || s.pendingToolApproval || s.error || s.pendingQuestion?.status === 'active') {
      parts.push(`${id}:${s.isGenerating ? 1 : 0}${s.pendingToolApproval ? 1 : 0}${s.error && s.errorType !== 'interrupted' && !s.errorSeen ? 1 : 0}${s.pendingQuestion?.status === 'active' ? 1 : 0}`)
    }
  }
  return parts.join('|')
}

/**
 * Compute pulse items from state (same logic as the original usePulseItems selector).
 */
function _computePulseItems(state: ChatState): PulseItem[] {
  const items: PulseItem[] = []
  const addedIds = new Set<string>()

  const findMeta = (conversationId: string): ConversationMeta | undefined => {
    for (const [, ss] of state.spaceStates) {
      const meta = ss.conversations.find(c => c.id === conversationId)
      if (meta) return meta
    }
    return undefined
  }

  // 1. Active sessions
  for (const [conversationId, session] of state.sessions) {
    const hasUnseen = state.unseenCompletions.has(conversationId)
    const status = deriveTaskStatus(session, hasUnseen)
    if (status === 'idle') continue

    // A listed digital-human conversation has no index entry; the task panel
    // names it and resolves its space from the app.
    const appId = digitalHumanAppId(conversationId)
    if (appId) {
      items.push({
        conversationId,
        appId,
        spaceId: '',
        title: '',
        status,
        starred: false,
        updatedAt: new Date(session.turnStartedAt ?? Date.now()).toISOString()
      })
      addedIds.add(conversationId)
      continue
    }

    const meta = findMeta(conversationId)
    if (!meta) continue

    items.push({
      conversationId,
      spaceId: meta.spaceId,
      title: meta.title,
      status,
      starred: !!meta.starred,
      updatedAt: meta.updatedAt,
      preview: meta.preview
    })
    addedIds.add(conversationId)
  }

  // 2. Unseen completions
  for (const [conversationId, info] of state.unseenCompletions) {
    if (addedIds.has(conversationId)) continue
    const meta = findMeta(conversationId)
    items.push({
      conversationId,
      appId: digitalHumanAppId(conversationId) ?? undefined,
      spaceId: info.spaceId,
      title: meta?.title || info.title,
      status: 'completed-unseen',
      starred: !!meta?.starred,
      updatedAt: meta?.updatedAt || new Date().toISOString(),
      preview: meta?.preview
    })
    addedIds.add(conversationId)
  }

  // 3. Starred conversations
  for (const [, ss] of state.spaceStates) {
    for (const conv of ss.conversations) {
      if (!conv.starred || addedIds.has(conv.id)) continue
      items.push({
        conversationId: conv.id,
        spaceId: conv.spaceId,
        title: conv.title,
        status: 'idle',
        starred: true,
        updatedAt: conv.updatedAt,
        preview: conv.preview
      })
      addedIds.add(conv.id)
    }
  }

  // 4. Read items in grace period (kept items never expire)
  const now = Date.now()
  for (const [conversationId, info] of state.pulseReadAt) {
    if (addedIds.has(conversationId)) continue
    if (!info.kept && now - info.readAt >= PULSE_READ_GRACE_PERIOD_MS) continue
    items.push({
      conversationId,
      appId: digitalHumanAppId(conversationId) ?? undefined,
      spaceId: info.spaceId,
      title: info.title,
      status: info.originalStatus,
      starred: false,
      updatedAt: new Date(info.readAt).toISOString(),
      readAt: info.readAt,
      kept: info.kept,
      preview: findMeta(conversationId)?.preview
    })
    addedIds.add(conversationId)
  }

  // Sort by priority
  const priorityOrder: Record<TaskStatus, number> = {
    'waiting': 0,
    'generating': 1,
    'completed-unseen': 2,
    'error': 3,
    'waiting-others': 4,
    'idle': 5
  }
  items.sort((a, b) => {
    const pa = priorityOrder[a.status]
    const pb = priorityOrder[b.status]
    if (pa !== pb) return pa - pb
    return new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()
  })

  return items
}

/**
 * Count pulse items (same logic as the original usePulseCount selector).
 */
function _computePulseCount(state: ChatState): number {
  let count = 0
  const countedIds = new Set<string>()

  for (const [conversationId, session] of state.sessions) {
    const hasUnseen = state.unseenCompletions.has(conversationId)
    const status = deriveTaskStatus(session, hasUnseen)
    if (status !== 'idle') {
      count++
      countedIds.add(conversationId)
    }
  }

  for (const [conversationId] of state.unseenCompletions) {
    if (!countedIds.has(conversationId)) {
      count++
      countedIds.add(conversationId)
    }
  }

  for (const [, ss] of state.spaceStates) {
    for (const conv of ss.conversations) {
      if (conv.starred && !countedIds.has(conv.id)) {
        count++
        countedIds.add(conv.id)
      }
    }
  }

  const now = Date.now()
  for (const [conversationId, info] of state.pulseReadAt) {
    if (countedIds.has(conversationId)) continue
    if (info.kept || now - info.readAt < PULSE_READ_GRACE_PERIOD_MS) {
      count++
      countedIds.add(conversationId)
    }
  }

  return count
}

// Track previous pulse-relevant state to avoid unnecessary recalculations
let _prevPulseFingerprint = ''
let _prevUnseenSize = 0
let _prevPulseReadAtFingerprint = ''
let _prevStarredFingerprint = ''
// Last spaceStates the starred fingerprint was built from. Streaming replaces
// `sessions` on every token but never `spaceStates`, so the walk over every
// conversation in every space can be skipped outright on those commits.
let _prevSpaceStates: Map<string, SpaceState> | null = null

/**
 * Extract a fingerprint of starred conversations across all spaces.
 */
function _extractStarredFingerprint(spaceStates: Map<string, SpaceState>): string {
  const parts: string[] = []
  for (const [, ss] of spaceStates) {
    for (const conv of ss.conversations) {
      if (conv.starred) {
        parts.push(`${conv.id}:${conv.title}:${conv.updatedAt}`)
      }
    }
  }
  return parts.join('|')
}

// Subscribe to store changes and recalculate pulse only when relevant fields change
useChatStore.subscribe((state) => {
  const sessionFingerprint = _extractPulseFingerprint(state.sessions)
  const unseenSize = state.unseenCompletions.size
  // Size alone misses "Keep", which flags an existing entry without adding one.
  let keptCount = 0
  for (const info of state.pulseReadAt.values()) if (info.kept) keptCount++
  const pulseReadAtFingerprint = `${state.pulseReadAt.size}:${keptCount}`
  const starredFingerprint = state.spaceStates === _prevSpaceStates
    ? _prevStarredFingerprint
    : _extractStarredFingerprint(state.spaceStates)
  _prevSpaceStates = state.spaceStates

  if (
    sessionFingerprint === _prevPulseFingerprint &&
    unseenSize === _prevUnseenSize &&
    pulseReadAtFingerprint === _prevPulseReadAtFingerprint &&
    starredFingerprint === _prevStarredFingerprint
  ) {
    return // No pulse-relevant changes
  }

  _prevPulseFingerprint = sessionFingerprint
  _prevUnseenSize = unseenSize
  _prevPulseReadAtFingerprint = pulseReadAtFingerprint
  _prevStarredFingerprint = starredFingerprint

  const newItems = _computePulseItems(state)
  const newCount = _computePulseCount(state)

  // Only update if values actually changed (avoid infinite loop)
  const currentItems = state._pulseItems
  const itemsChanged = newItems.length !== currentItems.length ||
    newItems.some((item, i) =>
      item.conversationId !== currentItems[i]?.conversationId ||
      item.status !== currentItems[i]?.status ||
      item.starred !== currentItems[i]?.starred ||
      item.title !== currentItems[i]?.title ||
      item.updatedAt !== currentItems[i]?.updatedAt ||
      item.readAt !== currentItems[i]?.readAt ||
      item.kept !== currentItems[i]?.kept
    )

  if (itemsChanged || newCount !== state._pulseCount) {
    useChatStore.setState({ _pulseItems: newItems, _pulseCount: newCount })
  }
})

/** The id of the conversation on screen (the selected digital human's, else the regular one). */
export function useActiveConversationId(): string | null {
  return useChatStore(selectActiveConversationId)
}

/**
 * Selector: whether the conversation on screen is generating.
 * Use this in components that need to react to generation state changes.
 */
export function useIsGenerating(): boolean {
  return useChatStore((state) => selectActiveSession(state).isGenerating)
}

/**
 * Derive task status for a conversation from session state and unseen completions
 */
export function deriveTaskStatus(
  session: SessionState | undefined,
  hasUnseenCompletion: boolean
): ConversationTaskStatus {
  if (session) {
    if (session.pendingToolApproval || session.pendingQuestion?.status === 'active') return 'waiting'
    if (session.error && session.errorType !== 'interrupted' && !session.errorSeen) return 'error'
    if (session.isGenerating) return 'generating'
  }
  if (hasUnseenCompletion) return 'completed-unseen'
  return 'idle'
}

/**
 * Selector: Get task status for a specific conversation
 */
export function useConversationTaskStatus(conversationId: string | undefined): TaskStatus {
  return useChatStore((state) => {
    if (!conversationId) return 'idle'
    const session = state.sessions.get(conversationId)
    const hasUnseen = state.unseenCompletions.has(conversationId)
    return deriveTaskStatus(session, hasUnseen)
  })
}

/**
 * Selector: Get task statuses for all conversations in the current space, plus
 * every live digital-human session (callers look those up by their row id).
 * Returns a Map of conversationId -> TaskStatus, only including non-idle entries.
 * This replaces N individual useConversationTaskStatus subscriptions with a single one.
 */
export function useAllConversationStatuses(): Map<string, TaskStatus> {
  return useChatStore(
    (state) => {
      const result = new Map<string, TaskStatus>()
      const spaceState = state.currentSpaceId
        ? state.spaceStates.get(state.currentSpaceId)
        : null
      if (!spaceState) return result

      for (const conv of spaceState.conversations) {
        const session = state.sessions.get(conv.id)
        const hasUnseen = state.unseenCompletions.has(conv.id)
        const status = deriveTaskStatus(session, hasUnseen)
        if (status !== 'idle') {
          result.set(conv.id, status)
        }
      }
      // Digital-human sessions live outside spaceState.conversations but are
      // listed beside them, keyed by the same session ids.
      for (const [id, session] of state.sessions) {
        if (conversationKind(id) === 'space') continue
        const status = deriveTaskStatus(session, state.unseenCompletions.has(id))
        if (status !== 'idle') result.set(id, status)
      }
      for (const id of state.unseenCompletions.keys()) {
        if (conversationKind(id) !== 'space' && !result.has(id)) result.set(id, 'completed-unseen')
      }
      return result
    },
    // Shallow equality: only re-render if the map content actually changed
    (a, b) => {
      if (a.size !== b.size) return false
      for (const [id, status] of a) {
        if (b.get(id) !== status) return false
      }
      return true
    }
  )
}

/**
 * Selector: Get all Pulse items from derived state (pre-computed, not recalculated on every store update).
 * Recalculation is driven by the subscribe-based fingerprint watcher above.
 */
export function usePulseItems(): PulseItem[] {
  return useChatStore(state => state._pulseItems)
}

/**
 * Selector: Get the count of pulse items from derived state (pre-computed).
 */
export function usePulseCount(): number {
  return useChatStore(state => state._pulseCount)
}

/**
 * Selector: Get the dominant beacon color based on most urgent status
 * Returns: 'waiting' | 'completed' | 'generating' | 'error' | null
 */
export function usePulseBeaconStatus(): 'waiting' | 'completed' | 'generating' | 'error' | null {
  return useChatStore((state) => {
    let hasWaiting = false
    let hasCompleted = false
    let hasGenerating = false
    let hasError = false

    // Check all sessions
    for (const [conversationId, session] of state.sessions) {
      const hasUnseen = state.unseenCompletions.has(conversationId)
      const status = deriveTaskStatus(session, hasUnseen)
      if (status === 'waiting') hasWaiting = true
      if (status === 'completed-unseen') hasCompleted = true
      if (status === 'generating') hasGenerating = true
      if (status === 'error') hasError = true
    }

    // Check unseen completions
    if (state.unseenCompletions.size > 0) hasCompleted = true

    // Priority: waiting > completed > generating > error
    if (hasWaiting) return 'waiting'
    if (hasCompleted) return 'completed'
    if (hasGenerating) return 'generating'
    if (hasError) return 'error'

    // Check if there are starred items (no beacon color for idle starred)
    for (const [, ss] of state.spaceStates) {
      if (ss.conversations.some(c => c.starred)) return null
    }

    return null
  })
}

/**
 * Under critical memory pressure the store keeps only what is on screen or
 * running (see `backend/cache.ts`). Returns the unsubscribe.
 */
export function initChatMemoryPressureListener(): () => void {
  const onLevel = (level: MemoryPressureLevel) => {
    if (level === 'critical') useChatStore.getState().shedBackgroundDetail()
  }
  void api.getMemoryPressure().then(onLevel).catch((error) =>
    console.warn('[ChatStore] Could not read memory pressure:', error))
  return api.onMemoryPressure(({ level }) => onLevel(level))
}

/** Reconcile native transcript pages with accepted input records in auxiliary conversation views. */
export { reconcileTranscript } from './chat/backend/reconcile'
