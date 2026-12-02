import { readFileSync } from 'fs'
import { resolve } from 'path'
import { describe, expect, it } from 'vitest'
import { describeConnectionFailure } from '../../../src/renderer/utils/connection-test'
import {
  MSG_ACCESS_DENIED,
  MSG_FAILED,
  MSG_INVALID_KEY,
  MSG_MODEL_UNAVAILABLE,
  MSG_NOT_FOUND,
  MSG_RATE_LIMITED,
  MSG_TIMEOUT,
  MSG_UNREACHABLE
} from '../../../src/main/services/api-validator-failure'

const t = (text: string) => `translated:${text}`

describe('describeConnectionFailure', () => {
  // Main words each category; a text the renderer does not know would show as 'Connection failed'.
  it.each([
    MSG_TIMEOUT,
    MSG_ACCESS_DENIED,
    MSG_INVALID_KEY,
    MSG_MODEL_UNAVAILABLE,
    MSG_NOT_FOUND,
    MSG_RATE_LIMITED,
    MSG_UNREACHABLE,
    MSG_FAILED,
    'Please select a model before testing the connection',
    'No response received from API'
  ])('translates the category main reports: %s', (message) => {
    expect(describeConnectionFailure({ data: { message } }, t)).toEqual({ message: `translated:${message}` })
  })

  it('shows an unknown category as a failed connection', () => {
    expect(describeConnectionFailure({ data: { message: 'Something new' } }, t)).toEqual({ message: 'translated:Connection failed' })
    expect(describeConnectionFailure({}, t)).toEqual({ message: 'translated:Connection failed' })
  })

  it('passes the gateway text through beside the category on desktop', () => {
    expect(describeConnectionFailure({ data: { message: MSG_ACCESS_DENIED, detail: 'ip blacklist denied' } }, t)).toEqual({
      message: `translated:${MSG_ACCESS_DENIED}`,
      detail: 'ip blacklist denied'
    })
  })

  it('reads the category from `error` and the text from `data` on the remote HTTP shape', () => {
    expect(describeConnectionFailure({ error: MSG_INVALID_KEY, data: { detail: 'invalid x-api-key' } }, t)).toEqual({
      message: `translated:${MSG_INVALID_KEY}`,
      detail: 'invalid x-api-key'
    })
  })

  it('leaves out a detail that only repeats the category', () => {
    expect(describeConnectionFailure({ data: { message: MSG_INVALID_KEY, detail: 'Invalid API key' } }, t)).toEqual({ message: `translated:${MSG_INVALID_KEY}` })
    expect(describeConnectionFailure({ error: MSG_INVALID_KEY, data: { detail: ' Invalid API key ' } }, t)).not.toHaveProperty('detail')
    expect(describeConnectionFailure({ data: { message: MSG_INVALID_KEY, detail: 'Invalid API key: expired' } }, t)).toHaveProperty('detail')
  })

  it('leaves out a detail that is empty or not text', () => {
    for (const detail of ['', undefined, null, 7, {}]) {
      expect(describeConnectionFailure({ data: { message: MSG_FAILED, detail } }, t)).not.toHaveProperty('detail')
    }
  })
})

describe('connection test wiring', () => {
  it('shows the translated category and the gateway text on the first-run form', () => {
    const source = readFileSync(resolve(__dirname, '../../../src/renderer/components/setup/CustomApiSetupForm.tsx'), 'utf8')

    expect(source).toContain('...describeConnectionFailure(result, t)')
    expect(source).toContain('validationResult.detail')
    expect(source).not.toContain('result.data?.message ||')
  })
})
