import { tokenWeight } from '../utils/token-counter'
import { isRefusal } from '../usage'

/** JSON string contents, excluding quotes. Keep only unfinished escapes, never the text. */
export class JsonTextWeight {
  value = 0
  private escape = 0
  private unicode = 0
  private high = 0

  push(text: string, start: number, end: number): void {
    for (let i = start; i < end; i++) {
      let code = text.charCodeAt(i)
      if (this.escape > 1) {
        this.unicode = this.unicode * 16 + (code <= 57 ? code - 48 : (code | 32) - 87)
        if (--this.escape > 1) continue
        code = this.unicode
        this.escape = 0
      } else if (this.escape) {
        if (code === 117) { this.escape = 5; this.unicode = 0; continue }
        if (code === 110) code = 10
        this.escape = 0
      } else if (code === 92) {
        this.escape = 1
        continue
      }
      if (this.high && code >= 0xdc00 && code <= 0xdfff) {
        code = 0x10000 + (this.high - 0xd800) * 1024 + code - 0xdc00
      }
      this.high = 0
      if (code >= 0xd800 && code <= 0xdbff) this.high = code
      else this.value += tokenWeight(code)
    }
  }
}

export function textWeight(value: unknown): number {
  if (typeof value !== 'string') return 0
  let weight = 0
  for (const char of value) weight += tokenWeight(char.codePointAt(0)!)
  return weight
}

export function excludesEstimate(reason: unknown): boolean {
  return isRefusal(reason) || reason === 'error' || reason === 'abort'
}

export function responsesOutputWeight(response: Record<string, any>, countText = true): number | undefined {
  if (excludesEstimate(response.stop_reason) || excludesEstimate(response.incomplete_details?.reason)) return
  let weight = 0
  if (Array.isArray(response.output)) {
    for (const item of response.output) {
      if (item?.type === 'function_call' && countText) weight += textWeight(item.arguments)
      else if (item?.type === 'custom_tool_call' && countText) weight += textWeight(item.input)
      else if (item?.type === 'message' || item?.type === 'reasoning') {
        const parts = item.type === 'message' ? item.content : item.summary
        if (Array.isArray(parts)) {
          for (const part of parts) {
            if (part?.type === 'refusal') return
            if (countText && (part?.type === 'output_text' || part?.type === 'summary_text')) weight += textWeight(part.text)
          }
        }
      }
    }
  }
  return countText ? weight || textWeight(response.output_text) : 0
}
