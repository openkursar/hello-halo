/**
 * Base Stream Handler
 *
 * Provides shared functionality for stream conversion:
 * - State management
 * - Block lifecycle management
 * - SSE parsing utilities
 */

import type { Response as ExpressResponse } from 'express'
import { jsonrepair } from 'jsonrepair'
import { SSEWriter } from './sse-writer'
import { StreamProgress } from './stream-diagnostics'
import type { StreamDiagnostics } from '../../services/proxy-fetch'
import { MODEL_RESPONSE_INTEGRITY } from '../../../shared/constants/model-response-integrity'
import type { AnthropicStopReason, AnthropicRefusalDetails, AnthropicWebSearchResult, StreamToolCallState } from '../types'
import { generateToolCallId } from '../utils/id'
import { providerErrorMessage, type ProviderCredentials } from '../utils/provider-error'
import { SSEDecoder, SSEDecodeError, type SSEFrame } from './sse-decoder'
import { sameToolInput, toolInputObject } from '../converters/tool-input'
import { estimateUsageTokens } from '../utils/usage-estimator'
import { createEmptyUsage, type NormalizedUsage } from '../converters/response/usage'

// ============================================================================
// Stream State
// ============================================================================

export interface StreamState {
  started: boolean
  finished: boolean
  messageId: string
  model: string
  /** The block deltas go to; null between blocks. */
  currentBlock: {
    index: number
    type: 'text' | 'thinking' | 'tool_use' | 'web_search_tool_result'
    /** Upstream tool-call key of a tool_use block. */
    toolIndex?: number
  } | null
  /** Index the next block takes; an index is never reused within a message. */
  nextBlockIndex: number
  /** Set once a non-thinking block opens; thinking after that is dropped. */
  reasoningClosed: boolean
  usage: NormalizedUsage
  stopReason: AnthropicStopReason | null
  /** The provider's explanation, when it stopped with a refusal. */
  stopDetails: AnthropicRefusalDetails | null
  // Debug: accumulated content
  accumulatedText: string
  accumulatedThinking: string
}

type BlockType = NonNullable<StreamState['currentBlock']>['type']

interface ToolCallState extends StreamToolCallState {
  output: 'streaming' | 'queued' | 'delivered'
  emittedChars: number
  complete: boolean
  waitForStop: boolean
  initialInput?: 'prefix' | 'fallback'
  sealed: boolean
}

type DeferredBlock =
  | { type: 'tool_use'; index: number; tool: ToolCallState }
  | { type: 'text' | 'thinking'; index: number; start: number; end: number; signature?: string }
  | { type: 'web_search_tool_result'; index: number; toolUseId: string; results: AnthropicWebSearchResult[] }

export function createInitialState(model: string): StreamState {
  return {
    started: false,
    finished: false,
    messageId: `msg_${Date.now()}`,
    model,
    currentBlock: null,
    nextBlockIndex: 0,
    reasoningClosed: false,
    usage: createEmptyUsage(),
    stopReason: null,
    stopDetails: null,
    accumulatedText: '',
    accumulatedThinking: ''
  }
}

/**
 * Whether incomplete tool arguments may be closed with `suffix`: it only
 * closes brackets, and the arguments end right after a whole
 * string, container, `true`, `false` or `null`. A number may still be growing
 * (`90` of `9000`) and an unfinished string needs a quote, so neither passes.
 */
function closesAfterWholeValue(args: string, suffix: string): boolean {
  return /^[\s\]}]+$/.test(suffix) && /["\]}el]\s*$/.test(args)
}

// ============================================================================
// Base Stream Handler
// ============================================================================

export interface StreamContext {
  credentials?: ProviderCredentials
  awaitingContent?: () => boolean
  collecting?: boolean
}

export interface StreamHandlerOptions extends StreamContext {
  /** Upstream failures may quote private tool input in any field. */
  privateStream?: boolean
  diagnostics?: StreamDiagnostics
  model?: string
  debug?: boolean
  /**
   * Deferred input-token estimate started at request dispatch (see
   * usage-estimator.ts). Awaited only when the upstream omitted usage —
   * settled long before stream finish, so the await never blocks.
   */
  estimateInputTokens?: () => Promise<number>
}

export abstract class BaseStreamHandler {
  protected writer: SSEWriter
  protected state: StreamState
  protected debug: boolean
  protected readonly privateStream: boolean
  protected progress?: StreamProgress
  private estimateInputTokens?: () => Promise<number>

  // Tool call tracking
  protected toolCallMap = new Map<number, ToolCallState>()
  protected readonly toolIds = new Set<string>()
  /** Whitespace-only text chunks dropped while a tool call was open. */
  private droppedToolCallWhitespace = 0
  // Only an unfinished tool holds up following blocks. Its arguments can keep
  // arriving under an earlier index; that tail is checked again at stream end.
  private deferredBlocks: DeferredBlock[] | null = null
  private pendingError: { message: string; type: string } | null = null
  private streamFailure: string | null = null

  constructor(res: ExpressResponse, private readonly options: StreamHandlerOptions = {}) {
    this.privateStream = options.privateStream === true
    if (!this.privateStream && options.diagnostics?.log.enabled()) this.progress = new StreamProgress(options.diagnostics)
    this.debug = !this.privateStream && options.debug === true
    this.writer = new SSEWriter(res, { debug: this.debug })
    this.state = createInitialState(options.model || 'unknown')
    this.estimateInputTokens = options.estimateInputTokens
  }

  abstract processStream(stream: unknown): Promise<void>

  protected providerFailure(envelope: unknown, privateError?: { message: string; type: string }): void {
    if (!this.state.started) {
      this.estimateInputTokens = undefined
      const usage = this.state.usage
      if (usage.inputTokens || usage.outputTokens || usage.cacheReadTokens || usage.cacheCreationTokens) this.ensureMessageStarted()
    }
    if (this.privateStream || privateError) {
      this.writeError(privateError?.message ?? 'The model response failed. Please retry.', 'upstream_error', undefined, privateError?.type)
    } else {
      this.writeError(providerErrorMessage(envelope, this.options.credentials))
    }
  }

  protected async consumeStream(
    stream: unknown,
    receive: (frame: Extract<SSEFrame, { kind: 'data' }>) => void,
    interruptedTail?: (data: Record<string, unknown>) => void
  ): Promise<void> {
    if (!stream) {
      this.progress?.finish('empty')
      this.writer.sendError(502, 'api_error', 'Empty stream from provider')
      return
    }

    const decoder = new SSEDecoder()
    const consume = (frames: Iterable<SSEFrame>, unterminated = false) => {
      for (const frame of frames) {
        if (frame.kind === 'comment') this.progress?.comment()
        if (frame.kind === 'done') {
          this.progress?.event('[DONE]')
          this.markStreamCompleted()
          this.markFinished()
        } else if (frame.kind === 'data') {
          if (unterminated && this.options.awaitingContent?.() && !this.acceptHeldTail(frame)) {
            this.writeError(MODEL_RESPONSE_INTEGRITY.missing, 'truncated_event')
            break
          }
          receive(frame)
        }
        if (this.isFinished) break
      }
    }

    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
    let needsCancel = false
    try {
      reader = (stream as ReadableStream<Uint8Array>).getReader()
      while (!this.isFinished) {
        // A rejected read already closed the stream; cancelling it would report the same error twice.
        needsCancel = false
        const chunk = await reader.read()
        if (chunk.done) break
        needsCancel = true
        this.recordChunk(chunk.value.byteLength)
        consume(decoder.push(chunk.value))
      }
      if (!this.isFinished) {
        // EOF can expose a complete last line, but cannot authorize filling in missing tool input.
        const stopped = this.state.stopReason === 'end_turn' || this.state.stopReason === 'tool_use'
        consume(decoder.finish(), true)
        if (!stopped && !this.pendingError && (this.state.stopReason === 'end_turn' || this.state.stopReason === 'tool_use') &&
            !this.hasOnlyCompleteToolInputs()) this.writeError(MODEL_RESPONSE_INTEGRITY.missing, 'truncated_event')
      }
    } catch (error) {
      if (error instanceof SSEDecodeError) {
        if (this.state.stopReason === 'refusal') {
          console.warn(`[StreamHandler] Ignored damaged tail after refusal (reason=${error.code})`)
        } else if (this.awaitingUsage) {
          this.streamFailure = `usage tail unavailable, reason=${error.code}`
        } else {
          this.writeError(MODEL_RESPONSE_INTEGRITY.damaged, error.code)
        }
      } else {
        // A reset can leave a complete refusal in the last unterminated line, never a new action.
        if (interruptedTail && !this.isFinished) {
          try {
            for (const frame of decoder.finish()) {
              if (frame.kind === 'data') interruptedTail(frame.data)
            }
          } catch {
            // The original transport failure is reported below.
          }
        }
        this.handleStreamError(error)
      }
    } finally {
      // An upstream can keep the connection open after the last event.
      if (reader) {
        if (needsCancel) void reader.cancel().catch(() => console.warn('[StreamHandler] Could not cancel the upstream reader'))
        reader.releaseLock()
      }
      await this.finishMessage()
    }
  }

  // ============================================================================
  // State Management
  // ============================================================================

  private acceptHeldTail({ data, event }: Extract<SSEFrame, { kind: 'data' }>): boolean {
    const type = data.type || event
    if (type === 'error' || event === 'error' || data.error) return true
    if (!this.isSettlement) return type === 'message_delta' && (data.delta as { stop_reason?: string })?.stop_reason === 'refusal'
    if (!this.isSettlement(data, event)) return false
    // A confirmed call may still be waiting for an earlier output position, not for more input.
    for (const tool of this.toolCallMap.values()) {
      if (tool.waitForStop || !tool.id || !tool.name) return false
      if (!this.state.stopReason && !tool.complete && !this.hasCompleteToolInput(tool)) return false
    }
    return this.toolCallMap.size > 0 || (!!this.options.collecting &&
      (/\S/.test(this.state.accumulatedText) || /\S/.test(this.state.accumulatedThinking)))
  }

  protected isSettlement?(data: Record<string, unknown>, event?: string): boolean
  protected awaitingUsage = false

  protected get isFinished(): boolean {
    return this.state.finished || this.writer.isClosed
  }

  protected recordChunk(size: number): void {
    if (this.progress && !this.progress.enabled) this.progress = undefined
    this.progress?.chunk(size)
  }

  protected markFinished(): void {
    this.state.finished = true
  }

  protected markStreamCompleted(): void {
    if (this.state.stopReason === null && !this.pendingError) {
      this.state.stopReason = this.toolCallMap.size > 0 ? 'tool_use' : 'end_turn'
    }
  }

  protected handleStreamError(error: unknown): void {
    this.progress?.failed(error)
    if (this.writer.isClosed || this.pendingError) return
    const detail = (this.privateStream ? null : error) as { name?: unknown; code?: unknown; cause?: { code?: unknown }; message?: unknown } | null
    const identifier = (value: unknown) => typeof value === 'string' && /^[\w.-]{1,80}$/.test(value) ? value : 'unknown'
    // Transport errors may embed a URL or quote a payload; neither belongs in main.log.
    const message = typeof detail?.message === 'string'
      ? detail.message.replace(/https?:\/\/\S+/gi, '<url>')
        .replace(/(["'`])[\s\S]*?\1/g, '<redacted>')
        .replace(/[\[{][\s\S]*/, '<redacted>')
        .replace(/\?[^\s]*/g, '?<redacted>')
        .replace(/[\r\n][\s\S]*/, '').slice(0, 200)
      : 'unknown'
    this.streamFailure = `name=${identifier(detail?.name)}, code=${identifier(detail?.code ?? detail?.cause?.code)}, message=${message}`
    if (this.state.stopReason === null) {
      this.writeError('The model response stream failed before completion. Please retry.', 'stream_failure')
    }
  }

  protected updateModel(model: string): void {
    if (model) {
      this.state.model = model
    }
  }

  protected updateUsage(usage: Partial<NormalizedUsage>): void {
    if (usage.inputTokens !== undefined) {
      this.state.usage.inputTokens = usage.inputTokens
    }
    if (usage.outputTokens !== undefined) {
      this.state.usage.outputTokens = usage.outputTokens
    }
    if (usage.cacheReadTokens !== undefined) {
      this.state.usage.cacheReadTokens = usage.cacheReadTokens
    }
    if (usage.cacheCreationTokens !== undefined) {
      this.state.usage.cacheCreationTokens = usage.cacheCreationTokens
    }
  }

  // ============================================================================
  // Message Lifecycle
  // ============================================================================

  protected ensureMessageStarted(): boolean {
    if (this.isFinished) return false

    if (!this.state.started) {
      this.state.started = true
      return this.writer.writeMessageStart(this.state.messageId, this.state.model)
    }

    return true
  }

  protected finishPendingTools?(): void

  protected finalizeTools(): void {
    for (const tool of this.toolCallMap.values()) {
      if (!tool.name) return this.rejectTool('missing_tool_name', tool)
      if (!tool.id) tool.id = generateToolCallId()
      if (tool.output !== 'delivered' && !this.prepareToolArguments(tool)) return
    }
    this.finishPendingTools?.()
  }

  protected async finishMessage(): Promise<void> {
    if (this.writer.isClosed) {
      this.progress?.finish('writer_closed')
      return
    }
    const upstreamStop = this.state.stopReason

    // A stream that errored already holds pendingError, so this is a clean
    // close. Some gateways send no stop events at all; parseable tool input
    // is then whole, and only closing brackets would be guesswork.
    let stopInferred = false
    if (!this.pendingError && this.state.stopReason === null) {
      if (this.toolCallMap.size === 0) this.state.stopReason = 'end_turn'
      else if (this.hasOnlyCompleteToolInputs()) {
        this.state.stopReason = 'tool_use'
        stopInferred = true
      } else this.writeError(MODEL_RESPONSE_INTEGRITY.missing, 'missing_completion')
    }

    if (!this.pendingError && this.toolCallMap.size) this.finalizeTools()
    // An inferred stop at EOF isn't the provider's completion; invalid tool input can veto either.
    this.progress?.finish(this.pendingError ? 'rejected' : upstreamStop ? 'completed' : 'eof')
    if (this.pendingError) {
      this.closeCurrentBlock()
      await this.applyUsageFallback()
      if (this.state.started) this.writer.writeMessageDelta(null, this.state.usage)
      this.writer.writeError(this.pendingError.message, this.pendingError.type)
      this.writer.end()
      return
    }
    if (this.streamFailure) {
      console.warn(`[StreamHandler] Stream failed after completion (model=${this.state.model}, stop=${this.state.stopReason}, ${this.streamFailure})`)
    }
    this.closeCurrentBlock()
    this.flushDeferredBlocks()

    if (this.debug) {
      if (this.state.accumulatedThinking) {
        console.log(`[StreamHandler] Accumulated thinking:\n${this.state.accumulatedThinking}`)
      }
      if (this.state.accumulatedText) {
        console.log(`[StreamHandler] Accumulated text:\n${this.state.accumulatedText}`)
      }
    }

    // A media reply may start with a transcript or text read from a private image.
    if (!this.privateStream) {
      const tools = [...this.toolCallMap.values()].map(t => t.name)
      const textPreview = this.state.accumulatedText
        ? this.state.accumulatedText.slice(0, 80).replace(/\n/g, '↵')
        : ''
      if (tools.length > 0) {
        const dropped = this.droppedToolCallWhitespace
          ? ` (dropped ${this.droppedToolCallWhitespace} whitespace text chunks inside tool calls)`
          : ''
        const inferred = stopInferred ? ' (upstream sent no stop reason)' : ''
        console.log(`[LLM] model=${this.state.model} stop=${this.state.stopReason}${inferred} → tool_calls=[${tools.join(',')}]${dropped}`)
        if (this.debug) {
          for (const [idx, tc] of this.toolCallMap) {
            console.log(`[LLM] tool[${idx}] ${tc.name} args (${tc.arguments.length} chars)`)
          }
        }
      } else if (textPreview) {
        console.log(`[LLM] model=${this.state.model} stop=${this.state.stopReason} → text="${textPreview}"`)
      } else {
        console.log(`[LLM] model=${this.state.model} stop=${this.state.stopReason} → (empty, thinking_len=${this.state.accumulatedThinking.length})`)
      }
    }

    // A reply that said nothing stays without text. The engine keeps every
    // block in its history, so filler written here would be replayed to every
    // later model as if this one had said it.

    await this.applyUsageFallback()

    // Write message_delta
    this.writer.writeMessageDelta(this.state.stopReason || 'end_turn', this.state.usage, this.state.stopDetails)

    // Write message_stop
    this.writer.writeMessageStop()

    // End response
    this.writer.end()

    this.state.finished = true
  }

  /**
   * Bias-high usage fallback for upstreams that omit usage entirely.
   *
   * The final message_delta is the single source of token accounting for
   * every downstream consumer (SDK context display, llm.invocation telemetry,
   * automation run records); leaving it at 0 silently zeroes all of them.
   * Estimation contract: may over-count, must never under-count (see
   * usage-estimator.ts).
   *
   * Input side awaits the deferred estimate started at dispatch time — by
   * stream finish it has settled, so the await is a resolved-promise
   * microtask. Output side runs a single char pass over text already
   * accumulated in state (KB-scale).
   *
   * Gated on `state.started`: a stream that never produced a message (e.g.
   * upstream error before any chunk) was likely never charged, so no tokens
   * are attributed to it.
   *
   * The input side keys off the whole prompt accounting, not `inputTokens`
   * alone: a fully cache-hit prompt legitimately reports zero new input, and
   * estimating over it would replace a truthful zero with a full-context guess.
   */
  private async applyUsageFallback(): Promise<void> {
    if (!this.state.started) return
    const usage = this.state.usage
    const hasPromptAccounting =
      usage.inputTokens + usage.cacheReadTokens + usage.cacheCreationTokens > 0
    if (hasPromptAccounting && usage.outputTokens > 0) return

    try {
      const needInput = !hasPromptAccounting && !!this.estimateInputTokens
      const needOutput = usage.outputTokens === 0

      if (needInput) {
        usage.inputTokens = await this.estimateInputTokens!()
      }
      if (needOutput) {
        let raw = estimateUsageTokens(this.state.accumulatedText)
        raw += estimateUsageTokens(this.state.accumulatedThinking)
        for (const tc of this.toolCallMap.values()) {
          raw += estimateUsageTokens(tc.arguments)
        }
        if (raw > 0) usage.outputTokens = raw
      }
      if (needInput || needOutput) {
        console.log(
          `[StreamHandler] usage fallback applied: input=${usage.inputTokens} output=${usage.outputTokens} (bias-high estimate, model=${this.state.model})`
        )
      }
    } catch (err) {
      // Fallback must never break stream finalization.
      console.warn('[StreamHandler] usage fallback failed:', err)
    }
  }

  // ============================================================================
  // Block Lifecycle
  // ============================================================================
  // One block is open at a time, and each block takes the next index: a client
  // that checks the Messages stream rejects a start at an index already used,
  // even one whose block has stopped.

  /** Close the open block and give a new block the next index. */
  private beginBlock(type: BlockType, toolIndex?: number): number {
    this.closeCurrentBlock()
    const index = this.state.nextBlockIndex++
    this.state.currentBlock = { index, type, toolIndex }
    if (type !== 'thinking') {
      this.state.reasoningClosed = true
    }
    return index
  }

  protected closeCurrentBlock(): void {
    const block = this.state.currentBlock
    if (!block) return

    if (!this.deferredBlocks) {
      const tool = block.toolIndex === undefined ? undefined : this.toolCallMap.get(block.toolIndex)
      if (tool) {
        if (!this.pendingError) {
          if (tool.complete || (!tool.waitForStop && this.hasCompleteToolInput(tool))) this.deliverTool(tool)
          else this.deferredBlocks = [{ type: 'tool_use', index: block.index, tool }]
        }
      } else {
        this.writer.writeBlockStop(block.index)
      }
    }
    this.state.currentBlock = null
  }

  protected endToolBlock(toolIndex: number): void {
    const tool = this.toolCallMap.get(toolIndex)
    if (!tool) return
    tool.waitForStop = false
    tool.sealed = true
    if (this.state.currentBlock?.toolIndex === toolIndex) this.closeCurrentBlock()
  }

  protected hasCompleteToolInput(tool: ToolCallState): boolean {
    tool.complete = !!tool.arguments && toolInputObject(tool.arguments) !== undefined
    return tool.complete
  }

  protected hasOnlyCompleteToolInputs(): boolean {
    for (const tool of this.toolCallMap.values()) {
      if (!tool.complete && !this.hasCompleteToolInput(tool)) return false
    }
    return true
  }

  /** Normal stops may omit closing brackets, but never part of a value. */
  private prepareToolArguments(tool: ToolCallState): boolean {
    if (tool.complete || this.hasCompleteToolInput(tool)) return true

    if (this.state.stopReason !== 'end_turn' && this.state.stopReason !== 'tool_use') {
      this.writeError(MODEL_RESPONSE_INTEGRITY.incomplete, 'truncated_tool', tool)
      return false
    }

    // Providers may omit deltas for a tool with no parameters.
    if (!tool.arguments) {
      tool.complete = true
      return true
    }

    try {
      const repaired = jsonrepair(tool.arguments)
      const input = JSON.parse(repaired)
      if (typeof input !== 'object' || input === null || Array.isArray(input) || !repaired.startsWith(tool.arguments)) {
        this.writeError(MODEL_RESPONSE_INTEGRITY.invalid, 'invalid_tool', tool)
        return false
      }

      const suffix = repaired.slice(tool.arguments.length)
      if (!closesAfterWholeValue(tool.arguments, suffix)) {
        this.writeError(MODEL_RESPONSE_INTEGRITY.incomplete, 'truncated_tool', tool)
        return false
      }
      console.warn(
        `[StreamHandler] Repaired malformed tool args for "${tool.name}": ` +
        `appended ${suffix.length} closing characters (${tool.arguments.length} → ${repaired.length} chars)`
      )
      tool.arguments = repaired
      tool.complete = true
      return true
    } catch {
      this.writeError(MODEL_RESPONSE_INTEGRITY.invalid, 'invalid_tool', tool)
      return false
    }
  }

  private deliverTool(tool: ToolCallState): void {
    const index = tool.contentBlockIndex
    if (tool.output === 'queued') this.writer.writeToolUseBlockStart(index, tool.id, tool.name)
    if (tool.arguments.length > tool.emittedChars) {
      this.writer.writeInputJsonDelta(index, tool.arguments.slice(tool.emittedChars))
      tool.emittedChars = tool.arguments.length
    }
    if (this.writer.writeBlockStop(index)) tool.output = 'delivered'
  }

  private flushDeferredBlocks(): void {
    if (!this.deferredBlocks) return
    for (const block of this.deferredBlocks) {
      if (this.writer.isClosed) break
      switch (block.type) {
        case 'tool_use':
          this.deliverTool(block.tool)
          continue
        case 'text':
          this.writer.writeTextBlockStart(block.index)
          if (block.end > block.start) this.writer.writeTextDelta(block.index, this.state.accumulatedText.slice(block.start, block.end))
          break
        case 'thinking':
          this.writer.writeThinkingBlockStart(block.index)
          if (block.end > block.start) this.writer.writeThinkingDelta(block.index, this.state.accumulatedThinking.slice(block.start, block.end))
          if (block.signature) this.writer.writeSignatureDelta(block.index, block.signature)
          break
        case 'web_search_tool_result':
          this.writer.writeWebSearchBlockStart(block.index, block.toolUseId, block.results)
          break
      }
      this.writer.writeBlockStop(block.index)
    }
    this.deferredBlocks = null
  }

  private startTextBlock(): number {
    const open = this.state.currentBlock
    if (open?.type === 'text') return open.index

    const index = this.beginBlock('text')
    if (this.deferredBlocks) {
      const start = this.state.accumulatedText.length
      this.deferredBlocks.push({ type: 'text', index, start, end: start })
    } else {
      this.writer.writeTextBlockStart(index)
    }
    return index
  }

  /** Returns the open thinking block's index, opening one if needed; -1 once finished. */
  protected startThinkingBlock(): number {
    if (this.isFinished) return -1

    const open = this.state.currentBlock
    if (open?.type === 'thinking') return open.index

    const index = this.beginBlock('thinking')
    if (this.deferredBlocks) {
      const start = this.state.accumulatedThinking.length
      this.deferredBlocks.push({ type: 'thinking', index, start, end: start })
    } else {
      this.writer.writeThinkingBlockStart(index)
    }
    return index
  }

  protected rejectTool(reason: string, tool?: StreamToolCallState): void {
    this.writeError(MODEL_RESPONSE_INTEGRITY.inconsistent, reason, tool)
  }

  protected startToolUseBlock(toolIndex: number, toolId: string, toolName: string, waitForStop = false): number {
    if (!this.registerTool(toolIndex, toolId, toolName, waitForStop)) return -1
    return this.openToolBlock(toolIndex)
  }

  /** Responses can identify a call before the position of its Messages block is known. */
  protected registerTool(toolIndex: number, id: string, name: string, waitForStop: boolean): boolean {
    if (this.isFinished) return false
    if (!Number.isSafeInteger(toolIndex) || toolIndex < 0 || this.toolCallMap.has(toolIndex) ||
        typeof id !== 'string' || typeof name !== 'string' || (id && (!id.trim() || this.toolIds.has(id))) ||
        (name && !name.trim())) {
      this.rejectTool('invalid_tool_identity')
      return false
    }
    if (id) this.toolIds.add(id)
    this.progress?.output('tool')
    this.toolCallMap.set(toolIndex, {
      id, name, arguments: '', contentBlockIndex: -1, output: 'queued', emittedChars: 0,
      complete: false, waitForStop, sealed: false
    })
    return true
  }

  protected openToolBlock(toolIndex: number): number {
    const tool = this.toolCallMap.get(toolIndex)!
    const index = this.beginBlock('tool_use', toolIndex)
    tool.contentBlockIndex = index
    // A block start fixes its identity on the Messages wire. Some providers send the ID or name later.
    if (!tool.id || !tool.name) this.deferredBlocks ??= []
    if (this.deferredBlocks) this.deferredBlocks.push({ type: 'tool_use', index, tool })
    else {
      tool.output = 'streaming'
      this.writer.writeToolUseBlockStart(index, tool.id, tool.name)
      if (tool.arguments) {
        this.writer.writeInputJsonDelta(index, tool.arguments)
        tool.emittedChars = tool.arguments.length
      }
    }
    return index
  }

  protected matchTool(toolIndex: number, id?: string, name?: string): boolean {
    const tool = this.toolCallMap.get(toolIndex)
    if (!tool || (id && (typeof id !== 'string' || !id.trim() || (tool.id ? tool.id !== id : this.toolIds.has(id)))) ||
        (name && (typeof name !== 'string' || !name.trim() || (tool.name && tool.name !== name)))) {
      this.rejectTool('tool_identity_conflict', tool)
      return false
    }
    if (!tool.id && id) {
      this.toolIds.add(id)
      tool.id = id
    }
    if (!tool.name && name) tool.name = name
    return true
  }

  // ============================================================================
  // Content Writing
  // ============================================================================

  protected writeTextDelta(text: string): void {
    // A terminal snapshot may just have resolved the order of buffered text and tools.
    if (this.pendingError || this.writer.isClosed || !text) return

    // Some servers stream whitespace as text between a tool call's argument
    // chunks; it must not cut the call off.
    if (this.state.currentBlock?.type === 'tool_use' && !text.trim()) {
      this.droppedToolCallWhitespace++
      return
    }

    if (this.progress && typeof text === 'string' && /\S/.test(text)) this.progress.output('text')
    const index = this.startTextBlock()
    this.state.accumulatedText += text
    const deferred = this.deferredBlocks?.at(-1)
    if (deferred?.type === 'text') deferred.end = this.state.accumulatedText.length
    else this.writer.writeTextDelta(index, text)
  }

  protected writeThinkingDelta(thinking: string): void {
    if (this.isFinished || !thinking) return
    if (this.progress && typeof thinking === 'string' && /\S/.test(thinking)) this.progress.output('thinking')

    // Don't write thinking if we've already moved past it (text or a tool call)
    if (this.state.reasoningClosed) {
      this.state.accumulatedThinking += thinking
      return
    }

    const index = this.startThinkingBlock()
    this.state.accumulatedThinking += thinking
    const deferred = this.deferredBlocks?.at(-1)
    if (deferred?.type === 'thinking') deferred.end = this.state.accumulatedThinking.length
    else this.writer.writeThinkingDelta(index, thinking)
  }

  protected writeSignatureDelta(signature: string): void {
    if (this.isFinished || !signature) return

    const open = this.state.currentBlock
    if (open?.type === 'thinking') {
      const deferred = this.deferredBlocks?.at(-1)
      if (deferred?.type === 'thinking') deferred.signature = signature
      else this.writer.writeSignatureDelta(open.index, signature)

      // The signature ends its thinking block
      this.closeCurrentBlock()
    }
  }

  protected writeToolInputDelta(toolIndex: number, partialJson: string, initial?: ToolCallState['initialInput']): void {
    if (this.isFinished) return
    const state = this.toolCallMap.get(toolIndex)
    if (!state || typeof partialJson !== 'string') {
      this.rejectTool('invalid_tool_delta', state)
      return
    }
    if (!partialJson) return
    if (state.sealed || state.output === 'delivered') {
      if (partialJson.trim()) this.writeError(MODEL_RESPONSE_INTEGRITY.late, 'late_tool_arguments', state)
      return
    }
    this.progress?.output('tool')
    // Messages deltas replace the opening input. Never send a provisional value we cannot retract.
    if (initial === 'fallback') {
      state.initialInput = initial
      state.arguments = partialJson
      return
    }
    if (state.initialInput === 'fallback') {
      if (!partialJson.trim()) return
      state.initialInput = undefined
      state.arguments = ''
    } else if (state.initialInput === 'prefix') {
      // Responses gateways can echo an entire initial argument object as their first delta.
      state.initialInput = undefined
      if (toolInputObject(partialJson) && sameToolInput(state.arguments, partialJson)) return
    }
    if (initial) state.initialInput = initial
    state.arguments += partialJson
    if (state.output === 'streaming' && !this.deferredBlocks) {
      this.writer.writeInputJsonDelta(state.contentBlockIndex, partialJson)
      state.emittedChars = state.arguments.length
    }
  }

  protected confirmToolInput(toolIndex: number, snapshot: string): void {
    const tool = this.toolCallMap.get(toolIndex)
    if (!tool || typeof snapshot !== 'string') {
      this.rejectTool('invalid_tool_snapshot', tool)
      return
    }
    if (tool.arguments === snapshot) return
    if (!tool.sealed && snapshot.startsWith(tool.arguments)) {
      this.writeToolInputDelta(toolIndex, snapshot.slice(tool.arguments.length))
    } else if (!sameToolInput(tool.arguments, snapshot)) {
      this.rejectTool('tool_snapshot_conflict', tool)
    }
  }

  protected writeWebSearchResult(
    toolUseId: string,
    results: AnthropicWebSearchResult[]
  ): void {
    if (this.isFinished) return

    const index = this.beginBlock('web_search_tool_result')
    if (this.deferredBlocks) this.deferredBlocks.push({ type: 'web_search_tool_result', index, toolUseId, results })
    else this.writer.writeWebSearchBlockStart(index, toolUseId, results)
    this.closeCurrentBlock()
  }

  protected writeError(message: string, reason = 'upstream_error', rejectedTool?: StreamToolCallState, type = 'api_error'): void {
    if (this.writer.isClosed || this.pendingError) return
    const tool = this.state.currentBlock?.toolIndex
    const firstDeferred = this.deferredBlocks?.[0]
    const input = rejectedTool ?? (firstDeferred?.type === 'tool_use' ? firstDeferred.tool : undefined) ?? (tool === undefined ? undefined : this.toolCallMap.get(tool))
    const label = (value: string) => typeof value === 'string' && /^[\w.:/-]{1,96}$/.test(value) ? value : 'unknown'
    const delivered = [...this.toolCallMap.values()].filter(call => call.output === 'delivered').length
    console.warn(`[StreamHandler] Rejected model response (model=${label(this.state.model)}, stop=${label(this.state.stopReason ?? 'missing')}, reason=${reason}, tool=${label(input?.name ?? 'none')}, chars=${input?.arguments.length ?? 0}, delivered=${delivered}${this.streamFailure ? `, ${this.streamFailure}` : ''})`)
    this.pendingError = { message, type }
    this.state.finished = true
  }

  // ============================================================================
  // Stop Reason Mapping
  // ============================================================================

  protected setStopReason(reason: AnthropicStopReason): void {
    this.state.stopReason = reason
  }

  protected setStopDetails(details: AnthropicRefusalDetails | null | undefined): void {
    this.state.stopDetails = details ?? null
  }
}

// ============================================================================
// Stop Reason Mapping Tables
// ============================================================================

export const OPENAI_CHAT_STOP_REASON_MAP: Record<string, AnthropicStopReason> = {
  stop: 'end_turn',
  length: 'max_tokens',
  tool_calls: 'tool_use',
  content_filter: 'stop_sequence'
}

export const OPENAI_RESPONSES_STOP_REASON_MAP: Record<string, AnthropicStopReason> = {
  stop: 'end_turn',
  completed: 'end_turn',
  complete: 'end_turn',
  length: 'max_tokens',
  max_tokens: 'max_tokens',
  tool_calls: 'tool_use',
  tool_call: 'tool_use',
  tool_use: 'tool_use'
}
