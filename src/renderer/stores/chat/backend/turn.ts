/**
 * Session state transitions every backend shares: a turn starting, a send that
 * failed, a turn's streamed state being retired. Kept here so the two backends
 * cannot disagree about what "generating" or "finished" looks like.
 */
import { createEmptySessionState } from '../internal'
import type { ChatGet, SessionState } from '../internal'
import { selectActiveConversationId } from '../active'
import { useNotificationStore } from '../../notification.store'
import i18n from '../../../i18n'

export function reportAdditionFailure(response: { code?: string; error?: string } | undefined): void {
  const unconfirmed = !response || response.code === 'RESPONSE_UNCONFIRMED'
  useNotificationStore.getState().show({
    title: unconfirmed ? i18n.t('Delivery unconfirmed. Check the conversation before sending again.') : i18n.t('Failed to add message'),
    body: unconfirmed ? undefined : response.error,
    variant: 'warning', duration: 8000, placement: 'top',
  })
}

/** Natural completion keeps the turn number; stopping or switching destinations vetoes fallback. */
export function captureAdditionTarget(get: ChatGet, conversationId: string): () => boolean {
  const currentSpaceId = get().currentSpaceId
  const turnId = get().sessions.get(conversationId)?.turnId
  return () => {
    const state = get()
    const session = state.sessions.get(conversationId)
    if (session && session.turnId === turnId && !session.stopRequested && session.errorType !== 'interrupted'
      && currentSpaceId === state.currentSpaceId && selectActiveConversationId(state) === conversationId) return true
    console.warn('[ChatStore] Late addition returned: turn stopped or destination changed', { conversationId })
    return false
  }
}

/** State of a session whose turn is starting (a send or an autonomous turn). */
export function startedTurnState(previous: SessionState | undefined): SessionState {
  return {
    ...createEmptySessionState(),
    isGenerating: true,
    isThinking: true,
    turnId: (previous?.turnId ?? 0) + 1,
    turnStartedAt: Date.now(),
  }
}

/** A message no agent event will ever answer: end "generating" and show why. */
export function endTurnWithError(session: SessionState | undefined, error: string | null): SessionState {
  return { ...(session ?? createEmptySessionState()), error, isGenerating: false, isThinking: false }
}

/**
 * The session once its turn is persisted and the transcript re-read. An
 * `interrupted` error arrives after `agent:complete` through its own event, so
 * it may already be on the session by now and must survive. Directory recovery
 * actions also live in the session; persisted error text cannot replace them.
 * Other errors are already in the message and cleared here.
 */
export function finishedTurnState(session: SessionState): SessionState {
  const keepError = session.errorType === 'interrupted'
    || (session.errorType === 'working_dir_unavailable' && !!session.workDirIssue)
  return {
    ...session,
    isGenerating: false,
    streamingContent: '',
    compactInfo: null,
    pendingQuestion: null,
    queuedMessages: [],
    liveInputs: [],
    error: keepError ? session.error : null,
    errorType: keepError ? session.errorType : null,
  }
}
