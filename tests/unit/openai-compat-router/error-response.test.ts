import { describe, expect, it } from 'vitest'
import { getUpstreamError } from '../../../src/main/openai-compat-router/server/error-response'

const KEY = 'sk-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'

describe('getUpstreamError keeps the account key out of the message', () => {
  it('distinguishes context overflow from a payload rejection when converting a 413', () => {
    const error = { type: 'invalid_request_error', code: 'context_length_exceeded', message: 'Too long' }
    expect(getUpstreamError(413, JSON.stringify({ error }), KEY).type).toBe('context_length_exceeded')
    expect(getUpstreamError(413, 'Entity too large', KEY).type).toBe('request_too_large')
  })

  it('in a plain-text reply', () => {
    expect(getUpstreamError(401, `invalid key ${KEY} for this route`, KEY)).toMatchObject({
      type: 'authentication_error',
      message: 'invalid key [REDACTED] for this route',
    })
  })

  it('in an OpenAI-shaped and an Anthropic-shaped JSON reply', () => {
    const openai = JSON.stringify({ error: { type: 'invalid_request_error', message: `bad ${KEY}` } })
    const anthropic = JSON.stringify({ error: { message: `bad ${KEY}` } })
    expect(getUpstreamError(401, openai, KEY)).toMatchObject({ type: 'invalid_request_error', message: 'bad [REDACTED]' })
    expect(getUpstreamError(401, anthropic, KEY)).toMatchObject({ type: 'authentication_error', message: 'bad [REDACTED]' })
  })

  it('in an error page, before the summary cuts it', () => {
    for (const padding of [150, 190, 199, 205]) {
      const page = `<html><body><p>${'x'.repeat(padding)} your key ${KEY} is invalid</p></body></html>`
      expect(getUpstreamError(401, page, KEY).message).not.toMatch(/sk-A|ABCD/)
    }
  })

  it('in a reply the upstream itself cut in the middle of the key', () => {
    expect(getUpstreamError(401, `invalid key ${KEY.slice(0, 15)}`, KEY).message).toBe('invalid key [REDACTED]')
  })

  it('reads the reason inside a structured message without passing an object to the chat formatter', () => {
    expect(getUpstreamError(400, JSON.stringify({ error: { type: 'x', message: { detail: `invalid ${KEY}` } } }), KEY).message)
      .toBe('invalid [REDACTED]')
  })

  it.each([{ message: 'Bad account' }, { detail: 'Bad account' }, { error: 'Bad account' }])('reads the gateway sentence from %j instead of quoting the JSON object', body => {
    expect(getUpstreamError(403, JSON.stringify(body), KEY).message).toBe('Bad account')
  })

  it('does not replace the HTTP-derived error type with the JSON envelope type', () => {
    expect(getUpstreamError(403, JSON.stringify({ type: 'error', error: { message: 'Bad account' } })))
      .toMatchObject({ type: 'permission_error', message: 'Bad account' })
  })

  it('preserves structured diagnostic fields without echoing credentials as property names or values', () => {
    const body = JSON.stringify({ error: { message: 'Denied' }, headers: { Authorization: 'Bearer fixture-secret' }, [KEY]: KEY })
    const result = getUpstreamError(403, body, KEY, { passthrough: true }).body!
    expect(JSON.parse(result)).toEqual({ error: { message: 'Denied' }, headers: { Authorization: '[REDACTED]' }, '[REDACTED]': '[REDACTED]' })
  })

  it('and leaves the reply as it came when no key is given', () => {
    expect(getUpstreamError(401, `invalid key ${KEY}`).message).toBe(`invalid key ${KEY}`)
  })

  it('but does not redact a placeholder key that local servers expect', () => {
    for (const placeholder of ['ollama', 'EMPTY', 'lm-studio']) {
      expect(getUpstreamError(404, `model not found, is ${placeholder} running? ${placeholder}`, placeholder).message)
        .toBe(`model not found, is ${placeholder} running? ${placeholder}`)
      expect(getUpstreamError(404, placeholder, placeholder, { passthrough: true }).body).toBe(placeholder)
    }
  })
})
