import type { UsageDispatch } from '../server/usage-dispatch'
import { isRefusalMessage } from '../usage'
import { estimateUsageFromWeight } from '../utils/usage-estimator'
import { excludesEstimate, JsonTextWeight, responsesOutputWeight, textWeight } from './output-weight'
import { ResponsesUsageProjection } from './responses-usage-projection'

const INLINE_LIMIT = 8 * 1024
const DECODE_WINDOW = 32 * 1024
const OBSERVED_EVENT = /(?:^|\n|\r)event: ?(?:message_start|message_delta|message_stop|error|response\.(?:created|completed|done|incomplete|failed|cancelled|error))\s*(?=\r|\n|$)/
const NAMED_EVENT = /(?:^|\n|\r)event:/
const OUTPUT_DELTA = /^response\.(?:output_text|reasoning_summary_text|reasoning_text|function_call_arguments|custom_tool_call_input)\.delta$/
// Common wire layouts need only a scalar match. Other field orders use the bounded projection.
const ANTHROPIC_TEXT = /^(?:event: *content_block_delta\s+)?data:\s*\{\s*"type"\s*:\s*"content_block_delta"\s*,\s*"index"\s*:\s*\d+\s*,\s*"delta"\s*:\s*\{\s*"type"\s*:\s*"(text_delta|thinking_delta|input_json_delta)"\s*,\s*"(text|thinking|partial_json)"\s*:\s*"((?:[^"\\\r\n]|\\.)*)"\s*\}\s*\}\s*$/
const SCALAR_FIELDS = String.raw`(?:\s*,\s*"(?!delta"|type")\w+"\s*:\s*(?:\d+|"[^"\\]*"))*`
const RESPONSES_TEXT = new RegExp(String.raw`^(?:event: *response\.\w+\.delta\s+)?data:\s*\{\s*"type"\s*:\s*"(response\.\w+\.delta)"${SCALAR_FIELDS}\s*,\s*"(delta)"\s*:\s*"((?:[^"\\\r\n]|\\.)*)"${SCALAR_FIELDS}\s*\}\s*$`)
const OBSERVED_DATA = /"(?:message_start|message_delta|message_stop|error|response\.(?:created|completed|done|incomplete|failed|cancelled|error))"/

/** Observe existing native SSE bytes without teeing the stream or rewriting its output. */
export class NativeUsageStream {
  private readonly decoder = new TextDecoder()
  private readonly newline = /\r\n|\r|\n/g
  private previousCR = false
  private lineStarted = false
  private pending = ''
  private projection?: ResponsesUsageProjection
  private skipping = false
  private terminal = false
  private outputWeight = 0
  private refused = false

  constructor(private readonly dispatch: UsageDispatch, private readonly wire: 'anthropic' | 'responses') {}

  push(bytes: Uint8Array): void {
    for (let i = 0; i < bytes.length; i += DECODE_WINDOW) {
      this.read(this.decoder.decode(bytes.subarray(i, i + DECODE_WINDOW), { stream: true }))
    }
  }

  private read(text: string): void {
    if (!text.length) return
    let start = this.previousCR && text.startsWith('\n') ? 1 : 0
    this.previousCR = text.endsWith('\r')
    this.newline.lastIndex = start
    let newline
    while ((newline = this.newline.exec(text))) {
      if (this.lineStarted || newline.index > start) {
        this.append(text.slice(start, newline.index))
        this.append('\n')
      } else this.endFrame()
      this.lineStarted = false
      start = this.newline.lastIndex
    }
    if (start < text.length) {
      this.lineStarted = true
      this.append(text.slice(start))
    }
  }

  private append(piece: string): void {
    if (this.skipping) return
    if (!this.projection) {
      if (this.pending.length + piece.length <= INLINE_LIMIT) { this.pending += piece; return }
      const completeLines = this.pending.slice(0, this.pending.lastIndexOf('\n') + 1)
      if (!NAMED_EVENT.test(completeLines) || OBSERVED_EVENT.test(completeLines) || this.carriesOutput(completeLines)) {
        this.projection = new ResponsesUsageProjection(this.pending, !this.outputWeight)
      } else this.skipping = true
      this.pending = ''
    }
    this.projection?.push(piece)
  }

  private endFrame(): void {
    if (this.projection) {
      const event = this.projection.result()
      if (event) this.observeEvent(event, true)
    } else if (this.pending) this.observe(this.pending)
    this.projection = undefined
    this.skipping = false
    this.pending = ''
  }

  finish(interruptedTail?: string): void {
    if (interruptedTail) this.read(interruptedTail)
    this.read(this.decoder.decode())
    this.endFrame()
    if (!this.terminal) this.dispatch.fail('missing_completion')
    else if (this.refused) this.dispatch.skipEstimates()
    else if (this.outputWeight) this.dispatch.onMissingOutput(estimateUsageFromWeight(this.outputWeight))
  }

  private carriesOutput(frame: string): boolean {
    return this.wire === 'anthropic' ? frame.includes('content_block_delta') :
      frame.includes('.delta') || /response\.(?:refusal\.done|(?:content_part|output_item)\.(?:added|done))/.test(frame)
  }

  observeOutput(frame: string): void {
    if (this.terminal || this.refused || !this.carriesOutput(frame)) return
    const pattern = this.wire === 'anthropic' ? ANTHROPIC_TEXT : RESPONSES_TEXT
    const match = frame.length <= INLINE_LIMIT && pattern.exec(frame)
    if (match && (this.wire === 'responses' ? OUTPUT_DELTA.test(match[1]) :
      match[1] === (match[2] === 'partial_json' ? 'input_json_delta' : `${match[2]}_delta`))) {
      const weight = new JsonTextWeight()
      weight.push(match[3], 0, match[3].length)
      this.outputWeight += weight.value
    } else {
      const event = new ResponsesUsageProjection(frame, false).result()
      if (event) this.observeEvent(event, true)
    }
  }

  private addDelta(event: Record<string, any>, projected: boolean): void {
    const delta = event.delta
    let value
    if (this.wire === 'anthropic' && event.type === 'content_block_delta') {
      if (delta?.type === 'text_delta') value = delta.text
      else if (delta?.type === 'thinking_delta') value = delta.thinking
      else if (delta?.type === 'input_json_delta') value = delta.partial_json
    } else if (this.wire === 'responses' && typeof event.type === 'string' && OUTPUT_DELTA.test(event.type)) value = delta
    this.outputWeight += projected && typeof value === 'number' ? value : textWeight(value)
  }

  private observe(frame: string): void {
    if (!OBSERVED_EVENT.test(frame) && (NAMED_EVENT.test(frame) || !OBSERVED_DATA.test(frame))) return this.observeOutput(frame)
    const data = frame.split(/\r\n|\n|\r/).filter(line => line.startsWith('data:'))
      .map(line => line.slice(5).replace(/^ /, '')).join('\n')
    let event
    try { event = JSON.parse(data) } catch { return }
    if (event && typeof event === 'object') this.observeEvent(event)
  }

  /** A relay already decoding events can share them instead of parsing the upstream bytes twice. */
  observeEvent(event: Record<string, any>, projected = false): void {
    if (this.terminal) return
    if (event.delta !== undefined) this.addDelta(event, projected)
    if (this.wire === 'anthropic') {
      switch (event.type) {
        case 'message_start': this.dispatch.observe(event.message?.model, event.message?.usage); break
        case 'message_delta':
          this.refused ||= excludesEstimate(event.delta?.stop_reason)
          this.dispatch.observe(undefined, event.usage)
          break
        case 'message_stop':
          if (event.usage) this.dispatch.observe(undefined, event.usage)
          this.terminal = true
          break
        case 'error':
          this.dispatch.observe(event.model, event.usage ?? event.error?.usage)
          this.dispatch.fail('upstream_error')
          this.terminal = true
          break
      }
      return
    }
    const response = event.response ?? event
    switch (event.type) {
      case 'response.refusal.delta':
      case 'response.refusal.done':
        this.refused = true
        break
      case 'response.content_part.added':
      case 'response.content_part.done':
        this.refused ||= event.part?.type === 'refusal'
        break
      case 'response.output_item.added':
      case 'response.output_item.done':
        this.refused ||= projected ? event.item?.type === 'message' && event.refused === true : isRefusalMessage(event.item)
        break
      case 'response.created':
        this.dispatch.observe(response.model, response.usage)
        break
      case 'response.failed':
      case 'response.cancelled':
      case 'response.error':
      case 'error':
        this.dispatch.fail(event.type === 'response.cancelled' ? 'cancelled' : 'upstream_error')
        this.dispatch.observe(response.model, response.usage ?? response.error?.usage)
        this.terminal = true
        break
      case 'response.completed':
      case 'response.done':
      case 'response.incomplete':
        this.dispatch.observe(response.model, response.usage)
        if (response.status === 'cancelled' || response.status === 'canceled') this.dispatch.fail('cancelled')
        else if (response.status === 'failed' || response.error) this.dispatch.fail('upstream_error')
        else if ((event.type === 'response.incomplete' || response.status === 'incomplete') &&
          response.incomplete_details?.reason !== 'max_output_tokens') this.dispatch.fail('incomplete_response')
        else {
          const missing = !this.outputWeight && response.usage?.output_tokens == null && response.usage?.total_tokens == null
          if (projected) {
            this.refused ||= event.refused === true || excludesEstimate(response.stop_reason) || excludesEstimate(response.incomplete_details?.reason)
            if (missing) this.outputWeight = response.output || response.output_text || 0
          } else {
            const weight = responsesOutputWeight(response, missing)
            if (weight === undefined) this.refused = true
            else this.outputWeight ||= weight
          }
        }
        this.terminal = true
        break
    }
  }
}
