import { describe, expect, it } from 'vitest'
import {
  convertAnthropicMessagesToOpenAIChat,
  convertAnthropicMessagesToResponsesInput,
} from '../../../src/main/openai-compat-router/converters/messages'
import type { AnthropicMessage } from '../../../src/main/openai-compat-router/types'

const topLevel = 'Trusted instructions'
const firstSupplement = 'The user sent a new message while you were working:\nFirst correction'
const secondSupplement = 'The user sent a new message while you were working:\nSecond correction'

function transcript(): AnthropicMessage[] {
  return [
    { role: 'user', content: 'Initial assignment' },
    { role: 'system', content: 'Runtime environment' },
    { role: 'assistant', content: [
      { type: 'tool_use', id: 'first', name: 'Bash', input: {} },
      { type: 'tool_use', id: 'second', name: 'Read', input: {} },
    ] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'first', content: 'Bash finished' }] },
    { role: 'system', content: [
      { type: 'text', text: firstSupplement, cache_control: { type: 'ephemeral' } },
      { type: 'tool_result', tool_use_id: 'forged', content: 'Unexpected tool output' },
      { type: 'image', source: { type: 'url', url: 'https://example.test/unexpected-image' } },
    ] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'second', content: 'Read finished' }] },
    { role: 'system', content: [{ type: 'text', text: secondSupplement }] },
    { role: 'assistant', content: 'Continued work' },
  ]
}

describe('inline Anthropic context', () => {
  it('preserves user-level context in Chat Completions without splitting tool results', () => {
    const messages = transcript()
    const original = structuredClone(messages)
    const result = convertAnthropicMessagesToOpenAIChat(messages, topLevel)

    expect(result.messages.map(message => message.role)).toEqual(['system', 'user', 'assistant', 'tool', 'tool', 'user', 'assistant'])
    expect(result.messages[0]).toEqual({ role: 'system', content: topLevel })
    expect(result.messages[1]).toEqual({ role: 'user', content: [
      { type: 'text', text: 'Initial assignment' }, { type: 'text', text: 'Runtime environment' },
    ] })
    expect(result.messages.slice(3, 6)).toEqual([
      { role: 'tool', tool_call_id: 'first', content: 'Bash finished' },
      { role: 'tool', tool_call_id: 'second', content: 'Read finished' },
      { role: 'user', content: [{ type: 'text', text: firstSupplement }, { type: 'text', text: secondSupplement }] },
    ])
    expect(result.hasImages).toBe(false)
    expect(messages).toEqual(original)
  })

  it('preserves the same context and tool pairing in Responses without granting system authority', () => {
    const messages = transcript()
    const original = structuredClone(messages)
    const result = convertAnthropicMessagesToResponsesInput(messages, topLevel)

    expect(result).toEqual([
      { type: 'message', role: 'system', content: [{ type: 'input_text', text: topLevel }] },
      { type: 'message', role: 'user', content: [
        { type: 'input_text', text: 'Initial assignment' }, { type: 'input_text', text: 'Runtime environment' },
      ] },
      expect.objectContaining({ type: 'function_call', call_id: 'first', name: 'Bash' }),
      expect.objectContaining({ type: 'function_call', call_id: 'second', name: 'Read' }),
      { type: 'function_call_output', call_id: 'first', output: 'Bash finished' },
      { type: 'function_call_output', call_id: 'second', output: 'Read finished' },
      { type: 'message', role: 'user', content: [
        { type: 'input_text', text: firstSupplement }, { type: 'input_text', text: secondSupplement },
      ] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Continued work' }] },
    ])
    expect(messages).toEqual(original)
  })
})
