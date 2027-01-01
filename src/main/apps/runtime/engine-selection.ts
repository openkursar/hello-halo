import type { EngineId } from '../../../shared/types/engine'
import type { EngineSessionBinding, EngineSessionState } from '../../../shared/types/engine-session'
import {
  ensureEngineAvailable,
  getEngineCapabilities,
  getLegacyEngine,
  resolveHistoricalEngine,
  getSessionEngineId,
  isSessionBusy,
  resolveDefaultEngine,
  planEngineHandoff,
  serializeEngineHandoff,
} from '../../services/agent'
import { readChatHandoffHistory, resolveTranscriptPath } from './session-store'

interface AppEngineSelection {
  engineId?: EngineId
  conversationId?: string
  binding?: EngineSessionBinding
  routingEngine?: EngineId
  legacySessionId?: string
  ownerTurn?: boolean
  checkPiWake?: () => void
}

/** A running session keeps its engine; an explicit preference applies at its next idle turn. */
export async function resolveAppSessionEngine(selection: AppEngineSelection): Promise<EngineId> {
  const resident = selection.conversationId ? getSessionEngineId(selection.conversationId) : undefined
  const busy = resident && selection.conversationId && isSessionBusy(selection.conversationId)
  const historical = selection.binding?.engineId ?? selection.routingEngine
  const selected = busy ? resident : selection.engineId ?? resident ?? (historical ? resolveHistoricalEngine(historical) : undefined)
  const engineId = selected ?? (selection.legacySessionId ? getLegacyEngine() : await resolveDefaultEngine())
  if (engineId === 'pi') {
    selection.checkPiWake?.()
    if (!selected || !selection.ownerTurn || !getEngineCapabilities(engineId)?.features.ownerSessions) {
      throw new Error('Pi requires an explicit engine choice and an owner request without delegated restrictions. This request was not started.')
    }
  } else if (!busy && getEngineCapabilities(engineId)?.features.mcp === false) {
    throw new Error('Digital humans require Halo tools. Choose an engine with MCP support.')
  }
  if (busy) return engineId
  await ensureEngineAvailable(engineId)
  return engineId
}

export function prepareAppEngineSession(options: {
  engineId: EngineId
  explicitEngine?: boolean
  state: EngineSessionState
  legacySessionId?: string
  spacePath: string
  appId: string
  runId: string
  excludeInputIds?: readonly string[]
  readPendingInputIds?: () => readonly string[]
  conversationId?: string
}): { resumeSessionId?: string; engineHandoffContent?: string; engineHandoffRecovered?: boolean; strictNativeResume?: boolean; recoverNativeSession?: () => string } {
  const legacySessionId = options.state.sessionId ?? options.legacySessionId
  if (options.conversationId && getSessionEngineId(options.conversationId) === options.engineId && isSessionBusy(options.conversationId) && options.state.binding?.engineId !== options.engineId) {
    return { resumeSessionId: legacySessionId }
  }
  const plan = planEngineHandoff({
    enabled: Boolean(options.state.binding) || !legacySessionId || options.engineId !== getLegacyEngine(),
    targetEngine: options.engineId,
    binding: options.state.binding,
    legacySessionId,
    sourceEngine: options.state.binding?.engineId ?? options.state.routingEngine ?? (legacySessionId ? getLegacyEngine() : undefined),
    hasHistory: Boolean(legacySessionId || options.state.binding || resolveTranscriptPath(options.spacePath, options.appId, options.runId)),
    compatibleNativeResume: !options.explicitEngine && resolveHistoricalEngine('anthropic') === 'halo',
  })
  const readHandoff = () => {
    const history = readChatHandoffHistory(options.spacePath, options.appId, options.runId, { excludeInputIds: [...options.excludeInputIds ?? [], ...options.readPendingInputIds?.() ?? []] })
    if (!history.transcriptPath || (history.messages.length === 0 && (legacySessionId || options.state.binding))) {
      console.warn('[AppRuntime] Engine handoff refused without its prior transcript', { appId: options.appId, runId: options.runId, engineId: options.engineId, reason: history.transcriptPath ? 'empty-record' : 'missing-record' })
      throw new Error('The previous conversation record is unavailable. Restore it or start a new conversation before continuing.')
    }
    return {
      text: serializeEngineHandoff({
        messages: history.messages,
        targetEngine: options.engineId,
        sourceEngine: plan.sourceEngine,
        transcriptPath: history.transcriptPath,
        historyTruncated: history.truncated,
      }).text,
      answered: history.messages.some(message => message.role === 'assistant' && message.source !== 'push'),
    }
  }
  const recoverNativeSession = () => readHandoff().text
  if (plan.kind === 'resume') return { resumeSessionId: plan.resumeSessionId, strictNativeResume: options.state.binding?.engineId === options.engineId, recoverNativeSession }
  if (plan.kind !== 'handoff') return { resumeSessionId: plan.resumeSessionId, ...(plan.resumeSessionId ? { recoverNativeSession } : {}) }
  const handoff = readHandoff()
  // No record of which session holds a chat that was already answered: that record was lost.
  const lost = plan.reason === 'unbound-session' && !legacySessionId && handoff.answered
  return { engineHandoffContent: handoff.text, ...(lost ? { engineHandoffRecovered: true } : {}) }
}
