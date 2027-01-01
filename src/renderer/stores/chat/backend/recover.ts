/** Recover missed turn events on open, reconnect or foreground resume. */
import { captureConnection } from '../../../api/transport'
import { api, createEmptySessionState } from '../internal'
import type { Thought, Question } from '../internal'
import type { ApiRetryState } from '../../../../shared/types/api-retry'
import type { BackendContext } from './types'
import { startedTurnState } from './turn'

interface EngineSessionState {
  isActive: boolean
  thoughts: Thought[]
  awaitingTurnStart?: true
  spaceId?: string
  inputTurnId?: string
  ocrAvailable?: boolean
  pendingQuestion?: { id: string; questions: Question[] }
  apiRetry?: ApiRetryState
}

interface PendingStart {
  turnId: number
  recheck?: () => void
}
const pendingStarts = new Map<string, PendingStart>()

/** While the initial POST is in transit the host may legitimately report idle. */
export function trackSpaceSend(conversationId: string, turnId: number): () => void {
  const pending: PendingStart = { turnId }
  pendingStarts.set(conversationId, pending)
  return () => {
    if (pendingStarts.get(conversationId) !== pending) return
    pendingStarts.delete(conversationId)
    pending.recheck?.()
  }
}

async function readEngineSessionState(conversationId: string): Promise<EngineSessionState | null> {
  try {
    const response = await api.getSessionState(conversationId)
    return response.success && response.data ? response.data as EngineSessionState : null
  } catch (error) {
    console.error('[ChatStore] Failed to read session state:', error)
    return null
  }
}

export async function recoverSessionState(ctx: BackendContext, conversationId: string, resume?: { spaceId: string | null }): Promise<void> {
  const { set, get } = ctx
  const before = get().sessions.get(conversationId)
  const isCurrent = captureConnection()
  const pending = before?.inputTurnId === null ? pendingStarts.get(conversationId) : undefined
  if (resume && pending && pending.turnId === before?.turnId) {
    pending.recheck = () => {
      const live = get().sessions.get(conversationId)
      if (isCurrent() && live?.turnId === pending.turnId && live.isGenerating && !live.stopRequested && live.inputTurnId === null) {
        void recoverSessionState(ctx, conversationId, resume).catch(error => {
          console.warn('[ChatStore] Failed to reconcile send after reconnect', { conversationId, error })
        })
      }
    }
    return
  }
  const snapshot = await readEngineSessionState(conversationId)
  if (!snapshot) return
  const current = get().sessions.get(conversationId)
  if (!isCurrent() || (current?.turnId ?? 0) !== (before?.turnId ?? 0)
    || !!current?.isGenerating !== !!before?.isGenerating || !!current?.stopRequested !== !!before?.stopRequested) {
    console.warn('[ChatStore] Ignored session snapshot after connection or turn change', { conversationId })
    return
  }
  if (!snapshot.isActive) {
    if (resume && current?.isGenerating && !(snapshot.awaitingTurnStart && current.inputTurnId === null)) {
      if (resume.spaceId) await get().handleAgentComplete({ spaceId: resume.spaceId, conversationId })
      else get().resetSession(conversationId)
    }
    return
  }

  const { inputTurnId, pendingQuestion, apiRetry } = snapshot
  const newTurn = !!inputTurnId && current?.inputTurnId !== inputTurnId
  if (current?.stopRequested && !newTurn && (current.isGenerating || current.inputTurnId !== undefined)) {
    console.warn('[ChatStore] Ignored running snapshot of stopped reply', { conversationId })
    return
  }
  // An otherwise empty snapshot can still identify a new reply started while offline.
  const restoreSteps = !resume && snapshot.thoughts.length > 0
  if (newTurn || restoreSteps || current?.inputTurnId === null) {
    const next = newTurn ? startedTurnState(current) : current ?? createEmptySessionState()
    const sessions = new Map(get().sessions)
    sessions.set(conversationId, {
      ...next, isGenerating: true, stopRequested: false,
      inputTurnId: inputTurnId ?? current?.inputTurnId ?? undefined,
      ocrAvailable: snapshot.ocrAvailable,
      ...(restoreSteps || newTurn ? { isThinking: true, thoughts: snapshot.thoughts } : {}),
    })
    set({ sessions })
  }

  const spaceId = resume?.spaceId ?? snapshot.spaceId ?? ''
  const question = get().sessions.get(conversationId)?.pendingQuestion
  if (pendingQuestion && (question?.status !== 'active' || question.id !== pendingQuestion.id)) {
    get().handleAskQuestion({ spaceId, conversationId, id: pendingQuestion.id, questions: pendingQuestion.questions })
  }
  if (apiRetry || resume) get().handleAgentApiRetry({ spaceId, conversationId, retry: apiRetry ?? null })
}
