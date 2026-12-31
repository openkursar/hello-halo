import { deliveredInputSource, InputProfile, teamInputSource, type InputSegment } from '../../services/agent/input-profile'
import { isInputProfileEnabled } from '../../foundation/usage-config'
import type { AppChatRequest } from './app-chat'

// Only local assemblers can supply provenance, never a JSON request or a replicated wake.
export const messageSegments = Symbol('messageSegments')

/** A mailbox can merge inputs before the receiving engine is selected. */
export function pendingInputProfile(): InputProfile | undefined {
  if (isInputProfileEnabled()) return new InputProfile()
}

export function describeAppInput(request: AppChatRequest): InputSegment[] | undefined {
  if (request[messageSegments]) return request[messageSegments]
  const profile = pendingInputProfile()
  if (!profile) return
  const team = request.teamContext
  const provenance = request.recorded?.provenance
  // Transcript records can omit redeliveries. Only the local assembler knows the boundaries of a batch.
  if (request.recordedMessages) profile.add('context', request.message)
  else if (request.wakeSource === 'reminder') profile.add('reminder', request.message)
  else if (provenance) profile.add(deliveredInputSource(provenance), request.message)
  else if (request.internalAssistantResult || request.wakeSource === 'conversation_send') profile.add('collaboration', request.message)
  else if (request.imSession || request.recorded || request.relayOrigin) profile.add('context', request.message)
  else if (team && !request.humanInput) profile.add(teamInputSource(team.kind), request.message)
  else profile.add('user', request.message)
  return profile.result(request.message)
}
