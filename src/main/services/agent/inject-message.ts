/**
 * Agent Module - Inject Message
 *
 * Sends a mid-turn user message into an active V2 session's input stream.
 * Persisted with source:'injection' (folded into the assistant bubble in the UI,
 * never rendered as its own user bubble). The engine absorbs it at the next tool boundary, or runs
 * an immediate continuation when the current turn is already ending. Backs the user's concurrent "type while generating".
 */

import { v2Sessions } from './session-manager'
import { hasLiveTurn, sendIntoLiveTurn } from './live-turn'
import { emitAgentEvent } from './events'
import { addMessage, updateMessageById, type Message } from '../conversation.service'
import { getProjectMcpMount } from './project-mcp'
import { getWorkingDir } from './helpers'
import { formatReferencesBlock } from './references'
import type { ContentReference } from '../../../shared/types/content-reference'
import type { LiveInputOutcome } from '../../../shared/types/agent-input'
import { isEngineId } from '../../../shared/types/engine'
import { defaultCapabilitiesFor } from './capabilities'
import type { ImageAttachment } from './types'
import { conversationImageBatch, modelAcceptsImages, prepareNonVisionImageFallback } from './image-attachments'

export class ProjectTurnInputError extends Error {
  readonly code = 'PROJECT_TURN_DESKTOP_ONLY' as const
}

/** Only 'no_turn' permits the client to start a new turn with the same input. */
export function injectMessage(conversationId: string, message: string, references?: ContentReference[], images?: ImageAttachment[], requester?: 'desktop-owner', expectedTurnId?: string): 'accepted' | 'no_turn' | 'stale' {
  const v2SessionInfo = v2Sessions.get(conversationId)
  if (v2SessionInfo?.inputTurnId === null || (expectedTurnId && v2SessionInfo?.inputTurnId !== expectedTurnId)) return 'stale'
  if (!v2SessionInfo) return 'no_turn'
  if (requester !== 'desktop-owner' && getProjectMcpMount(v2SessionInfo.session)) {
    console.warn(`[Agent][${conversationId}] Live input refused: project tools require the local desktop owner`)
    throw new ProjectTurnInputError('Only the desktop app can add to a reply using project tools')
  }
  if (!hasLiveTurn(conversationId)) return 'no_turn'
  const { spaceId } = v2SessionInfo

  const workDir = getWorkingDir(spaceId)
  let text = formatReferencesBlock(references, workDir) + message
  let engineImages = images
  if (images?.length) {
    const capability = v2SessionInfo.imageInput
    if (!capability || (!modelAcceptsImages(capability) && !capability.ocrAvailable)) {
      const engineSupportsOcr = !v2SessionInfo.engineId
        || !isEngineId(v2SessionInfo.engineId)
        || defaultCapabilitiesFor(v2SessionInfo.engineId).features.mcp
      const reason = engineSupportsOcr
        ? 'Images cannot be added to this running turn. Send them after the current reply finishes.'
        : 'Current model cannot read images, and this engine does not support local OCR. Switch to a vision-capable model or another engine.'
      throw Object.assign(new Error(reason), { retryable: false })
    }
    const fallback = prepareNonVisionImageFallback({ scope: { spaceId, conversationId, workDir }, credentials: capability, images, liveInput: true })
    if (fallback) {
      if (fallback.filePaths.length !== images.length) {
        throw Object.assign(new Error('Could not prepare all attached images. Please try again.'), { retryable: false })
      }
      text = fallback.contextBlock + text
      engineImages = undefined
    } else if (!modelAcceptsImages(capability)) {
      throw Object.assign(new Error('Could not prepare attached images. Please try again.'), { retryable: false })
    }
  }
  const inputBatch = (input: Message) => engineImages?.length ? conversationImageBatch(conversationId, input) : [input]
  let recorded: Message | undefined
  const markOutcome = (inputOutcome: LiveInputOutcome) => {
    if (!recorded) {
      console.warn(`[Agent][${conversationId}] No live input record for outcome=${inputOutcome}`)
      return
    }
    const updated = updateMessageById(spaceId, conversationId, recorded.id, {
      metadata: { ...recorded.metadata, inputOutcome },
    })
    if (!updated) {
      console.warn(`[Agent][${conversationId}] Live input ${recorded.id} is no longer stored; mark skipped`)
      return
    }
    emitAgentEvent('agent:input-stopped', spaceId, conversationId, { messages: inputBatch(updated) })
  }
  if (!sendIntoLiveTurn(conversationId, text, engineImages, {
    onWithdrawn: () => markOutcome('stopped'),
    onDeliveryFailed: markOutcome,
    hadImages: !!images?.length,
  }, requester)) {
    throw Object.assign(new Error('The live turn cannot accept input. Please try again.'), { retryable: false })
  }
  try {
    // Acceptance is synchronous; persistence precedes the engine's next async step.
    recorded = addMessage(spaceId, conversationId, {
      role: 'user',
      content: message,
      source: 'injection',
      ...(images?.length ? { images } : {}),
      ...(references && references.length > 0 ? { metadata: { references } } : {}),
    })
    emitAgentEvent('agent:input-arrived', spaceId, conversationId, { messages: inputBatch(recorded), live: true })
    console.log(`[Agent][${conversationId}] Live input accepted and recorded: chars=${text.length}`)
  } catch (error) {
    console.error(`[Agent][${conversationId}] Accepted live input could not be recorded or announced:`, error)
  }
  return 'accepted'
}
