import { createHash, randomUUID } from 'node:crypto'
import { mediaProtocol } from '../../../shared/constants/media-protocol'
import { ToolInputError } from '../converters/tool-input'
import type { AnthropicContentBlock, AnthropicRequest, BackendConfig, OpenAIChatRequest, OpenAIChatResponse, OpenAIResponsesRequest } from '../types'

interface Call {
  id?: string
  index?: number
  extra_content?: { google?: { thought_signature?: string } }
}

interface SavedCall {
  scope: string
  original: string
  signature: string
  expires: number
  size: number
}

const prefix = 'call_hg_'
const maxBytes = 4 * 1024 * 1024
const lifetime = 30 * 60_000
const saved = new Map<string, SavedCall>()
let bytes = 0

// Engines persist and sometimes log call IDs. Only a random handle may cross that boundary.
function remember(scope: string, original: string, signature: string, size: number): string {
  const now = Date.now()
  for (const [id, entry] of saved) {
    if (entry.expires > now && bytes + size <= maxBytes && saved.size < 2048) break
    saved.delete(id)
    bytes -= entry.size
  }
  const id = prefix + randomUUID().replaceAll('-', '')
  saved.set(id, { original, signature, scope, expires: now + lifetime, size })
  bytes += size
  return id
}

export const interruptedToolMessage = 'The model can no longer continue this tool step. Check the last result before sending a new message. Completed work was not repeated.'

export function geminiTools(config: BackendConfig, request: AnthropicRequest, sessionId?: string) {
  if (!/generativelanguage\.googleapis\.com/i.test(config.url) || mediaProtocol(config.url) !== 'gemini') return
  let scope: string | undefined
  const accountScope = () => scope ??= createHash('sha256')
    .update(JSON.stringify([config.sourceId, config.key, request.model, sessionId])).digest('hex')
  // Use the original turn boundary. Chat conversion moves tool images into a synthetic user message.
  const active = new Set<string>()
  for (let i = request.messages.length - 1; i >= 0; i--) {
    const { role, content } = request.messages[i]
    if (role === 'user' && (!Array.isArray(content) || !content.some(block => block.type === 'tool_result'))) break
    if (role === 'assistant' && Array.isArray(content)) {
      for (const block of content) if (block.type === 'tool_use') active.add(block.id)
    }
  }
  let batchBytes = 0
  let batchCount = 0
  const capture = (call: Call) => {
    const signature = call.extra_content?.google?.thought_signature
    if (typeof signature !== 'string' || !signature) return
    const original = call.id || `call_${randomUUID()}`
    const size = 2 * (original.length + signature.length) + 512
    batchBytes += size
    if (batchBytes > maxBytes || ++batchCount > 2048) throw new Error('The model returned too much tool context. Try a shorter task.')
    call.id = remember(accountScope(), original, signature, size)
  }
  return {
    sensitive: active.size > 0 || !!request.tools?.length,
    capture,
    // Replacing IDs before conversion would make duplicate upstream calls appear distinct.
    captureResponse(response: OpenAIChatResponse, content: AnthropicContentBlock[]) {
      const calls = response?.choices?.[0]?.message?.tool_calls
      if (!calls?.length) return
      let index = 0
      for (const block of content) {
        if (block.type !== 'tool_use') continue
        const call = calls[index++]
        if (!call || (call.id && call.id !== block.id)) throw new ToolInputError('inconsistent')
        capture(call)
        if (call.id) block.id = call.id
      }
    },
    restore(body: OpenAIChatRequest | OpenAIResponsesRequest): boolean {
      if (!active.size || !('messages' in body)) return true
      // Locate the active calls from the tail, then restore each result in wire order.
      let start = body.messages.length
      let remaining = active.size
      while (remaining > 0 && start > 0) {
        const message = body.messages[--start]
        if (message.role === 'assistant') remaining -= message.tool_calls?.length ?? 0
      }
      const ids = new Map<string, string>()
      for (let i = start; i < body.messages.length; i++) {
        const message = body.messages[i]
        if (message.role === 'assistant') {
          for (const call of message.tool_calls ?? []) {
            if (!call.id.startsWith(prefix) || !active.has(call.id)) continue
            const entry = saved.get(call.id)
            if (!entry || entry.scope !== accountScope() || entry.expires <= Date.now()) return false
            ids.set(call.id, entry.original)
            Object.assign(call, { id: entry.original, extra_content: { google: { thought_signature: entry.signature } } })
          }
        } else if (message.role === 'tool') {
          message.tool_call_id = ids.get(message.tool_call_id) ?? message.tool_call_id
        }
      }
      return true
    },
  }
}
