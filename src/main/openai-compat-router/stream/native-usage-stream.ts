import type { UsageDispatch } from '../server/usage-dispatch'
import { ResponsesUsageProjection } from './responses-usage-projection'

const FRAME_LIMIT = 256 * 1024
const RESPONSES_INLINE_LIMIT = 8 * 1024
const DECODE_WINDOW = 32 * 1024
const OBSERVED_EVENT = /(?:^|\n|\r)event: ?(?:message_start|message_delta|message_stop|error|response\.(?:created|completed|done|incomplete|failed|cancelled|error))\s*(?=\r|\n|$)/
const NAMED_EVENT = /(?:^|\n|\r)event:/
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
      const limit = this.wire === 'responses' ? RESPONSES_INLINE_LIMIT : FRAME_LIMIT
      if (this.pending.length + piece.length <= limit) { this.pending += piece; return }
      const completeLines = this.pending.slice(0, this.pending.lastIndexOf('\n') + 1)
      if (this.wire === 'responses' && (!NAMED_EVENT.test(completeLines) || OBSERVED_EVENT.test(completeLines))) {
        this.projection = new ResponsesUsageProjection(this.pending)
      } else this.skipping = true
      this.pending = ''
    }
    this.projection?.push(piece)
  }

  private endFrame(): void {
    if (this.projection) {
      const event = this.projection.result()
      if (event) this.observeEvent(event)
    } else if (this.pending) this.observe(this.pending)
    this.projection = undefined
    this.skipping = false
    this.pending = ''
  }

  finish(): void {
    this.read(this.decoder.decode())
    this.endFrame()
    if (!this.terminal) this.dispatch.fail('missing_completion')
  }

  private observe(frame: string): void {
    // The native path must not parse ordinary text or tool deltas a second time.
    if (!OBSERVED_EVENT.test(frame) && (NAMED_EVENT.test(frame) || !OBSERVED_DATA.test(frame))) return
    const data = frame.split(/\r\n|\n|\r/).filter(line => line.startsWith('data:'))
      .map(line => line.slice(5).replace(/^ /, '')).join('\n')
    let event
    try { event = JSON.parse(data) } catch { return }
    if (event && typeof event === 'object') this.observeEvent(event)
  }

  /** A relay already decoding events can share them instead of parsing the upstream bytes twice. */
  observeEvent(event: Record<string, any>): void {
    if (this.terminal) return
    if (this.wire === 'anthropic') {
      switch (event.type) {
        case 'message_start': this.dispatch.observe(event.message?.model, event.message?.usage); break
        case 'message_delta': this.dispatch.observe(undefined, event.usage); break
        case 'message_stop': this.terminal = true; break
        case 'error': this.dispatch.fail('upstream_error'); this.terminal = true; break
      }
      return
    }
    const response = event.response ?? event
    switch (event.type) {
      case 'response.created':
        this.dispatch.observe(response.model, response.usage)
        break
      case 'response.incomplete':
        if (response.incomplete_details?.reason !== 'max_output_tokens') this.dispatch.fail('incomplete_response')
        this.dispatch.observe(response.model, response.usage)
        this.terminal = true
        break
      case 'response.failed':
      case 'response.cancelled':
      case 'response.error':
      case 'error':
        this.dispatch.fail('upstream_error')
        this.dispatch.observe(response.model, response.usage)
        this.terminal = true
        break
      case 'response.completed':
      case 'response.done':
        this.dispatch.observe(response.model, response.usage)
        this.terminal = true
        break
    }
  }
}
