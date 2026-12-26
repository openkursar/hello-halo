import { afterEach, describe, expect, it, vi } from 'vitest'
import { createServer, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AnthropicProvider, createSession, queryLoop, resolveQueryConfig, type Message, type SDKMessage } from '@hello-halo/agent-sdk'
import { createApp, encodeBackendConfig } from '../../../src/main/openai-compat-router'
import { getUpstreamError } from '../../../src/main/openai-compat-router/server/error-response'

vi.mock('../../../src/main/services/proxy-fetch', () => ({
  proxyFetch: (url: string, init: RequestInit) => fetch(url, init)
}))

const servers: Server[] = []
const directories: string[] = []
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aBYkAAAAASUVORK5CYII='
const secret = 'synthetic-private-value'
const signature = 'fixture-prior-signature'
const missingSignature = 'messages.1.content.0.thinking.signature: Field required'

async function listen(server: Server) {
  servers.push(server)
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
  for (const dir of directories.splice(0)) await rm(dir, { recursive: true, force: true })
  vi.restoreAllMocks()
})

function respond(res: ServerResponse, tool: boolean, unsigned = false) {
  const events = [
    { type: 'message_start', message: { id: tool ? 'first' : 'last', model: 'fixture', role: 'assistant', type: 'message', content: [], usage: { input_tokens: 10, output_tokens: 0 } } },
    ...(unsigned ? [
      { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Earlier reasoning.' } },
      { type: 'content_block_stop', index: 0 }
    ] : []),
    { type: 'content_block_start', index: Number(unsigned), content_block: tool ? { type: 'tool_use', name: 'Check', id: 'check', input: {} } : { type: 'text', text: '' } },
    { type: 'content_block_delta', index: Number(unsigned), delta: tool ? { type: 'input_json_delta', partial_json: '{}' } : { type: 'text_delta', text: 'Recovered.' } },
    { type: 'content_block_stop', index: Number(unsigned) },
    { type: 'message_delta', delta: { stop_reason: tool ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 2 } },
    { type: 'message_stop' }
  ]
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  for (const event of events) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
  res.end()
}

describe('private rejection classification', () => {
  function rejection(status: number, message: string, code?: string) {
    const body = JSON.stringify({ error: { type: secret, message, code }, trace: png })
    const failure = getUpstreamError(status, body, secret, { privateInput: true, passthrough: true })
    expect(failure.body).toBeUndefined()
    expect(JSON.stringify(failure)).not.toContain(secret)
    expect(JSON.stringify(failure)).not.toContain(png)
    return failure
  }

  it.each([
    ['`max_output_tokens` must be between 1 and 512 (request_id: synthetic-private-value).', 'max_tokens must be between 1 and 512'],
    ['[1210][max_tokens参数非法：限制数值范围[1,65536]][synthetic-private-value]', 'max_tokens must be between 1 and 65536'],
    [`Invalid image data. ${png.repeat(50)}`, 'Invalid image.'],
    [`Image dimensions exceed max allowed size: ${png} ${secret}`, 'Invalid image.'],
    [`messages.3.content.1: image dimensions exceed the maximum supported size. ${secret}`, 'Invalid image.'],
    [`You have uploaded an unsupported image. ${secret}`, 'This model does not support image input.'],
    [`messages.1.content.0: Invalid \`signature\` in \`thinking\` block. ${secret}`, 'Invalid signature in thinking block.']
  ])('only relays the canonical recovery instruction for case %#', (reason, expected) => {
    expect(rejection(400, reason).message).toBe(expected)
  })

  it.each(['0', '-5', '1.5', '9007199254740992', '512 or 1024', `512 ${secret}`, '1e4', '9'.repeat(2048)])(
    'does not recover from an ambiguous or unsafe limit (case %#)', value => {
      expect(rejection(400, `max_tokens must be between 1 and ${value}`).message).toContain('withheld')
    })

  it.each([
    'Output image dimensions exceed max allowed size',
    'Image dimensions exceed max allowed size for image generation',
    'Invalid image output format', 'Unsupported image generation',
    'The request signature is invalid; thinking is enabled.',
    'The thinking block is missing a signature.',
    'messages.1.content.0.signature: Field required',
    'messages.1.content.0.input.thinking.signature: Field required',
    `Quoted: ${missingSignature}`, `${missingSignature} ${secret}`,
    'Invalid signature in thinking block metadata for a tool',
    'Image dimensions were recorded but the upload failed.'
  ])('does not request a destructive correction for unrelated diagnostics: %s', reason => {
    expect(rejection(400, reason).message).toContain('withheld')
  })

  it('keeps transport, quota and context policy ahead of diagnostic wording', () => {
    expect(rejection(413, 'Invalid image.', 'context_length_exceeded').type).toBe('context_length_exceeded')
    expect(rejection(413, 'Invalid image.', 'payload_too_large').type).toBe('request_too_large')
    expect(rejection(400, 'Invalid image.', 'insufficient_quota')).toMatchObject({ type: 'insufficient_quota', quotaExhausted: true })
    expect(rejection(429, 'Invalid image.')).toMatchObject({ type: 'rate_limit_error', quotaExhausted: false })
    expect(rejection(401, 'Invalid image.').message).toContain('withheld')
    expect(rejection(422, 'Invalid signature in thinking block.').message).toContain('withheld')
    expect(rejection(422, missingSignature).message).toContain('withheld')
    expect(rejection(400, missingSignature).message).toBe('Invalid signature in thinking block.')
    expect(rejection(422, 'Rejected.', 'invalid_image').message).toBe('Invalid image.')
    expect(rejection(400, 'This model does not support image generation.').message).toContain('withheld')
  })
})

describe('private router input through the compiled SDK', () => {
  it.each(['Continue.', '/compact'])('recovers unsigned reasoning with images after resume: %s', async command => {
    const cwd = await mkdtemp(join(tmpdir(), 'halo-unsigned-'))
    directories.push(cwd)
    const attempts: { unsigned: boolean; image: boolean; evidence: boolean }[] = []
    let seeding = true
    const url = await listen(createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk)
      const body = Buffer.concat(chunks).toString()
      const request = JSON.parse(body)
      if (seeding) return respond(res, false, !body.includes('Recovered.'))
      const unsigned = body.includes('Earlier reasoning.')
      attempts.push({ unsigned, image: body.includes(png), evidence: body.includes('Verified evidence') })
      if (unsigned) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { type: 'invalid_request_error', message: missingSignature, detail: secret } }))
      } else if (request.stream) respond(res, false)
      else {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ type: 'message', id: 'summary', model: 'fixture', role: 'assistant', content: [{ type: 'text', text: 'Verified summary.' }], stop_reason: 'end_turn', usage: { input_tokens: 12, output_tokens: 3 } }))
      }
    }))
    const provider = new AnthropicProvider({ baseUrl: await listen(createServer(createApp())),
      apiKey: encodeBackendConfig({ apiType: 'anthropic_passthrough', url: `${url}/v1/messages`, model: 'fixture', key: secret }) })
    const options: Parameters<typeof createSession>[0] = { cwd, provider, model: 'fixture', persistSession: true, collaboration: false, tools: [], skillCatalog: [], settingSources: [],
      env: { HOME: cwd, USERPROFILE: cwd, CLAUDE_CONFIG_DIR: join(cwd, 'state') }, systemPrompt: 'Fixture.', turnEndChecks: { openWork: false, completion: false } }
    let session = await createSession(options)
    const send = async (message: string | Record<string, unknown>) => {
      await session.send(message)
      const events: SDKMessage[] = []
      for await (const event of session.stream()) events.push(event)
      return events
    }
    try {
      for (let index = 0; index < 5; index++) {
        await send({ role: 'user', content: [{ type: 'text', text: `Verified evidence ${index}. ${'Observation. '.repeat(950)}` },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png } }] })
      }
      const resume = session.sessionId
      await session[Symbol.asyncDispose]()
      seeding = false
      session = await createSession({ ...options, resume, strictResume: true })
      const events = await send(command)
      expect(attempts).toEqual([true, false].map(unsigned => ({ unsigned, image: true, evidence: true })))
      expect(events.filter(event => event.type === 'result')).toMatchObject([{ is_error: false }])
      if (command === '/compact') expect(events).toContainEqual(expect.objectContaining({ subtype: 'compact_boundary' }))
    } finally {
      await session[Symbol.asyncDispose]()
    }
  })

  it.each([
    ['unsupported', 400, 'This model does not support image input.'],
    ['invalid', 400, 'Invalid image.'],
    ['dimensions', 400, 'image dimensions exceed max allowed size'],
    ['dimensions', 422, 'image dimensions exceed max allowed size'],
    ['output', 400, 'max_tokens must be between 1 and 512'],
    ['signature', 400, 'Invalid signature in thinking block'],
    ['signature', 400, 'messages.1.content.0: Invalid `signature` in `thinking` block']
  ] as const)('continues after an explicit %s HTTP %i rejection without repeating a completed tool (case %#)', async (kind, status, reason) => {
    const logs: unknown[] = []
    for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation((...args) => { logs.push(args) })
    const sent: { image: boolean; notice: boolean; tokens: number; signed: boolean; receipt: boolean }[] = []
    const url = await listen(createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk)
      const body = Buffer.concat(chunks).toString()
      sent.push({ image: body.includes(png), notice: body.includes('Do not claim visual inspection'),
        tokens: JSON.parse(body).max_tokens, signed: body.includes(signature), receipt: body.includes('Checked once.') })
      if (sent.length === 2) {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { type: 'invalid_request_error', message: reason, detail: png }, trace: secret }))
      } else respond(res, sent.length === 1)
    }))
    const cwd = await mkdtemp(join(tmpdir(), 'halo-private-recovery-'))
    directories.push(cwd)
    const provider = new AnthropicProvider({ baseUrl: await listen(createServer(createApp())),
      apiKey: encodeBackendConfig({ apiType: 'anthropic_passthrough', url: `${url}/v1/messages`, model: 'fixture', key: secret }) })
    const config = resolveQueryConfig({ model: 'fixture', cwd, maxOutputTokens: 1024, maxTurns: 4,
      env: { HOME: cwd, USERPROFILE: cwd, CLAUDE_CONFIG_DIR: join(cwd, 'state') },
      permissionMode: 'bypassPermissions', tools: [], skillCatalog: [], settingSources: [], persistSession: false,
      systemPrompt: 'Fixture.', thinking: { type: 'disabled' }, turnEndChecks: { openWork: false, completion: false } })
    const history: Message[] = [
      { role: 'user', content: 'Prior request.' },
      { role: 'assistant', content: [{ type: 'thinking', thinking: 'Prior reasoning.', signature }, { type: 'text', text: 'Prior reply.' }] },
      { role: 'user', content: [{ type: 'text', text: 'Run Check once.' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png } }] }
    ]
    const execute = vi.fn(async () => ({ content: 'Checked once.', isError: false }))
    const events: SDKMessage[] = []
    for await (const event of queryLoop(config, provider, [{ name: 'Check', description: 'Check once.', inputSchema: { type: 'object' }, permissionLevel: 'readonly', execute }], history)) events.push(event)
    expect(execute).toHaveBeenCalledOnce()
    expect(sent[1]).toMatchObject({ image: true, receipt: true, tokens: 1024 })
    expect(sent).toHaveLength(3)
    const omitted = kind === 'invalid' || kind === 'unsupported' || kind === 'dimensions'
    expect(sent[2]).toMatchObject({ image: !omitted, notice: omitted, tokens: kind === 'output' ? 512 : 1024, receipt: true })
    if (kind === 'signature') expect(sent.map(item => item.signed)).toEqual([true, true, false])
    expect(events.at(-1)).toMatchObject({ type: 'result', is_error: false, result: 'Recovered.' })
    expect(JSON.stringify([logs, events.at(-1)])).not.toContain(secret)
    expect(JSON.stringify(logs)).not.toContain(png)
  })
})
