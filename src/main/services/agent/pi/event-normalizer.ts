/**
 * pi event normalizer.
 *
 * Translates pi RPC session events (the canonical vocabulary in pi's `json.md`)
 * into the CC-shaped frame sequence Halo's stream processor consumes
 * (see `services/agent/DESIGN.md` §2):
 *
 *   message_start                     — once per assistant message (`turn_start`)
 *   content_block_start/_delta/_stop  — from message_update subevents
 *   assistant aggregates              — one content block in final form at its
 *                                       block stop (before the matching
 *                                       tool_result for tool_use blocks)
 *   user.tool_result                  — from `tool_execution_end`
 *   message_delta + message_stop      — at `turn_end`, carrying the final
 *                                       usage and stop reason
 *
 * The session adapter owns the turn interval (prompt accepted →
 * `agent_settled`); this class is pure event→frame translation and keeps no
 * transport state.
 */

import { randomUUID } from 'crypto'
import type { PiSessionEvent } from './types'

type CcFrame = Record<string, any>

interface BlockState {
  index: number
  kind: 'text' | 'thinking' | 'tool'
  opened: boolean
  /** True once stop+aggregate were emitted; closeMessage must not repeat them. */
  stopped: boolean
  text: string
  toolId: string
  toolName: string
  argsJson: string
}

export interface PiNormalizerParams {
  sessionId: string
  model: string
  servers?: { name: string; status: 'connected' | 'failed' }[]
  tools?: string[]
}

export class PiEventNormalizer {
  private sessionId: string
  private model: string
  private readonly servers: PiNormalizerParams['servers']
  private readonly tools: string[]

  private messageOpen = false
  private messageId: string | null = null
  private messageUsage: Record<string, number> | null = null
  private readonly blocks = new Map<number, BlockState>()
  private nextBlockIndex = 0
  private turnUsage: Record<string, number> | null = null
  private finalText = ''
  private stopReason: string | null = null
  private failureMessage: string | null = null

  constructor(params: PiNormalizerParams) {
    this.sessionId = params.sessionId
    this.model = params.model
    this.servers = params.servers
    this.tools = params.tools ?? []
  }

  setSessionId(sessionId: string): void {
    this.sessionId = sessionId
  }

  setModel(model: string): void {
    this.model = model
  }

  /** Reset per-turn accumulators. Called by the session adapter at turn open. */
  beginTurn(): CcFrame[] {
    this.finalText = ''
    this.turnUsage = null
    this.stopReason = null
    this.failureMessage = null
    return [this.createInit()]
  }

  /** The `result` frame closes the turn; `reason` forces an error outcome. */
  endTurn(reason?: string, reachedLimit?: number): CcFrame[] {
    const frames: CcFrame[] = []
    if (this.messageOpen) frames.push(...this.closeMessage())
    const outcome = resultOutcome(reason ?? this.failureMessage, this.stopReason)
    const usage = this.turnUsage ?? emptyUsage()
    frames.push({
      type: 'result',
      subtype: reachedLimit ? 'error_max_turns' : outcome.subtype,
      ...(reachedLimit ? { num_turns: reachedLimit, errors: [`Reached maximum number of turns (${reachedLimit})`] } : {}),
      session_id: this.sessionId,
      result: outcome.isError ? (reason ?? this.failureMessage ?? 'pi run failed') : this.finalText,
      is_error: Boolean(reachedLimit) || outcome.isError,
      usage,
      cumulative_usage: usage,
      stop_reason: outcome.stopReason,
    })
    return frames
  }

  /** Whether this event is the turn-closing `agent_settled`. */
  static isSettled(event: PiSessionEvent): boolean {
    return event.type === 'agent_settled'
  }

  handle(event: PiSessionEvent): CcFrame[] {
    switch (event.type) {
      case 'turn_start':
        return this.openMessage()
      case 'message_update':
        return this.handleMessageUpdate(event)
      case 'tool_execution_end':
        return this.handleToolExecutionEnd(event)
      case 'turn_end':
        return this.handleTurnEnd(event)
      case 'compaction_end': {
        const result = event.result as { tokensBefore?: number } | undefined
        if (event.aborted || !result) {
          if (event.errorMessage) console.warn(`[Pi] Compaction failed: session=${this.sessionId}`)
          return []
        }
        return [{
          type: 'system',
          subtype: 'compact_boundary',
          session_id: this.sessionId,
          compact_metadata: { trigger: event.reason === 'manual' ? 'manual' : 'auto', pre_tokens: result.tokensBefore },
        }]
      }
      default:
        // `agent_start`, `agent_end`, user-role message events, queue and
        // state events carry no CC-visible payload for pi. User messages in
        // particular are dropped on purpose: Halo already rendered the user's
        // own bubble.
        return []
    }
  }

  // --------------------------------------------------------------------------
  // Message and block lifecycle
  // --------------------------------------------------------------------------

  private openMessage(): CcFrame[] {
    const frames: CcFrame[] = []
    if (this.messageOpen) frames.push(...this.closeMessage())
    this.messageOpen = true
    this.messageId = randomUUID()
    this.messageUsage = null
    this.blocks.clear()
    this.nextBlockIndex = 0
    frames.push(streamEvent({
      type: 'message_start',
      message: {
        id: this.messageId,
        type: 'message',
        role: 'assistant',
        model: this.model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: emptyUsage(),
      },
    }))
    return frames
  }

  private closeMessage(): CcFrame[] {
    if (!this.messageOpen) return []
    this.messageOpen = false
    const frames: CcFrame[] = []
    // Aggregates were already emitted per block at its *_end event; closing the
    // message only closes blocks the provider never finished, so a finished
    // block is never emitted twice.
    for (const state of Array.from(this.blocks.values())) {
      if (!state.opened || state.stopped) continue
      frames.push(this.stopBlock(state))
      frames.push(this.aggregateBlock(state))
    }
    this.blocks.clear()
    frames.push(streamEvent({
      type: 'message_delta',
      delta: { stop_reason: this.stopReason ?? 'end_turn', stop_sequence: null },
      usage: this.messageUsage ?? emptyUsage(),
    }))
    frames.push(streamEvent({ type: 'message_stop' }))
    if (this.messageUsage) this.turnUsage = addUsage(this.turnUsage, this.messageUsage)
    return frames
  }

  private createBlockState(kind: BlockState['kind'], toolId = '', toolName = ''): BlockState {
    return {
      index: this.nextBlockIndex++,
      kind,
      opened: false,
      stopped: false,
      text: '',
      toolId,
      toolName,
      argsJson: '',
    }
  }

  private stopBlock(state: BlockState): CcFrame {
    state.stopped = true
    return streamEvent({ type: 'content_block_stop', index: state.index })
  }

  private aggregateBlock(state: BlockState): CcFrame {
    let content: Record<string, unknown>
    if (state.kind === 'text') {
      content = { type: 'text', text: state.text }
    } else if (state.kind === 'thinking') {
      content = { type: 'thinking', thinking: state.text }
    } else {
      content = {
        type: 'tool_use',
        id: state.toolId,
        name: mapToolName(state.toolName),
        input: safeJsonParse(state.argsJson),
      }
    }
    return {
      type: 'assistant',
      message: {
        id: this.messageId ?? randomUUID(),
        role: 'assistant',
        content: [content],
      },
    }
  }

  private openTextBlock(contentIndex: number, kind: 'text' | 'thinking'): BlockState {
    let state = this.blocks.get(contentIndex)
    if (!state) {
      state = this.createBlockState(kind)
      this.blocks.set(contentIndex, state)
    }
    if (!state.opened) {
      state.opened = true
      state.kind = kind
    }
    return state
  }

  private openToolBlock(contentIndex: number, toolId: string, toolName: string): BlockState {
    let state = this.blocks.get(contentIndex)
    if (!state) {
      state = this.createBlockState('tool', toolId, toolName)
      this.blocks.set(contentIndex, state)
    }
    if (!state.opened) {
      state.opened = true
      state.toolId = toolId || state.toolId
      state.toolName = toolName || state.toolName
    }
    return state
  }

  // --------------------------------------------------------------------------
  // Event handlers
  // --------------------------------------------------------------------------

  private handleMessageUpdate(event: PiSessionEvent): CcFrame[] {
    const usage = readUsage(event.usage)
    if (usage) this.messageUsage = usage
    const nested = event.assistantMessageEvent as Record<string, unknown> | undefined
    if (!nested || typeof nested !== 'object') return []
    const contentIndex = typeof nested.contentIndex === 'number' ? nested.contentIndex : 0

    switch (nested.type) {
      case 'text_start':
        return this.startContentBlock(contentIndex, 'text')
      case 'text_delta':
        return this.appendText(contentIndex, String(nested.delta ?? ''))
      case 'text_end':
        return this.finishText(contentIndex, 'text', String(nested.content ?? ''))
      case 'thinking_start':
        return this.startContentBlock(contentIndex, 'thinking')
      case 'thinking_delta':
        return this.appendThinking(contentIndex, String(nested.delta ?? ''))
      case 'thinking_end':
        return this.finishText(contentIndex, 'thinking', String(nested.content ?? ''))
      case 'toolcall_start':
        return this.startToolCall(contentIndex, nested)
      case 'toolcall_delta':
        return this.appendToolArguments(contentIndex, String(nested.delta ?? ''))
      case 'toolcall_end':
        return this.finishToolCall(contentIndex, nested)
      case 'error':
        this.failureMessage = String(nested.error ?? nested.reason ?? 'pi stream error')
        return []
      default:
        // `start` and `done` are provider-lifecycle records the normal agent
        // loop already folded into message_start/message_end.
        return []
    }
  }

  private startContentBlock(contentIndex: number, kind: 'text' | 'thinking'): CcFrame[] {
    const state = this.openTextBlock(contentIndex, kind)
    const frames: CcFrame[] = this.messageOpen ? [] : this.openMessage()
    frames.push(streamEvent({
      type: 'content_block_start',
      index: state.index,
      content_block: kind === 'text' ? { type: 'text', text: '' } : { type: 'thinking', thinking: '' },
    }))
    return frames
  }

  private appendText(contentIndex: number, text: string): CcFrame[] {
    if (!text) return []
    const state = this.openTextBlock(contentIndex, 'text')
    state.text += text
    return [streamEvent({
      type: 'content_block_delta',
      index: state.index,
      delta: { type: 'text_delta', text },
    })]
  }

  private appendThinking(contentIndex: number, text: string): CcFrame[] {
    if (!text) return []
    const state = this.openTextBlock(contentIndex, 'thinking')
    state.text += text
    return [streamEvent({
      type: 'content_block_delta',
      index: state.index,
      delta: { type: 'thinking_delta', thinking: text },
    })]
  }

  private finishText(contentIndex: number, kind: 'text' | 'thinking', content: string): CcFrame[] {
    const state = this.openTextBlock(contentIndex, kind)
    // The completed content is authoritative — replace what deltas built.
    state.text = content
    if (kind === 'text') this.finalText = content
    return [
      this.stopBlock(state),
      this.aggregateBlock(state),
    ]
  }

  private startToolCall(contentIndex: number, nested: Record<string, unknown>): CcFrame[] {
    const toolId = typeof nested.id === 'string' ? nested.id : randomUUID()
    const toolName = typeof nested.toolName === 'string' ? nested.toolName : ''
    const state = this.openToolBlock(contentIndex, toolId, toolName)
    const frames: CcFrame[] = this.messageOpen ? [] : this.openMessage()
    frames.push(streamEvent({
      type: 'content_block_start',
      index: state.index,
      content_block: { type: 'tool_use', id: state.toolId, name: mapToolName(state.toolName), input: {} },
    }))
    return frames
  }

  private appendToolArguments(contentIndex: number, delta: string): CcFrame[] {
    if (!delta) return []
    const state = this.openToolBlock(contentIndex, '', '')
    state.argsJson += delta
    return [streamEvent({
      type: 'content_block_delta',
      index: state.index,
      delta: { type: 'input_json_delta', partial_json: delta },
    })]
  }

  private finishToolCall(contentIndex: number, nested: Record<string, unknown>): CcFrame[] {
    const toolCall = nested.toolCall as Record<string, unknown> | undefined
    const state = this.openToolBlock(
      contentIndex,
      typeof toolCall?.id === 'string' ? toolCall.id : '',
      typeof toolCall?.name === 'string' ? toolCall.name : '',
    )
    if (toolCall && typeof toolCall.arguments === 'string') state.argsJson = toolCall.arguments
    else if (toolCall && toolCall.arguments != null) state.argsJson = JSON.stringify(toolCall.arguments)
    return [
      this.stopBlock(state),
      this.aggregateBlock(state),
    ]
  }

  private handleToolExecutionEnd(event: PiSessionEvent): CcFrame[] {
    const toolCallId = typeof event.toolCallId === 'string' ? event.toolCallId : ''
    if (!toolCallId) return []
    const isError = event.isError === true
    const content = readToolResult(event.result)
    return [userWithToolResult(toolCallId, content, isError)]
  }

  private handleTurnEnd(event: PiSessionEvent): CcFrame[] {
    const message = event.message as Record<string, unknown> | undefined
    if (message && typeof message === 'object') {
      const stopReason = typeof message.stopReason === 'string' ? message.stopReason : null
      // Pi can retry after a failed turn. Only the last attempt decides the result.
      if (stopReason) {
        this.stopReason = stopReason
        this.failureMessage = stopReason === 'error'
          ? String(message.errorMessage || 'Pi could not complete the request')
          : null
      }
      const finalText = readFinalText(message.content)
      if (finalText) this.finalText = finalText
      // turn_end carries the authoritative usage when message_update never did.
      const usage = readUsage(message.usage)
      if (usage) this.messageUsage = usage
    }
    return []
  }

  // --------------------------------------------------------------------------
  // system.init
  // --------------------------------------------------------------------------

  private createInit(): CcFrame {
    return {
      type: 'system',
      subtype: 'init',
      session_id: this.sessionId,
      model: this.model,
      tools: this.tools,
      mcp_servers: this.servers ?? [],
      slash_commands: [],
      skills: [],
      agents: [],
    }
  }
}

// ============================================================================
// Frame helpers
// ============================================================================

function streamEvent(event: Record<string, unknown>): CcFrame {
  return { type: 'stream_event', event }
}

function userWithToolResult(toolUseId: string, content: string | unknown[], isError: boolean): CcFrame {
  return {
    type: 'user',
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: toolUseId, content, is_error: isError }],
    },
  }
}

/** pi's lowercase tool names → the CC-shaped names Halo's UI renders. */
function mapToolName(name: string): string {
  switch (name) {
    case 'bash': return 'Bash'
    case 'read': return 'Read'
    case 'write': return 'Write'
    case 'edit': return 'Edit'
    case 'grep': return 'Grep'
    default: return name
  }
}

function readUsage(usage: unknown): Record<string, number> | null {
  if (!usage || typeof usage !== 'object') return null
  const u = usage as Record<string, unknown>
  if (typeof u.totalTokens === 'number' && u.totalTokens === 0 &&
      typeof u.input !== 'number' && typeof u.output !== 'number') {
    // Providers that report zero usage until completion keep sending empty
    // records; treat them as "not yet reported".
    return null
  }
  return {
    input_tokens: Number(u.input ?? 0),
    output_tokens: Number(u.output ?? 0),
    cache_read_input_tokens: Number(u.cacheRead ?? 0),
    cache_creation_input_tokens: Number(u.cacheWrite ?? 0),
  }
}

function addUsage(base: Record<string, number> | null, next: Record<string, number>): Record<string, number> {
  return {
    input_tokens: (base?.input_tokens ?? 0) + next.input_tokens,
    output_tokens: (base?.output_tokens ?? 0) + next.output_tokens,
    cache_read_input_tokens: (base?.cache_read_input_tokens ?? 0) + next.cache_read_input_tokens,
    cache_creation_input_tokens: (base?.cache_creation_input_tokens ?? 0) + next.cache_creation_input_tokens,
  }
}

function emptyUsage(): Record<string, number> {
  return {
    input_tokens: 0,
    output_tokens: 0,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
  }
}

function safeJsonParse(json: string): Record<string, unknown> {
  if (!json) return {}
  try {
    const parsed = JSON.parse(json)
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function readToolResult(result: unknown): string | unknown[] {
  if (!result || typeof result !== 'object') return String(result ?? '')
  const content = (result as Record<string, unknown>).content
  if (!Array.isArray(content)) return JSON.stringify(result)
  if (content.some(block => block?.type === 'image')) return content
  return content
    .map(block => (block && typeof block === 'object' ? String((block as Record<string, unknown>).text ?? '') : String(block)))
    .filter(text => text.length > 0)
    .join('\n')
}

/** The last text block of a completed assistant message. */
function readFinalText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const textBlocks = content.filter(
    (block) => block && typeof block === 'object' && (block as Record<string, unknown>).type === 'text'
  )
  const last = textBlocks[textBlocks.length - 1] as Record<string, unknown> | undefined
  return last ? String(last.text ?? '') : ''
}

function resultOutcome(
  failure: string | null,
  stopReason: string | null
): { subtype: string; isError: boolean; stopReason: string } {
  if (failure) {
    return { subtype: 'error_during_execution', isError: true, stopReason: 'error' }
  }
  if (stopReason === 'length' || stopReason === 'max_tokens' || stopReason === 'max_output_tokens') {
    return { subtype: 'success', isError: false, stopReason: 'max_tokens' }
  }
  if (stopReason === 'abort' || stopReason === 'aborted') {
    // pi's abort settles as a stopped run, not a failure — the partial turn
    // text stays visible and the user is not shown an error.
    return { subtype: 'success', isError: false, stopReason: 'end_turn' }
  }
  return { subtype: 'success', isError: false, stopReason: 'end_turn' }
}
