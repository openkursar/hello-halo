const MAX_EVENT_BYTES = 32 * 1024 * 1024
const LF = 10
const CR = 13

export type SSEFrame =
  | { kind: 'data'; data: Record<string, unknown>; event?: string; raw: string }
  | { kind: 'done' }
  | { kind: 'comment' }

type DecodeFailure = 'invalid_utf8' | 'invalid_json' | 'invalid_object' | 'event_too_large'

export class SSEDecodeError extends Error {
  constructor(readonly code: DecodeFailure) {
    super(code)
    this.name = 'SSEDecodeError'
  }
}

// Only used for multiline objects. JSON.parse validates the result once the
// outer brace closes; a literal SSE line break inside a string is never valid.
function openObjects(line: string, depth: number): number {
  let quoted = false
  for (let i = 0; i < line.length; i++) {
    const char = line[i]
    if (quoted && char === '\\') i++
    else if (char === '"') quoted = !quoted
    else if (!quoted && char === '{') depth++
    else if (!quoted && char === '}') {
      depth--
      if (!depth) return 0
    }
  }
  if (quoted) throw new SSEDecodeError('invalid_json')
  return depth
}

/** One decoder per response. Consume each iterator before feeding more bytes. */
export class SSEDecoder {
  private readonly utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  private firstLine = true
  private skipLF = false
  private buffer = new Uint8Array(0)
  private buffered = 0
  private event?: string
  private eventBytes = 0
  private pending = ''
  private depth = 0

  public *push(bytes: Uint8Array): Generator<SSEFrame> {
    if (!bytes.length) return
    let start = this.skipLF && bytes[0] === LF ? 1 : 0
    this.skipLF = bytes[bytes.length - 1] === CR

    // Advance each delimiter independently so a run of one kind is scanned only once.
    let lf = bytes.indexOf(LF, start)
    let cr = bytes.indexOf(CR, start)
    while (lf !== -1 || cr !== -1) {
      const end = cr === -1 || (lf !== -1 && lf < cr) ? lf : cr
      if (end !== start || this.buffered || this.event || this.pending) {
        const frame = this.consume(bytes.subarray(start, end), true)
        if (frame) yield frame
      } else {
        this.firstLine = false
        this.eventBytes = 0
      }
      start = end + 1
      if (end === cr) {
        if (lf === start) start++
        cr = bytes.indexOf(CR, start)
      }
      if (lf !== -1 && lf < start) lf = bytes.indexOf(LF, start)
    }
    if (start < bytes.length) this.consume(bytes.subarray(start), false)
  }

  public finish(): Generator<SSEFrame> {
    // Terminate both a last line without a newline and its event.
    return this.push(Uint8Array.of(LF, LF))
  }

  private consume(bytes: Uint8Array, complete: boolean): SSEFrame | undefined {
    const length = this.buffered + bytes.length
    if (this.eventBytes + length > MAX_EVENT_BYTES) throw new SSEDecodeError('event_too_large')

    if (this.buffered || !complete) {
      if (length > this.buffer.length) {
        const capacity = Math.min(MAX_EVENT_BYTES, Math.max(length, this.buffer.length * 2, 1024))
        const next = new Uint8Array(capacity)
        next.set(this.buffer.subarray(0, this.buffered))
        this.buffer = next
      }
      this.buffer.set(bytes, this.buffered)
      this.buffered = length
      if (!complete) return
      bytes = this.buffer.subarray(0, length)
      this.buffered = 0
    }

    let line: string
    try {
      line = this.utf8.decode(bytes)
    } catch {
      throw new SSEDecodeError('invalid_utf8')
    }
    if (this.firstLine) {
      this.firstLine = false
      if (line.startsWith('\uFEFF')) line = line.slice(1)
    }

    if (line.startsWith(':')) return { kind: 'comment' }
    if (line.startsWith('event:') || line === 'event') {
      this.event = line.slice(6).trim() || undefined
      this.eventBytes += length
      return
    }

    let frame: SSEFrame | undefined
    if (line) {
      if (!line.startsWith('data:')) return
      const raw = line.slice(5).trim()
      if (!raw) return
      this.eventBytes += length
      frame = !this.pending && this.event === 'ping' && raw === 'ping' ? { kind: 'comment' } : this.parseData(raw)
      if (!frame) return
    } else if (this.pending) {
      throw new SSEDecodeError('invalid_json')
    }
    this.event = undefined
    this.eventBytes = 0
    return frame
  }

  private parseData(raw: string): SSEFrame | undefined {
    if (raw === '[DONE]') {
      if (this.pending) throw new SSEDecodeError('invalid_json')
      return { kind: 'done' }
    }
    if (this.pending) {
      this.depth = openObjects(raw, this.depth)
      this.pending += '\n' + raw
      if (this.depth) return
      raw = this.pending
    }

    // Some providers omit the blank separator. Deliver a complete line now,
    // buffering only an open object and never re-parsing its growing prefix.
    let data: unknown
    try {
      data = JSON.parse(raw)
    } catch {
      if (!this.pending && raw.startsWith('{')) {
        this.depth = openObjects(raw, 0)
        if (this.depth) {
          this.pending = raw
          return
        }
      }
      throw new SSEDecodeError('invalid_json')
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new SSEDecodeError('invalid_object')
    this.pending = ''
    return { kind: 'data', data: data as Record<string, unknown>, event: this.event, raw }
  }
}
