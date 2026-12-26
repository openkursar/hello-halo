const CR = 13
const LF = 10

/** Native relays inspect whole events but must keep the original wire representation. */
export class NativeSSEDecoder {
  private readonly utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  private pending = ''
  private emptyLine = true
  private afterCR = false

  constructor(private readonly maxPendingChars?: number) {}

  // Decode through one event at a time: a corrupt suffix must not erase an earlier tool stop in the same read.
  *push(chunk: Uint8Array): Generator<string> {
    if (!chunk.length) return
    const splitCRLF = this.afterCR && chunk[0] === LF
    this.afterCR = chunk[chunk.length - 1] === CR
    let start = 0
    if (splitCRLF && !this.pending) {
      // The preceding CR already ended the event. Preserve the LF without counting a second break.
      yield '\n'
      start = 1
    }
    for (let i = splitCRLF ? 1 : 0; i < chunk.length; i++) {
      const byte = chunk[i]
      if (byte !== CR && byte !== LF) {
        this.emptyLine = false
        continue
      }
      if (byte === CR && chunk[i + 1] === LF) i++
      if (this.emptyLine) {
        yield this.pending + this.utf8.decode(chunk.subarray(start, i + 1))
        this.pending = ''
        start = i + 1
      }
      this.emptyLine = true
    }
    if (start < chunk.length) this.pending += this.utf8.decode(chunk.subarray(start), { stream: true })
    if (this.maxPendingChars !== undefined && this.pending.length > this.maxPendingChars) throw new Error('Oversized SSE event')
  }

  finish(): string {
    return this.pending + this.utf8.decode()
  }
}
