import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { createSession } = vi.hoisted(() => ({ createSession: vi.fn() }))
vi.mock('../../../src/main/services/agent/resolved-sdk', () => ({ createSession }))
vi.mock('../../../src/main/services/agent/sdk-config', () => ({ buildSdkEnv: () => ({}), resolveClaudeCodeCliPath: () => '/fixture/cli' }))
vi.mock('../../../src/main/services/agent/helpers', () => ({ getHeadlessElectronPath: () => '/fixture/electron' }))
vi.mock('../../../src/main/foundation/config.service', () => ({ getTempSpacePath: () => '/fixture/workspace' }))
vi.mock('../../../src/main/services/proxy-fetch', () => ({ proxyFetch: vi.fn() }))
vi.mock('../../../src/main/openai-compat-router', () => ({
  normalizeApiUrl: (url: string) => url,
  ensureOpenAICompatRouter: async () => ({ baseUrl: 'http://127.0.0.1:51234' }),
  encodeBackendConfig: () => 'synthetic-encoded-validation-credential',
}))

import { validateApiConnection } from '../../../src/main/services/api-validator.service'

const params = { provider: 'anthropic' as const, apiKey: 'synthetic-sensitive-validation-key', apiUrl: 'https://fixture.example/v1', model: 'fixture-model' }
const success = { type: 'result', subtype: 'success', is_error: false, result: 'OK' }
const assistant = { type: 'assistant', message: { content: [{ type: 'text', text: 'private-model-response' }] } }

function sessionWith(frames: unknown[]) {
  const session = { send: vi.fn(), close: vi.fn(), stream: async function* () { for (const frame of frames) yield frame } }
  createSession.mockResolvedValue(session)
  return session
}

beforeEach(() => {
  createSession.mockReset()
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('connection validation terminal outcomes', () => {
  it('accepts a reply followed by an explicit successful terminal result and closes the session', async () => {
    const session = sessionWith([assistant, success])
    expect(await validateApiConnection(params)).toMatchObject({ valid: true, message: 'Connection successful' })
    expect(session.send).toHaveBeenCalledWith('test')
    expect(session.close).toHaveBeenCalledTimes(1)
    expect(createSession.mock.calls[0][0].abortController.signal.aborted).toBe(true)
  })

  it.each([
    [{ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['401 Unauthorized'] }],
    [assistant, { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['401 Unauthorized'] }],
    [{ ...assistant, error: 'authentication_failed' }, success],
    [{ type: 'error', error: '401 Unauthorized' }, success],
    [{ ...success, is_error: true, errors: ['401 Unauthorized'] }],
  ])('never lets an assistant or a contradictory result conceal authentication failure', async (...frames) => {
    const session = sessionWith(frames)
    expect(await validateApiConnection(params)).toMatchObject({ valid: false, message: 'Invalid API key' })
    expect(session.close).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['Anthropic API error (403): OAuth authentication is currently not allowed for this organization.', 'Access denied - check API key permissions'],
    ['Anthropic API error (401): invalid x-api-key', 'Invalid API key'],
  ])('tells a refused key from a rejected one when the engine reports either as authentication_failed: %s', async (reason, message) => {
    const notice = { type: 'assistant', error: 'authentication_failed', message: { model: '<synthetic>', content: [{ type: 'text', text: reason }] } }
    sessionWith([notice, { type: 'result', subtype: 'error_during_execution', is_error: true, errors: [reason], result: reason }])
    expect(await validateApiConnection(params)).toMatchObject({ valid: false, message })
  })

  it('reports an unavailable model without exposing the provider payload', async () => {
    sessionWith([assistant, { type: 'result', subtype: 'error_during_execution', is_error: true, errors: [`400 Requested model is not available; ${params.apiKey}`] }])
    expect(await validateApiConnection(params)).toMatchObject({ valid: false, message: 'Requested model is not available' })
  })

  it.each([
    [assistant],
    [{ type: 'system', subtype: 'init' }],
    [{ type: 'result' }],
    [{ ...success, subtype: 'error_max_turns' }],
    [{ ...success, errors: ['provider execution failed'] }],
  ])('rejects incomplete or unsuccessful turns even if response frames exist', async (...frames) => {
    const session = sessionWith(frames)
    expect(await validateApiConnection(params)).toMatchObject({ valid: false })
    expect(session.close).toHaveBeenCalledTimes(1)
  })

  it('allows a recoverable retry notice followed by actual success', async () => {
    sessionWith([{ type: 'system', subtype: 'api_retry', error: 'rate_limit' }, assistant, success])
    expect(await validateApiConnection(params)).toMatchObject({ valid: true })
  })

  it('never logs credentials, raw provider errors or model text', async () => {
    sessionWith([assistant, success])
    await validateApiConnection(params)
    sessionWith([{ type: 'result', subtype: 'error_during_execution', is_error: true, errors: [`opaque-private-provider-detail ${params.apiKey}`] }])
    expect(await validateApiConnection(params)).toMatchObject({ valid: false, message: 'Connection failed' })
    const logs = JSON.stringify([vi.mocked(console.log).mock.calls, vi.mocked(console.warn).mock.calls, vi.mocked(console.error).mock.calls])
    for (const value of [params.apiKey, 'opaque-private-provider-detail', 'private-model-response']) expect(logs).not.toContain(value)
  })
})

const GATEWAY_REFUSAL = 'ip blacklist denied: source IP 192.0.2.44 is blocked on this gateway. The test gateway does not serve office or development networks; use a key issued for the office gateway at http://198.51.100.7:8080/ instead, or contact the gateway administrator.'
const TOMCAT_404 = '<!doctype html><html lang="en"><head><title>HTTP Status 404 – Not Found</title><style type="text/css">h1 {color:white}</style></head>'
  + `<body><h1>HTTP Status 404 – Not Found</h1><p>${'The origin server did not find a current representation for the target resource. '.repeat(4)}</p></body></html>`

/** The engine's own sequence for a provider failure: a notice, then the failed turn's result. */
function refusal(status: number, reason: string, error = 'authentication_failed') {
  const text = reason ? `Anthropic API error (${status}): ${reason}` : `Anthropic API error (${status})`
  return [
    { type: 'assistant', error, message: { model: '<synthetic>', content: [{ type: 'text', text }] } },
    { type: 'result', subtype: 'error_during_execution', is_error: true, errors: [text], result: text },
  ]
}

describe('connection validation tells what the gateway said', () => {
  it('carries a plain-text refusal beside its category', async () => {
    sessionWith(refusal(403, GATEWAY_REFUSAL))
    expect(await validateApiConnection(params)).toEqual({
      valid: false,
      normalizedUrl: params.apiUrl,
      message: 'Access denied - check API key permissions',
      detail: GATEWAY_REFUSAL,
    })
  })

  it('takes the words from a failed result when no notice came first', async () => {
    sessionWith([refusal(401, 'invalid x-api-key')[1]])
    expect(await validateApiConnection(params)).toMatchObject({ valid: false, message: 'Invalid API key', detail: 'invalid x-api-key' })
  })

  it('names an unavailable model and quotes the gateway on it', async () => {
    sessionWith(refusal(400, 'model `x` does not exist', 'invalid_request'))
    expect(await validateApiConnection(params)).toMatchObject({ valid: false, message: 'Requested model is not available', detail: 'model `x` does not exist' })
  })

  it('chooses the category from the status, never from the gateway\'s wording', async () => {
    sessionWith(refusal(403, 'upstream request timeout; rate limit; model not found; 404'))
    expect(await validateApiConnection(params)).toMatchObject({ valid: false, message: 'Access denied - check API key permissions' })
    sessionWith(refusal(400, 'request timeout while parsing the body', 'invalid_request'))
    expect(await validateApiConnection(params)).toMatchObject({ valid: false, message: 'Connection failed', detail: 'request timeout while parsing the body' })
  })

  it('shows an error page as its summary, not its markup', async () => {
    sessionWith(refusal(404, TOMCAT_404, 'unknown'))
    const result = await validateApiConnection(params)
    expect(result).toMatchObject({ valid: false, message: 'API endpoint not found - check URL', detail: 'HTTP Status 404 – Not Found' })
    expect(result.detail).not.toMatch(/[<>]/)
  })

  it('redacts the key and bounds the length of what it quotes', async () => {
    sessionWith(refusal(403, `bad key ${params.apiKey} ${'long '.repeat(300)}`))
    const { detail } = await validateApiConnection(params)
    expect(detail).toContain('bad key [REDACTED]')
    expect(detail).not.toContain(params.apiKey)
    expect(Array.from(detail!)).toHaveLength(400)
  })

  it.each([
    [refusal(403, '')],
    [refusal(403, 'HTTP 403')],
  ])('adds no detail when the gateway sent nothing the status does not say', async (frames) => {
    sessionWith(frames)
    const result = await validateApiConnection(params)
    expect(result.message).toBe('Access denied - check API key permissions')
    expect(result).not.toHaveProperty('detail')
  })

  it('adds no detail to a failure that carries no gateway status', async () => {
    sessionWith([{ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['401 Unauthorized'] }])
    expect(await validateApiConnection(params)).not.toHaveProperty('detail')
  })

  it('logs the category and status but never the gateway\'s words', async () => {
    sessionWith(refusal(403, GATEWAY_REFUSAL))
    await validateApiConnection(params)
    expect(console.warn).toHaveBeenCalledWith('[API Validator] Validation complete:', { valid: false, message: 'Access denied - check API key permissions', status: 403 })
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain('ip blacklist')
  })

  it('does not call a success that carried no reply a connection', async () => {
    const session = sessionWith([{ type: 'system', subtype: 'init' }, success])
    expect(await validateApiConnection(params)).toEqual({ valid: false, normalizedUrl: params.apiUrl, message: 'No response received from API' })
    expect(session.close).toHaveBeenCalledTimes(1)
  })

  it('says no response was received when the stream simply ends', async () => {
    sessionWith([{ type: 'system', subtype: 'init' }])
    expect(await validateApiConnection(params)).toMatchObject({ valid: false, message: 'No response received from API' })
  })
})

describe('connection validation keeps the key out of what it cuts', () => {
  const KEY = params.apiKey
  const leaks = (text: string | undefined) => /synthetic-sensitive/.test(text ?? '')

  it.each([1900, 1960, 1975, 1985, 1990, 1999])('before the engine text is cut to 2000 characters (key at %i)', async (padding) => {
    const prefix = 'Anthropic API error (403): '
    sessionWith(refusal(403, `${'x'.repeat(padding - prefix.length)}${KEY} then more words`))
    const result = await validateApiConnection(params)
    expect(leaks(result.detail)).toBe(false)
    expect(result.message).toBe('Access denied - check API key permissions')
  })

  it.each([150, 180, 190, 199, 205])('before an error page is summarised (key at %i)', async (padding) => {
    sessionWith(refusal(403, `<html><body><p>${'x'.repeat(padding)} your key ${KEY} is invalid</p></body></html>`))
    expect(leaks((await validateApiConnection(params)).detail)).toBe(false)
  })

  it.each([370, 390, 395, 399, 405])('before the detail is cut to its length limit (key at %i)', async (padding) => {
    sessionWith(refusal(403, `${'x'.repeat(padding)}${KEY}`))
    expect(leaks((await validateApiConnection(params)).detail)).toBe(false)
  })

  it('when the engine itself cut the reply in the middle of the key', async () => {
    sessionWith(refusal(403, `bad credential ${KEY.slice(0, 14)}`))
    const { detail } = await validateApiConnection(params)
    expect(detail).toBe('bad credential [REDACTED]')
  })

  it('from the reply of a request the engine keeps retrying', async () => {
    vi.useFakeTimers()
    let release!: () => void
    const stalled = new Promise<void>(resolve => { release = resolve })
    const retried = { type: 'system', subtype: 'api_retry', error_status: 403, error: 'authentication_failed', error_message: `${'x'.repeat(1990)}${KEY}` }
    createSession.mockResolvedValue({ send: vi.fn(), close: vi.fn(() => release()), stream: async function* () { yield retried; await stalled } })
    const result = validateApiConnection(params)
    await vi.advanceTimersByTimeAsync(15000)
    expect(leaks((await result).detail)).toBe(false)
  })
})

describe('connection validation tests the key a saved account would use', () => {
  it.each([['a zero-width space and a word joiner', '\u200B', '\u2060'], ['direction and joiner marks', '\u200E', '\u200D']])('without the padding of a pasted key: %s', async (_name, front, back) => {
    const pasted = `${front}${params.apiKey}${back}`
    sessionWith(refusal(401, `invalid key ${params.apiKey} for this route`))

    const result = await validateApiConnection({ ...params, apiKey: pasted })

    const options = createSession.mock.calls.at(-1)![0]
    expect(options.apiCredentials.apiKey).toBe(params.apiKey)
    expect(result).toMatchObject({ valid: false, message: 'Invalid API key', detail: 'invalid key [REDACTED] for this route' })
  })
})

describe('connection validation shows the reason without its stack trace', () => {
  it('whatever the form the engine words the failure in', async () => {
    sessionWith(refusal(403, 'Account is disabled.\n    at Object.verify (/srv/gateway/auth.js:12:7)\n    at async handle (/srv/gateway/server.js:88:3)'))
    expect(await validateApiConnection(params)).toMatchObject({ valid: false, message: 'Access denied - check API key permissions', detail: 'Account is disabled.' })
  })
})

describe('connection validation while the engine retries', () => {
  const retry = (status: number | null, message?: string) => ({ type: 'system', subtype: 'api_retry', error_status: status, error: 'rate_limit', ...(message && { error_message: message }) })

  async function untilDeadline(frames: unknown[]) {
    vi.useFakeTimers()
    let release!: () => void
    const stalled = new Promise<void>(resolve => { release = resolve })
    createSession.mockResolvedValue({ send: vi.fn(), close: vi.fn(() => release()), stream: async function* () { yield* frames; await stalled } })
    const result = validateApiConnection(params)
    await vi.advanceTimersByTimeAsync(15000)
    return result
  }

  it('reports what the gateway kept answering instead of a timeout', async () => {
    expect(await untilDeadline([retry(429, 'too many requests: rpm limit 60')])).toEqual({
      valid: false,
      normalizedUrl: params.apiUrl,
      message: 'Rate limited - try again later',
      detail: 'too many requests: rpm limit 60',
    })
  })

  it('shows the last answer of a gateway that keeps failing, as a summary when it is a page', async () => {
    expect(await untilDeadline([retry(500, 'first'), retry(500, TOMCAT_404)])).toMatchObject({
      message: 'Connection failed',
      detail: 'HTTP Status 404 – Not Found',
    })
  })

  it.each([[500, 'fetch failed'], [null, 'connect ECONNREFUSED 10.0.0.9:8080']])('calls a failed connection a failed connection, with none of Halo\'s own wording', async (status, message) => {
    const result = await untilDeadline([retry(status, message)])
    expect(result).toMatchObject({ valid: false, message: 'Cannot connect to API server - check URL' })
    expect(result).not.toHaveProperty('detail')
  })

  it('still says timeout when nothing but silence preceded the deadline', async () => {
    const result = await untilDeadline([retry(null)])
    expect(result).toMatchObject({ valid: false, message: 'Connection timeout - server may be slow or unreachable' })
    expect(result).not.toHaveProperty('detail')
  })

  it('reports the retried answer when the engine stops without a verdict', async () => {
    sessionWith([retry(429, 'too many requests: rpm limit 60')])
    expect(await validateApiConnection(params)).toMatchObject({ valid: false, message: 'Rate limited - try again later', detail: 'too many requests: rpm limit 60' })
  })
})

describe('connection validation cleanup and deadlines', () => {
  it('awaits rejected sends and closes their session', async () => {
    const session = sessionWith([])
    session.send.mockRejectedValue(new Error('401 Unauthorized'))
    expect(await validateApiConnection(params)).toMatchObject({ valid: false, message: 'Invalid API key' })
    expect(session.close).toHaveBeenCalledTimes(1)
  })

  it('closes a session when its response iterator throws', async () => {
    const close = vi.fn()
    createSession.mockResolvedValue({ send: vi.fn(), close, stream: async function* () { yield assistant; throw new Error('ECONNRESET') } })
    expect(await validateApiConnection(params)).toMatchObject({ valid: false, message: 'Cannot connect to API server - check URL' })
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('returns at the deadline and closes a stream that produces no further frames', async () => {
    vi.useFakeTimers()
    let release!: () => void
    const stalled = new Promise<void>(resolve => { release = resolve })
    const close = vi.fn(() => release())
    createSession.mockResolvedValue({ send: vi.fn(), close, stream: async function* () { yield assistant; await stalled } })
    const result = validateApiConnection(params)
    await vi.advanceTimersByTimeAsync(15000)
    expect(await result).toMatchObject({ valid: false, message: 'Connection timeout - server may be slow or unreachable' })
    expect(close).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('closes a session that finishes creating only after validation timed out', async () => {
    vi.useFakeTimers()
    let finishCreation!: (value: unknown) => void
    createSession.mockImplementation(() => new Promise(resolve => { finishCreation = resolve }))
    const result = validateApiConnection(params)
    await vi.advanceTimersByTimeAsync(15000)
    expect(await result).toMatchObject({ valid: false, message: 'Connection timeout - server may be slow or unreachable' })
    const late = { send: vi.fn(), close: vi.fn(), stream: vi.fn() }
    finishCreation(late)
    await vi.advanceTimersByTimeAsync(0)
    expect(late.close).toHaveBeenCalledTimes(1)
    expect(late.send).not.toHaveBeenCalled()
    expect(late.stream).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not enter streaming after a send outlives its deadline', async () => {
    vi.useFakeTimers()
    let release!: () => void
    const sent = new Promise<void>(resolve => { release = resolve })
    const stream = vi.fn()
    const close = vi.fn(() => release())
    createSession.mockResolvedValue({ send: vi.fn(() => sent), close, stream })
    const result = validateApiConnection(params)
    await vi.advanceTimersByTimeAsync(15000)
    expect(await result).toMatchObject({ valid: false })
    expect(close).toHaveBeenCalledTimes(1)
    expect(stream).not.toHaveBeenCalled()
  })

  it('reports a cleanup failure without logging the thrown diagnostic', async () => {
    const session = sessionWith([success])
    session.close.mockImplementation(() => { throw new Error(`private-close-diagnostic ${params.apiKey}`) })
    expect(await validateApiConnection(params)).toMatchObject({ valid: false, message: 'Connection failed' })
    expect(session.close).toHaveBeenCalledTimes(1)
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('session close failed'))
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain('private-close-diagnostic')
  })
})
