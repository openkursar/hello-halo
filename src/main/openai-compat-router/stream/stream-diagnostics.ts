import type { StreamDiagnostics } from '../../services/proxy-fetch'

// Only recognized wire labels may leave the parser, never a provider's arbitrary string.
function eventLabel(type: unknown): string {
  switch (type) {
    case 'response.created': case 'response.in_progress': case 'response.queued':
    case 'response.output_item.added': case 'response.output_item.done':
    case 'response.content_part.added': case 'response.content_part.done':
    case 'response.output_text.delta': case 'response.output_text.done':
    case 'response.reasoning_summary_text.delta': case 'response.reasoning_summary_text.done':
    case 'response.reasoning_summary_part.added': case 'response.reasoning_summary_part.done':
    case 'response.reasoning_text.delta': case 'response.reasoning_text.done':
    case 'response.function_call_arguments.delta': case 'response.function_call_arguments.done':
    case 'response.completed': case 'response.done': case 'response.incomplete':
    case 'response.failed': case 'response.error':
    case 'chat.completion.chunk': case 'usage': case 'finish_reason':
    case 'message_start': case 'message_delta': case 'message_stop':
    case 'content_block_start': case 'content_block_delta': case 'content_block_stop':
    case 'done': case '[DONE]': case 'error': case 'ping': case 'heartbeat':
      return type
    default:
      return 'other'
  }
}

function failureCode(error: unknown): string {
  const detail = error as { name?: unknown; code?: unknown; cause?: { code?: unknown } } | null
  const code = detail?.code ?? detail?.cause?.code
  switch (code) {
    case 'ECONNRESET': case 'ETIMEDOUT': case 'EPIPE': case 'ABORT_ERR':
    case 'ERR_STREAM_PREMATURE_CLOSE': case 'UND_ERR_SOCKET': case 'UND_ERR_BODY_TIMEOUT':
      return code
    default:
      return detail?.name === 'AbortError' ? 'AbortError' : 'other'
  }
}

/** Times refer to the upstream bytes the parser consumed, not when buffered output reached the client. */
export class StreamProgress {
  private bytes = 0
  private events = 0
  private comments = 0
  private firstDataMs?: number
  private lastDataMs?: number
  private lastEvent = 'none'
  private lastOutputMs?: number
  private lastOutput = 'none'
  private failure?: string

  constructor(private readonly request: StreamDiagnostics) {}

  get enabled(): boolean {
    return this.request.log.enabled()
  }

  chunk(size: number): void {
    if (!size) return
    this.bytes += size
    this.lastDataMs = Math.round(performance.now() - this.request.started)
    this.firstDataMs ??= this.lastDataMs
  }

  comment(): void {
    this.comments++
  }

  event(type: unknown): void {
    this.events++
    this.lastEvent = eventLabel(type)
  }

  output(kind: 'thinking' | 'text' | 'tool'): void {
    this.lastOutput = kind
    this.lastOutputMs = this.lastDataMs
  }

  failed(error: unknown): void {
    this.failure = failureCode(error)
  }

  finish(end: 'empty' | 'completed' | 'eof' | 'rejected' | 'writer_closed'): void {
    const { log, started, headersMs, status, route, requestId, signal } = this.request
    if (!log.enabled()) return
    const reason = signal?.aborted ? 'aborted' : this.failure ? 'stream_error' : end
    log.write(
      `status=${status} route=${route} headers_ms=${headersMs} duration_ms=${Math.round(performance.now() - started)}` +
      ` first_data_ms=${this.firstDataMs ?? 'none'} last_data_ms=${this.lastDataMs ?? 'none'}` +
      ` last_output_ms=${this.lastOutputMs ?? 'none'} last_output=${this.lastOutput}` +
      ` bytes=${this.bytes} events=${this.events} comments=${this.comments} last_event=${this.lastEvent}` +
      ` end=${reason}${this.failure ? ` code=${this.failure}` : ''}${requestId ? ` request_id=${requestId}` : ''}`
    )
  }
}
