import { describe, expect, it } from 'vitest'
import { describeModelListFailure } from '../../../src/renderer/utils/model-list-failure'

const t = (text: string, values?: Record<string, unknown>) =>
  text.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(values?.[name] ?? ''))

describe('describeModelListFailure', () => {
  it('says the gateway refused the key, in its own words, without calling the key invalid', () => {
    const message = describeModelListFailure({ code: 'MODEL_FETCH_UNAUTHORIZED', detail: 'ip blacklist denied: not served here' }, t)
    expect(message).toBe('The gateway refused this key: ip blacklist denied: not served here')
    expect(message).not.toMatch(/invalid/i)
  })

  it('still says who refused when the gateway gave no words', () => {
    expect(describeModelListFailure({ code: 'MODEL_FETCH_UNAUTHORIZED' }, t)).toBe('The gateway refused this key')
  })

  it('keeps the other categories as they were', () => {
    expect(describeModelListFailure({ code: 'MODEL_FETCH_NOT_FOUND', detail: 'no such route' }, t)).toBe('Endpoint not found, check the URL: no such route')
    expect(describeModelListFailure({ code: 'MODEL_FETCH_NETWORK' }, t)).toBe('Cannot reach server, check network or proxy')
    expect(describeModelListFailure({ code: 'MODEL_FETCH_EMPTY' }, t)).toBe('No models are available for this key')
  })
})
