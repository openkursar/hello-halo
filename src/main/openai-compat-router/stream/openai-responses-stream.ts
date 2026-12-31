import type { Response as ExpressResponse } from 'express'
import { BaseStreamHandler, OPENAI_RESPONSES_STOP_REASON_MAP, type StreamContext } from './base-stream-handler'
import { normalizeOpenAIUsage } from '../converters/response/usage'
import { estimateUsageFromWeight } from '../utils/usage-estimator'
import { responsesOutputWeight } from './output-weight'
import { isRefusalMessage } from '../usage'
import { MODEL_RESPONSE_INTEGRITY } from '../../../shared/constants/model-response-integrity'

interface OutputItem {
  type: string
  id?: string
  call_id?: string
  name?: string
  arguments?: string
  status?: string
  summary?: Array<{ type: string; text?: string }>
}

interface ResponseSnapshot {
  model?: string
  status?: string
  stop_reason?: string
  usage?: Parameters<typeof normalizeOpenAIUsage>[0]
  error?: unknown
  output?: OutputItem[]
  incomplete_details?: { reason?: string }
}

interface ResponseEvent extends ResponseSnapshot {
  type?: string
  event?: string
  response?: ResponseSnapshot
  output_index?: number
  content_index?: number
  summary_index?: number
  text?: string
  item_id?: string
  item?: OutputItem
  part?: { type?: string }
  name?: string
  call_id?: string
  arguments?: string
  delta?: string
}

interface OutputSlot {
  index: number
  id?: string
  tool: boolean
  inProgress: boolean
  messageOpen?: boolean
  textParts?: Map<number, string>
  summaryParts?: Map<number, string>
  streamedSummary?: string
  bufferedText?: string
  paragraphs?: string[]
}

export class OpenAIResponsesStreamHandler extends BaseStreamHandler {
  private readonly slots = new Map<number, OutputSlot>()
  // Null reserves the ID for text without guessing its position. Never evict aliases mid-response.
  private readonly itemIndices = new Map<string, number | null>()
  private nextOutput = 0
  private lastOrderedIndex = -1

  processStream(stream: unknown): Promise<void> {
    return this.consumeStream(stream, frame => this.processEvent(frame.data, frame.event)).finally(() => {
      this.itemIndices.clear()
      this.slots.clear()
    })
  }

  protected override isSettlement(event: ResponseEvent, label?: string): boolean {
    const type = event.type || event.event || label
    const response = event.response || event
    if (type !== 'response.completed' && type !== 'response.done' && type !== 'done' && type !== 'response.incomplete') return false
    return response.output === undefined || (Array.isArray(response.output) && response.output.every((item, index) =>
      item?.type !== 'function_call' || this.toolCallMap.has(index)))
  }

  private processEvent(event: ResponseEvent, label?: string): void {
    const type = event.type || event.event || label
    const response = event.response || event
    const rawUsage = response.usage ?? event.usage
    const usage = normalizeOpenAIUsage(rawUsage)
    if (usage) this.updateUsage(usage)
    if (type === 'error' || type === 'response.error' || type === 'response.failed' || label === 'error' ||
        label === 'response.error' || label === 'response.failed' || response.error || event.error || response.status === 'failed') {
      this.providerFailure(response.error ? response : event, event)
      return
    }
    if (this.dispatch) {
      if (type === 'response.refusal.delta' || type === 'response.refusal.done' || event.part?.type === 'refusal' ||
          (event.item && isRefusalMessage(event.item))) this.dispatch.skipEstimates()
      if (rawUsage || response.status || response.stop_reason || response.output || response.incomplete_details ||
          (response.model && (!this.state.started || response.model !== this.state.model))) this.dispatch.observeEnvelope(event)
    }
    if (type === 'response.cancelled' || type === 'response.canceled' || response.status === 'cancelled' || response.status === 'canceled') {
      this.dispatch?.fail('cancelled')
      this.rejectTool('cancelled_response')
      return
    }
    if (response.model) this.updateModel(response.model)
    this.ensureMessageStarted()

    switch (type) {
      case 'response.output_text.delta':
      case 'response.output_text.done':
      case 'response.reasoning_summary_text.delta':
      case 'response.reasoning_summary_text.done':
      case 'response.content_part.added':
      case 'response.content_part.done': {
        const slot = this.textSlot(event.output_index, event.item_id)
        if (this.isFinished) return
        if (type === 'response.output_text.delta' || type === 'response.output_text.done') {
          const done = type === 'response.output_text.done'
          if (!done && typeof event.delta !== 'string') return this.rejectTool('invalid_text_delta')
          if (slot) {
            slot.inProgress = !done
            // Other outputs can interleave, and queued text may not be on the wire yet.
            const part = event.content_index
            if (part != null) {
              const prefix = slot.textParts?.get(part)
              if (done) {
                slot.textParts?.delete(part)
                slot.inProgress = !!slot.textParts?.size
                if (prefix && typeof event.text === 'string' && prefix.length < event.text.length && event.text.startsWith(prefix)) {
                  this.outputText(slot, event.text.slice(prefix.length))
                }
              } else if (event.delta) {
                const parts = slot.textParts ??= new Map()
                parts.set(part, (prefix ?? '') + event.delta)
              }
            }
          }
          this.outputText(slot, done ? undefined : event.delta)
        } else if (type === 'response.reasoning_summary_text.delta') {
          if (typeof event.delta !== 'string') return this.rejectTool('invalid_text_delta')
          if (slot && event.delta) {
            const part = event.summary_index ?? 0
            const prefix = slot.streamedSummary ?? ''
            if (part !== 0 && !slot.summaryParts) slot.summaryParts = new Map([[0, prefix]])
            const parts = slot.summaryParts
            if (parts) parts.set(part, (parts.get(part) ?? '') + event.delta)
            slot.streamedSummary = prefix + event.delta
          }
          this.writeThinkingDelta(event.delta)
        } else if (slot && type !== 'response.reasoning_summary_text.done') {
          const part = event.content_index
          const added = type === 'response.content_part.added'
          if (part != null) {
            if (!added) slot.textParts?.delete(part)
            else if (!slot.textParts?.has(part)) (slot.textParts ??= new Map()).set(part, '')
          }
          slot.inProgress = added || !!slot.textParts?.size
        }
        if (slot?.index === this.nextOutput && !slot.inProgress && !slot.messageOpen) this.openContiguousItems()
        break
      }
      case 'response.output_item.added':
      case 'response.output_item.done': {
        const item = event.item
        if (!item?.type) return this.rejectTool('invalid_output_item')
        const done = type === 'response.output_item.done'
        if (item.type !== 'function_call') {
          const slot = this.textSlot(event.output_index, item.id)
          if (this.isFinished) return
          if (slot) {
            slot.messageOpen = !done && item.type === 'message'
            if (done) {
              slot.inProgress = false
              slot.textParts = undefined
            }
          }
          if (done && item.type === 'reasoning' && Array.isArray(item.summary)) this.completeSummary(slot, item.summary)
          if (slot?.index === this.nextOutput) this.openContiguousItems()
        } else {
          const index = event.output_index ?? (item.id ? this.itemIndices.get(item.id) : undefined) ?? 0
          if (done) this.completeCall(index, item, false)
          else this.addCall(index, item)
        }
        break
      }
      case 'response.function_call_arguments.delta':
      case 'response.function_call_arguments.done': {
        const index = event.output_index ?? (event.item_id ? this.itemIndices.get(event.item_id) : undefined) ?? 0
        if (!this.matchItem(index, event.item_id, true) || !this.matchTool(index, event.call_id, event.name)) return
        if (type === 'response.function_call_arguments.delta') {
          if (typeof event.delta !== 'string') return this.rejectTool('invalid_tool_delta')
          this.writeToolInputDelta(index, event.delta)
        } else {
          if (typeof event.arguments !== 'string') return this.rejectTool('invalid_tool_snapshot')
          this.confirmToolInput(index, event.arguments)
          this.toolCallMap.get(index)!.sealed = true
        }
        break
      }
      case 'response.completed':
      case 'response.done':
      case 'response.incomplete':
      case 'done':
        this.handleCompletion(response, type)
        break
      default:
        if (response.status === 'completed' || response.status === 'incomplete') this.handleCompletion(response)
    }
  }

  private completeSummary(slot: OutputSlot | undefined, summary: NonNullable<OutputItem['summary']>): void {
    const text = summary.map(part => part?.type === 'summary_text' && typeof part.text === 'string' ? part.text : '')
    const full = text.join('')
    if (!full) return
    const streamed = slot?.streamedSummary ?? ''
    // A gateway can pack several parts into one snapshot or finish them in a different order.
    if (full.startsWith(streamed)) this.writeThinkingDelta(full.slice(streamed.length))
    else if (slot?.summaryParts && text.length > 1) {
      for (const [index, value] of text.entries()) {
        const prefix = slot.summaryParts.get(index) ?? ''
        this.writeThinkingDelta(value.startsWith(prefix) ? value.slice(prefix.length) : value)
      }
    } else this.writeThinkingDelta(full)
    if (slot) {
      slot.summaryParts = undefined
      slot.streamedSummary = full
    }
  }

  private textSlot(position: number | undefined, id?: string): OutputSlot | undefined {
    if (position != null) return this.matchItem(position, id, false)
    if (!id) return
    const index = this.itemIndices.get(id)
    if (index != null) return this.matchItem(index, id, false)
    if (index === undefined && typeof id === 'string') this.itemIndices.set(id, null)
  }

  private matchItem(index: number, id: string | undefined, tool: boolean): OutputSlot | undefined {
    const prior = this.slots.get(index)
    if (!Number.isSafeInteger(index) || index < 0 || (prior && prior.tool !== tool)) {
      this.rejectTool('tool_item_conflict')
      return
    }
    if (prior && (id == null || prior.id === id)) return prior
    const slot = prior ?? { index, tool, inProgress: false }
    if (id != null) {
      const owner = this.itemIndices.get(id)
      if (typeof id !== 'string' || !id.trim() || (tool && (prior?.id || owner === null)) ||
          (owner != null && owner !== index)) {
        this.rejectTool('tool_item_conflict')
        return
      }
      slot.id = id
      if (owner == null) this.itemIndices.set(id, index)
    }
    if (!prior) this.slots.set(index, slot)
    return slot
  }

  private outputText(slot: OutputSlot | undefined, delta?: string): void {
    if (this.lastOrderedIndex >= this.nextOutput && (!slot || slot.index > this.nextOutput)) {
      slot ??= this.slots.get(this.lastOrderedIndex)!
      this.lastOrderedIndex = Math.max(this.lastOrderedIndex, slot.index)
      if (delta !== undefined) slot.bufferedText = (slot.bufferedText ?? '') + delta
      else if (slot.bufferedText) {
        (slot.paragraphs ??= []).push(slot.bufferedText)
        slot.bufferedText = undefined
      }
    } else if (delta !== undefined) this.writeTextDelta(delta)
    else if (this.state.currentBlock?.type === 'text') this.closeCurrentBlock()
  }

  // Opening the next Messages block is irreversible. A late predecessor can still have more text.
  private openContiguousItems(): void {
    while (true) {
      const slot = this.slots.get(this.nextOutput)
      if (!slot) return
      this.publishSlot(slot)
      if (!slot.tool && (slot.messageOpen || slot.inProgress)) return
      this.nextOutput++
    }
  }

  private publishSlot(slot: OutputSlot): void {
    if (slot.tool) {
      this.openToolBlock(slot.index)
      if (!this.toolCallMap.get(slot.index)!.waitForStop) this.endToolBlock(slot.index)
    }
    if (slot.paragraphs) {
      for (const text of slot.paragraphs) {
        this.writeTextDelta(text)
        if (this.state.currentBlock?.type === 'text') this.closeCurrentBlock()
      }
      slot.paragraphs = undefined
    }
    if (slot.bufferedText) {
      this.writeTextDelta(slot.bufferedText)
      slot.bufferedText = undefined
    }
  }

  private addCall(index: number, item: OutputItem): void {
    const slot = this.matchItem(index, item.id, true)
    if (!slot) return
    if (item.status != null && item.status !== 'in_progress' && item.status !== 'completed') return this.rejectTool('unfinished_tool_item')
    slot.inProgress = item.status === 'in_progress'
    if (!this.registerTool(index, item.call_id || item.id || '', item.name ?? '', true)) return
    this.lastOrderedIndex = Math.max(this.lastOrderedIndex, index)
    this.openContiguousItems()
    if (item.arguments != null && (item.arguments !== '{}' || item.status === 'completed')) this.writeToolInputDelta(index, item.arguments, 'prefix')
  }

  private completeCall(index: number, item: OutputItem, batch: boolean): void {
    if (item.status != null && item.status !== 'completed') return this.rejectTool('unfinished_tool_item')
    const slot = this.matchItem(index, item.id, true)
    if (!slot) return
    if (!this.toolCallMap.has(index)) {
      const id = item.call_id || item.id
      if (!item.name || !item.arguments || !id) return this.rejectTool('missing_tool_start')
      if (!this.registerTool(index, id, item.name, true)) return
      this.lastOrderedIndex = Math.max(this.lastOrderedIndex, index)
    } else if (!this.matchTool(index, item.call_id, item.name)) return
    if (item.arguments !== undefined) this.confirmToolInput(index, item.arguments)
    if (this.isFinished) return
    slot.inProgress = false
    if (!batch) {
      this.openContiguousItems()
      this.endToolBlock(index)
    }
  }

  private handleCompletion(response: ResponseSnapshot, type?: string): void {
    if (response.status === 'in_progress' || response.status === 'queued') return this.rejectTool('unfinished_response')
    const limited = type === 'response.incomplete' || response.status === 'incomplete'
    if (limited && response.incomplete_details?.reason !== 'max_output_tokens') {
      this.writeError('The model response was incomplete. Please retry.', 'incomplete_response')
      return
    }
    // A limit can follow a completed call. Its snapshot is still authoritative, not a license to run a prefix.
    if (Array.isArray(response.output) && (this.toolCallMap.size || response.output.some(item => item?.type === 'function_call'))) {
      // Some gateways omit the redundant list on success. It cannot confirm or repair a pending call.
      const emptySummary = !limited && response.output.length === 0 && !response.incomplete_details &&
        (response.status === 'completed' || (type === 'response.completed' && response.status === undefined))
      for (const [index, tool] of this.toolCallMap) {
        if (emptySummary && !tool.waitForStop && (tool.complete || this.hasCompleteToolInput(tool))) continue
        if (response.output[index]?.type !== 'function_call') return this.rejectTool('missing_tool_item', tool)
      }
      for (const [index, item] of response.output.entries()) {
        if (item?.type === 'function_call') {
          if (limited && item.status !== 'completed' && this.toolCallMap.get(index)?.waitForStop !== false) {
            return this.rejectTool('unfinished_tool_item')
          }
          this.completeCall(index, item, true)
        } else if (item) {
          // A compact summary can omit gaps between output items. It must never reassign a tool.
          const original = item.id ? this.itemIndices.get(item.id) : undefined
          const position = original != null && !this.slots.has(index) ? original : index
          if (!this.matchItem(position, item.id, false)) return
        }
        if (this.isFinished) return
      }
    }
    if (this.dispatch && !this.state.accumulatedText && !this.state.accumulatedThinking && !this.toolCallMap.size &&
        response.usage?.output_tokens == null && response.usage?.completion_tokens == null && response.usage?.total_tokens == null) {
      const weight = responsesOutputWeight(response)
      if (weight) this.dispatch.onMissingOutput(estimateUsageFromWeight(weight))
    }
    const reason = response.stop_reason || response.status || 'end_turn'
    this.setStopReason(limited ? 'max_tokens' : OPENAI_RESPONSES_STOP_REASON_MAP[String(reason).toLowerCase()] || 'end_turn')
    this.markFinished()
  }

  protected override finishPendingTools(): void {
    for (const [index, tool] of this.toolCallMap) {
      if (this.slots.get(index)?.inProgress) return this.writeError(MODEL_RESPONSE_INTEGRITY.incomplete, 'unfinished_tool_item', tool)
    }
    // Some gateways omit non-tool slots. At the terminal boundary there can be no further insertions.
    if (this.lastOrderedIndex < this.nextOutput) return
    const pending = [...this.slots.values()].filter(slot => slot.index >= this.nextOutput)
    for (const slot of pending.sort((a, b) => a.index - b.index)) this.publishSlot(slot)
  }
}

export async function streamOpenAIResponsesToAnthropic(
  stream: unknown,
  res: ExpressResponse,
  model?: string,
  debug = false,
  estimateInputTokens?: () => Promise<number>,
  context?: StreamContext
): Promise<void> {
  const handler = new OpenAIResponsesStreamHandler(res, { model, debug, estimateInputTokens, ...context })
  await handler.processStream(stream)
}
