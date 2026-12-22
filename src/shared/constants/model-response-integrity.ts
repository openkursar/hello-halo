/** Engines can wrap the gateway error, but only its message crosses every engine boundary. */
export const MODEL_RESPONSE_INTEGRITY = {
  damaged: 'The model response contained damaged stream data. Please retry.',
  inconsistent: 'The model response contains inconsistent tool data. Please retry.',
  invalid: 'The model response contains invalid tool arguments. Please retry.',
  incomplete: 'The model response contains incomplete tool arguments. Please retry.',
  missing: 'The model response ended before completion. Please retry.',
  late: 'The model changed tool arguments after completing the call. Check earlier actions before retrying.'
} as const

export function isModelResponseIntegrityError(message?: string): boolean {
  if (!message) return false
  // The SDK emits this result only after repeated tool-use finishes without an actual call.
  if (message === 'The model repeatedly returned no answer or tool call. Please try again or check the model server.') return true
  // After a tool checkpoint the engine replaces the transport error with its replay decision.
  return message.includes('Completed tool results were preserved; the request was not replayed.') ||
    message.includes('Tool results remain available in this session, but could not be saved to conversation history.') ||
    message.includes('The model repeatedly returned an unreadable tool call; no tool from that response was executed.') ||
    message.includes('Model stream interrupted after tool calls were committed; automatic replay was stopped') ||
    Object.values(MODEL_RESPONSE_INTEGRITY).some(reason => message.includes(reason))
}
