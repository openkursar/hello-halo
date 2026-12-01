import { describe, expect, it, vi } from 'vitest'
import { formatModelFetchError } from '../../../src/renderer/utils/model-fetch-error'
import { modelFetchFailureFromResponse } from '../../../src/shared/model-fetch-error'

describe('formatModelFetchError', () => {
  it.each([
    ['MODEL_FETCH_UNAUTHORIZED', 'Invalid API Key or no permission'],
    ['MODEL_FETCH_NOT_FOUND', 'Endpoint not found, check the URL'],
    ['MODEL_FETCH_RATE_LIMITED', 'Rate limited or out of quota'],
    ['MODEL_FETCH_TIMEOUT', 'Request timed out, check the server or proxy'],
    ['MODEL_FETCH_NETWORK', 'Cannot reach server, check network or proxy'],
    ['MODEL_FETCH_FAILED', 'Failed to fetch models']
  ])('localizes %s with %s', (code, key) => {
    const translate = vi.fn((value: string) => `translated:${value}`)

    expect(formatModelFetchError(translate, code, 'Provider detail')).toBe(
      `translated:${key}: Provider detail`
    )
    expect(translate).toHaveBeenCalledWith(key)
  })

  it('uses the generic localized message for an unknown code without detail', () => {
    const translate = vi.fn((value: string) => `translated:${value}`)

    expect(formatModelFetchError(translate, 'UNKNOWN')).toBe(
      'translated:Failed to fetch models'
    )
  })
})

describe('modelFetchFailureFromResponse', () => {
  it('summarizes an error page instead of dropping it or showing its markup', () => {
    const tomcat = '<!doctype html><html><head><title>HTTP Status 404 – Not Found</title><style>h1 {color:white}</style></head>'
      + `<body><h1>HTTP Status 404 – Not Found</h1><p>${'The origin server did not find a current representation. '.repeat(5)}</p></body></html>`
    expect(modelFetchFailureFromResponse(404, tomcat, 'sk-key')).toEqual({
      code: 'MODEL_FETCH_NOT_FOUND',
      detail: 'HTTP Status 404 – Not Found'
    })
    expect(modelFetchFailureFromResponse(403, '<html><body><h1>403 Forbidden</h1>\nRequest forbidden by administrative rules.\n</body></html>', 'sk-key')).toEqual({
      code: 'MODEL_FETCH_UNAUTHORIZED',
      detail: '403 Forbidden Request forbidden by administrative rules.'
    })
  })

  it('carries a plain-text refusal whole', () => {
    const refusal = 'ip blacklist denied: source IP 192.0.2.44 is blocked on this gateway. The test gateway does not serve office or development networks; use a key issued for the office gateway at http://198.51.100.7:8080/ instead, or contact the gateway administrator.'
    expect(modelFetchFailureFromResponse(403, refusal, 'sk-key').detail).toBe(refusal)
  })

  it('has no detail for a page with no text', () => {
    expect(modelFetchFailureFromResponse(502, '<html><head></head><body></body></html>', 'sk-key').detail).toBeUndefined()
  })

  describe('keeps the key out of what it cuts', () => {
    const KEY = 'sk-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'

    it.each([150, 180, 190, 199, 205])('from an error page, whatever the summary cut falls on (key at %i)', (padding) => {
      const page = `<html><body><p>${'x'.repeat(padding)} your key ${KEY} is invalid</p></body></html>`
      expect(modelFetchFailureFromResponse(401, page, KEY).detail).not.toMatch(/sk-A|ABCD/)
    })

    it.each([370, 390, 395, 399, 405])('from a plain-text reply, whatever the length limit falls on (key at %i)', (padding) => {
      const detail = modelFetchFailureFromResponse(401, `${'x'.repeat(padding)}${KEY}`, KEY).detail
      expect(detail).not.toMatch(/sk-A|ABCD/)
    })

    it('from a JSON reply', () => {
      const body = JSON.stringify({ error: { message: `${'x'.repeat(390)}${KEY}` } })
      expect(modelFetchFailureFromResponse(401, body, KEY).detail).not.toMatch(/sk-A|ABCD/)
    })
  })

  it('shows a gateway\'s reason without the stack trace it sent after it', () => {
    const body = JSON.stringify({ error: { message: 'Account is disabled.\n    at Object.verify (/srv/gateway/auth.js:12:7)\n    at async handle (/srv/gateway/server.js:88:3)' } })
    expect(modelFetchFailureFromResponse(403, body, 'sk-key')).toEqual({ code: 'MODEL_FETCH_UNAUTHORIZED', detail: 'Account is disabled.' })
    expect(modelFetchFailureFromResponse(500, 'Gateway error\n\tat com.acme.Auth.verify(Auth.java:42)', 'sk-key').detail).toBe('Gateway error')
  })
})
