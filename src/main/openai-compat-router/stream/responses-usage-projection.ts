// A terminal Responses snapshot repeats the entire output. Keep only the paths used by accounting.
interface Fields { readonly [key: string]: Fields | true }
const metadata = {
  model: true,
  incomplete_details: { reason: true },
  usage: {
    input_tokens: true, output_tokens: true, total_tokens: true,
    prompt_tokens: true, completion_tokens: true, prompt_cache_hit_tokens: true,
    cache_read_input_tokens: true, cache_creation_input_tokens: true,
    input_tokens_details: { cached_tokens: true }, prompt_tokens_details: { cached_tokens: true },
    output_tokens_details: { reasoning_tokens: true }, completion_tokens_details: { reasoning_tokens: true },
  },
} as const
const eventFields: Fields = { type: true, response: metadata, ...metadata }
const TOKEN_LIMIT = 2048 // Also fits a fully JSON-escaped 256-character model identifier.

type JsonObject = Record<string, unknown>
interface Cursor {
  fields: Fields
  object: JsonObject
  state: 'firstKey' | 'key' | 'colon' | 'value' | 'separator'
  key: string
}

class MetadataJsonReader {
  private root?: JsonObject
  private invalid = false
  private readonly stack: Cursor[] = []
  // Only recognized object paths get a cursor. Unknown containers, regardless of nesting, use one counter.
  private skipDepth = 0
  private quoted = false
  private escaped = false
  private primitive = false
  private token: string | undefined
  private readonly stringMark = /["\\\x00-\x1f]/g
  private readonly structure = /["{}\[\]]/g
  private readonly delimiter = /[\s,}\]]/g

  push(text: string): void {
    for (let i = 0; i < text.length && !this.invalid;) {
      const cursor = this.stack[this.stack.length - 1]
      if (this.quoted) {
        const start = i
        if (this.escaped) { i++; this.escaped = false }
        this.stringMark.lastIndex = i
        const mark = this.stringMark.exec(text)
        i = mark ? this.stringMark.lastIndex : text.length
        this.append(text, start, i)
        if (!mark) continue
        if (mark[0] === '\\') this.escaped = true
        else if (mark[0] === '"') {
          this.quoted = false
          if (!this.skipDepth) this.endToken(cursor)
        } else this.invalid = true
        continue
      }
      if (this.skipDepth) {
        this.structure.lastIndex = i
        const mark = this.structure.exec(text)
        if (!mark) return
        i = this.structure.lastIndex
        if (mark[0] === '"') this.quoted = true
        else if (mark[0] === '{' || mark[0] === '[') this.skipDepth++
        else this.skipDepth--
        continue
      }
      if (this.primitive) {
        this.delimiter.lastIndex = i
        const end = this.delimiter.exec(text)?.index ?? text.length
        this.append(text, i, end)
        i = end
        if (end < text.length) { this.primitive = false; this.endToken(cursor) }
        continue
      }
      const ch = text[i++]
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') continue
      if (!cursor) {
        if (this.root || ch !== '{') { this.invalid = true; continue }
        this.root = this.open(eventFields)
      } else if (ch === '}' && (cursor.state === 'firstKey' || cursor.state === 'separator')) {
        this.stack.pop()
      } else if (cursor.state === 'firstKey' || cursor.state === 'key') {
        if (ch !== '"') { this.invalid = true; continue }
        this.quoted = true
        this.token = '"'
      } else if (cursor.state === 'colon') {
        if (ch === ':') cursor.state = 'value'
        else this.invalid = true
      } else if (cursor.state === 'separator') {
        if (ch === ',') cursor.state = 'key'
        else this.invalid = true
      } else {
        const field = Object.hasOwn(cursor.fields, cursor.key) ? cursor.fields[cursor.key] : undefined
        if (field) delete cursor.object[cursor.key]
        if (ch === '[' || ch === '{') {
          cursor.state = 'separator'
          if (ch === '{' && field && field !== true) cursor.object[cursor.key] = this.open(field)
          else this.skipDepth = 1
        } else {
          this.token = field === true ? ch : undefined
          this.quoted = ch === '"'
          this.primitive = !this.quoted
          if (this.primitive && !/[-0-9tfn]/.test(ch)) this.invalid = true
        }
      }
    }
  }

  private open(fields: Fields): JsonObject {
    const object = Object.create(null)
    this.stack.push({ fields, object, state: 'firstKey', key: '' })
    return object
  }

  private append(text: string, start: number, end: number): void {
    if (this.token !== undefined) this.token = this.token.length + end - start <= TOKEN_LIMIT
      ? this.token + text.slice(start, end) : undefined
  }

  private endToken(cursor: Cursor): void {
    let value: unknown
    if (this.token !== undefined) {
      try { value = JSON.parse(this.token) } catch { this.invalid = true }
    }
    this.token = undefined
    if (cursor.state === 'firstKey' || cursor.state === 'key') {
      cursor.key = typeof value === 'string' ? value : ''
      cursor.state = 'colon'
    } else {
      if (value !== undefined) cursor.object[cursor.key] = value
      cursor.state = 'separator'
    }
  }

  result(): JsonObject | undefined {
    return !this.invalid && !this.stack.length ? this.root : undefined
  }
}

/** Reads one oversized SSE frame in pieces, including data lines split inside a network chunk. */
export class ResponsesUsageProjection {
  private readonly json = new MetadataJsonReader()
  private field = ''
  private mode: 'field' | 'data' | 'other' = 'field'
  private hasData = false

  constructor(prefix: string) {
    let start = 0
    for (let end = prefix.indexOf('\n'); end >= 0; end = prefix.indexOf('\n', start)) {
      this.push(prefix.slice(start, end))
      this.push('\n')
      start = end + 1
    }
    this.push(prefix.slice(start))
  }

  // The SSE reader passes either a line fragment or one normalized newline.
  push(text: string): void {
    if (text === '\n') {
      this.mode = 'field'
      this.field = ''
      return
    }
    if (this.mode === 'field') {
      const end = text.indexOf(':')
      const length = end === -1 ? text.length : end
      if (this.field.length + length > 4) { this.mode = 'other'; return }
      this.field += text.slice(0, length)
      if (end === -1) return
      this.mode = this.field === 'data' ? 'data' : 'other'
      text = text.slice(end + 1)
      if (this.mode === 'data') {
        if (this.hasData) this.json.push('\n')
        this.hasData = true
      }
    }
    if (this.mode === 'data') this.json.push(text)
  }

  result(): JsonObject | undefined { return this.json.result() }
}
