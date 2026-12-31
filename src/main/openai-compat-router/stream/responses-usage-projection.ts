import { JsonTextWeight } from './output-weight'

// Arrays reduce to one number; a terminal snapshot may repeat megabytes of generated content.
interface Fields { readonly [key: string]: Fields | true | 'weight' }
const part = { type: true, text: 'weight' } as const
const item = { type: true, content: part, summary: part, arguments: 'weight', input: 'weight' } as const
const delta = { type: true, stop_reason: true, text: 'weight', thinking: 'weight', partial_json: 'weight' } as const
const usage = {
  input_tokens: true, output_tokens: true, total_tokens: true,
  prompt_tokens: true, completion_tokens: true, prompt_cache_hit_tokens: true,
  cache_read_input_tokens: true, cache_creation_input_tokens: true,
  input_tokens_details: { cached_tokens: true }, prompt_tokens_details: { cached_tokens: true },
  output_tokens_details: { reasoning_tokens: true }, completion_tokens_details: { reasoning_tokens: true },
} as const
const metadata = {
  model: true, status: true, stop_reason: true, usage, error: { usage },
  incomplete_details: { reason: true },
} as const
const snapshot = { ...metadata, output: item, output_text: 'weight' } as const
const eventFields: Fields = {
  type: true, event: true, response: snapshot, message: metadata, delta, ...snapshot,
  part: { type: true }, item: { type: true, content: part },
}
const TOKEN_LIMIT = 2048 // Also fits a fully JSON-escaped 256-character model identifier.

type JsonObject = Record<string, unknown>
interface Cursor {
  fields: Fields
  object: JsonObject
  state: 'firstKey' | 'key' | 'colon' | 'value' | 'separator'
  key: string
  array?: boolean
}

function elementWeight(value: JsonObject): number {
  switch (value.type) {
    case 'message': return Number(value.content) || 0
    case 'reasoning': return Number(value.summary) || 0
    case 'function_call': return Number(value.arguments) || 0
    case 'custom_tool_call': return Number(value.input) || 0
    case 'output_text': case 'summary_text': return Number(value.text) || 0
    default: return 0
  }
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
  private weight?: JsonTextWeight
  private readonly stringMark = /["\\\x00-\x1f]/g
  private readonly structure = /["{}\[\]]/g
  private readonly delimiter = /[\s,}\]]/g

  constructor(private readonly includeSnapshot: boolean) {}

  push(text: string): void {
    for (let i = 0; i < text.length && !this.invalid;) {
      const cursor = this.stack[this.stack.length - 1]
      if (this.quoted) {
        const start = i
        if (this.escaped) { i++; this.escaped = false }
        this.stringMark.lastIndex = i
        const mark = this.stringMark.exec(text)
        i = mark ? this.stringMark.lastIndex : text.length
        if (this.weight) this.weight.push(text, start, mark?.[0] === '"' ? i - 1 : i)
        else this.append(text, start, i)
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
      } else if (cursor.array) {
        if (ch === ']') this.stack.pop()
        else if (ch === '{') this.open(cursor.fields)
        else if (ch === '[') this.skipDepth = 1
        else if (ch === '"') this.quoted = true
      } else if (ch === '}' && (cursor.state === 'firstKey' || cursor.state === 'separator')) {
        this.stack.pop()
        const parent = this.stack[this.stack.length - 1]
        if (parent?.array) {
          if (cursor.fields === part && cursor.object.type === 'refusal') this.root!.refused = true
          parent.object[parent.key] = Number(parent.object[parent.key]) + elementWeight(cursor.object)
        }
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
          if (field === item || field === part) {
            if (ch === '[') {
              cursor.object[cursor.key] = 0
              this.stack.push({ fields: field, object: cursor.object, key: cursor.key, state: 'value', array: true })
            } else this.skipDepth = 1
          } else if (ch === '{' && typeof field === 'object') cursor.object[cursor.key] = this.open(field)
          else this.skipDepth = 1
        } else {
          if (ch === '"' && (field === delta || (field === 'weight' && (cursor.fields === delta || this.includeSnapshot)))) {
            this.weight = new JsonTextWeight()
          }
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
    if (this.weight) {
      value = this.weight.value
      this.weight = undefined
    } else if (this.token !== undefined) {
      if (this.token.startsWith('"') && !this.token.includes('\\')) value = this.token.slice(1, -1)
      else try { value = JSON.parse(this.token) } catch { this.invalid = true }
    }
    this.token = undefined
    if (cursor.state === 'firstKey' || cursor.state === 'key') {
      cursor.key = typeof value === 'string' ? value : ''
      cursor.state = 'colon'
    } else {
      if (value !== undefined && (typeof value === 'number' || cursor.key === 'type' || cursor.key === 'stop_reason' ||
          cursor.fields === eventFields || cursor.fields === snapshot || cursor.fields === metadata ||
          cursor.fields === metadata.incomplete_details)) cursor.object[cursor.key] = value
      cursor.state = 'separator'
    }
  }

  result(): JsonObject | undefined {
    return !this.invalid && !this.stack.length ? this.root : undefined
  }
}

/** Reads one oversized SSE frame in pieces, including data lines split inside a network chunk. */
export class ResponsesUsageProjection {
  private readonly json: MetadataJsonReader
  private field = ''
  private mode: 'field' | 'data' | 'other' = 'field'
  private hasData = false

  constructor(prefix: string, includeSnapshot: boolean) {
    this.json = new MetadataJsonReader(includeSnapshot)
    let start = 0
    for (const newline of prefix.matchAll(/\r\n|\r|\n/g)) {
      this.push(prefix.slice(start, newline.index))
      this.push('\n')
      start = newline.index + newline[0].length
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
