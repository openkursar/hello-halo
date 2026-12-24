import { isDeepStrictEqual } from 'node:util'
import type { AnthropicContentBlock } from '../types'
import { MODEL_RESPONSE_INTEGRITY } from '../../../shared/constants/model-response-integrity'

export function toolInputObject(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value)
    } catch {
      return undefined
    }
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>
}

/** A final snapshot can reformat a JSON object without changing what the tool receives. */
export function sameToolInput(current: string, snapshot: string): boolean {
  if (current === snapshot) return true
  const original = toolInputObject(current)
  return original !== undefined && isDeepStrictEqual(original, toolInputObject(snapshot))
}

export function requireToolInput(value: unknown): Record<string, unknown> {
  if (value == null || value === '') return {}
  const input = toolInputObject(value)
  if (!input) throw new Error(MODEL_RESPONSE_INTEGRITY.invalid)
  return input
}

export function validateToolCalls(content: AnthropicContentBlock[]): void {
  let ids: Set<string> | undefined
  for (const block of content) {
    if (block.type !== 'tool_use') continue
    if (typeof block.id !== 'string' || !block.id.trim() || typeof block.name !== 'string' || !block.name.trim() || ids?.has(block.id)) {
      throw new Error(MODEL_RESPONSE_INTEGRITY.inconsistent)
    }
    ids ??= new Set()
    ids.add(block.id)
  }
}
