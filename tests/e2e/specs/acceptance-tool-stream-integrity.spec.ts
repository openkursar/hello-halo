import { existsSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import express from 'express'
import type { Page } from '@playwright/test'
import type { AnthropicRequest, OpenAIChatRequest, OpenAIResponsesRequest, OpenAIResponsesResponse } from '../../../src/main/openai-compat-router'
import type { HaloAPI } from '../../../src/preload'
import type { ApiRetryEvent } from '../../../src/shared/types/api-retry'
import type { Thought } from '../../../src/shared/types/transcript'
import { readAcceptanceConversation } from '../fixtures/acceptance-app'
import { SCRIPTED_MODEL } from '../fixtures/acceptance-scripted-model'
import {
  test as appTest, expect, acceptance, commandThoughts, sendAcceptanceMessage, shellQuote, waitForAcceptanceIdle,
} from '../fixtures/acceptance-terminal'
import { navigateToChat } from '../fixtures/helpers'
import {
  test as automationTest, openAutomation, openAutomationProcess, readAutomationActivity, readAutomationTranscript,
  startAutomation, waitForAutomationResult,
} from '../fixtures/acceptance-automation'

const scriptedKey = 'local-scripted-endpoint'
const question = 'Append batch-17 to receipts.txt exactly once.'
const answer = 'The batch was recorded.'
const callId = 'call_receipt'
const input = { command: "printf 'batch-17\\n' >> receipts.txt && printf 'entry-added'", run_in_background: false }

function chatChunk(sequence: number) {
  return (delta: unknown, finish: string | null = null) => JSON.stringify({
    id: `chatcmpl-${sequence}`, object: 'chat.completion.chunk', created: 0, model: SCRIPTED_MODEL,
    choices: [{ index: 0, delta, finish_reason: finish }],
  })
}

function chatEvents(frames: string[]): string {
  return [...frames, '[DONE]'].map(frame => `data: ${frame}\n\n`).join('')
}

function reply(sequence: number): string {
  const chunk = chatChunk(sequence)
  const frames = [chunk({ role: 'assistant' })]
  if (sequence <= 2) {
    // Dropping just the damaged event leaves a valid command that appends the wrong batch.
    const [prefix, suffix] = JSON.stringify(input).split('-17')
    const first = { index: 0, id: callId, type: 'function', function: { name: 'Bash', arguments: prefix } }
    const middle = { index: 0, function: { arguments: '-17' } }
    const last = { index: 0, function: { arguments: suffix } }
    if (sequence === 1) {
      frames.push(chunk({ tool_calls: [first] }), chunk({ tool_calls: [middle] }).slice(0, -1), chunk({ tool_calls: [last] }))
    } else {
      frames.push(chunk({ tool_calls: [first, middle, last] }))
    }
    frames.push(chunk({}, 'tool_calls'))
  } else {
    frames.push(chunk({ content: answer }), chunk({}, 'stop'))
  }
  return chatEvents(frames)
}

function observeChat(request: OpenAIChatRequest, prompt: string) {
  return {
    streaming: request.stream,
    question: request.messages.some(message => message.role === 'user' && JSON.stringify(message.content).includes(prompt)),
    calls: request.messages.flatMap(message => message.role === 'assistant' ? message.tool_calls ?? [] : []),
    results: request.messages.filter(message => message.role === 'tool'),
  }
}

interface WireRequests {
  chat_completions: OpenAIChatRequest
  responses: OpenAIResponsesRequest
  anthropic_passthrough: AnthropicRequest
}

function endpointTest<API extends keyof WireRequests>(apiType: API, respond: (sequence: number, request: WireRequests[API]) => string | OpenAIResponsesResponse) {
  const messages = apiType === 'anthropic_passthrough'
  const path = messages ? '/v1/messages' : apiType === 'responses' ? '/v1/responses' : '/v1/chat/completions'
  interface Upstream { url: string; requests: WireRequests[API][]; authenticated: boolean }
  return appTest.extend<{ upstream: Upstream }>({
    upstream: async ({}, use) => {
      const upstream: Upstream = { url: '', requests: [], authenticated: true }
      const app = express()
      app.get('/v1/models', (_request, response) => {
        response.json({ object: 'list', data: [{ id: SCRIPTED_MODEL, object: 'model', created: 0, owned_by: 'acceptance' }] })
      })
      app.post(path, express.json({ limit: '24mb' }), (request, response) => {
        upstream.authenticated &&= request.headers.authorization === `Bearer ${scriptedKey}`
        upstream.requests.push(request.body)
        const body = respond(upstream.requests.length, request.body)
        if (typeof body === 'string') response.type('text/event-stream').end(body)
        else response.json(body)
      })
      const server = createServer(app)
      await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
      upstream.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`
      try { await use(upstream) } finally {
        await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections() })
      }
    },
    aiSource: async ({ upstream }, use) => {
      await use({ provider: messages ? 'anthropic' : 'openai', apiType, apiUrl: messages ? new URL(upstream.url).origin : upstream.url, apiKey: scriptedKey, model: SCRIPTED_MODEL })
    },
  })
}

async function submit(window: Page, prompt: string) {
  await navigateToChat(window)
  const probe = await window.evaluateHandle(() => {
    const events: ApiRetryEvent[] = []
    const stop = (globalThis as unknown as { halo: HaloAPI }).halo.onAgentApiRetry(event => events.push(event as ApiRetryEvent))
    return () => { stop(); return events }
  })
  const { spaceId, conversationId } = await sendAcceptanceMessage(window, prompt)
  await waitForAcceptanceIdle(window, conversationId)
  return { spaceId, conversationId, retries: await probe.evaluate(read => read()) }
}

async function expectAnswer(window: Page, turn: { spaceId: string; conversationId: string }, prompt: string, text: string) {
  await expect(window.locator('.message-assistant [data-message-content]').last()).toHaveText(text)
  const saved = await readAcceptanceConversation(window, turn.spaceId, turn.conversationId)
  expect(saved.messages.some(message => message.error)).toBe(false)
  expect(saved.messages.map(({ role, content }) => ({ role, content }))).toEqual([
    { role: 'user', content: prompt }, { role: 'assistant', content: text },
  ])
}

const test = endpointTest('chat_completions', reply)
test.setTimeout(90000)

test('a damaged tool stream is retried before the complete command appends one receipt',
  acceptance('models.tool-stream-integrity.recover'), async ({ acceptanceApp, upstream, window }, info) => {
    const file = join(acceptanceApp.profile, '.halo', 'temp', 'artifacts', 'receipts.txt')
    expect(existsSync(file)).toBe(false)
    const { spaceId, conversationId, retries } = await submit(window, question)
    const receipt = existsSync(file) ? readFileSync(file, 'utf8') : null
    const { requests } = upstream
    const observations = requests.map(request => observeChat(request, question))
    await info.attach('tool-stream-recovery', { body: JSON.stringify({ observations, retries, receipt }), contentType: 'application/json' })

    expect(receipt).toBe('batch-17\n')
    expect(retries).toMatchObject([
      { spaceId, conversationId, retry: { attempt: 1, errorMessage: expect.stringMatching(/\S/) } },
      { spaceId, conversationId, retry: null },
    ])
    expect(requests).toHaveLength(3)
    expect(requests[0].tools?.some(tool => tool.function.name === 'Bash')).toBe(true)
    expect(observations).toMatchObject([
      { streaming: true, question: true, calls: [], results: [] },
      { streaming: true, question: true, calls: [], results: [] },
      { streaming: true, question: true, calls: [{ id: callId, function: { name: 'Bash' } }],
        results: [{ tool_call_id: callId, content: expect.stringContaining('entry-added') }] },
    ])
    expect(requests[1].messages).toEqual(requests[0].messages)
    expect(JSON.parse(observations[2].calls[0].function.arguments)).toEqual(input)
    const steps = await commandThoughts(window, spaceId, conversationId)
    expect(steps.filter(step => !step.toolResult?.isError)).toMatchObject([{ toolInput: input, toolResult: { isError: false } }])
    await expectAnswer(window, { spaceId, conversationId }, question, answer)
  })

for (const shape of ['opening-only', 'replacement', 'fragmented']) {
  const messages = endpointTest('anthropic_passthrough', sequence => {
    const opening = shape === 'opening-only' ? input : { ...input, command: input.command.replace('batch-17', 'batch-99') }
    const json = JSON.stringify(input)
    const cut = json.indexOf('17') + 1
    const parts = shape === 'opening-only' ? [] : shape === 'replacement' ? [json] : [json.slice(0, cut), json.slice(cut)]
    const events = sequence === 1 ? [
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: callId, name: 'Bash', input: opening } },
      ...parts.map(partial_json => ({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json } })),
    ] : [
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: answer } },
    ]
    return [
      { type: 'message_start', message: { id: `msg_${sequence}`, type: 'message', model: SCRIPTED_MODEL, role: 'assistant', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 32, output_tokens: 0 } } },
      ...events, { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: sequence === 1 ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 8 } },
      { type: 'message_stop' },
    ].map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('')
  })

  messages(`a ${shape} Messages input records only the requested batch`,
    acceptance('models.tool-stream-integrity.streamed-input', { shape }), async ({ acceptanceApp, upstream, window }, info) => {
      const file = join(acceptanceApp.profile, '.halo', 'temp', 'artifacts', 'receipts.txt')
      expect(existsSync(file)).toBe(false)
      const turn = await submit(window, question)
      const receipt = existsSync(file) ? readFileSync(file, 'utf8') : null
      const observations = upstream.requests.map(request => {
        const blocks = request.messages.flatMap(message => Array.isArray(message.content) ? message.content : [])
        return {
          stream: request.stream,
          calls: blocks.filter(block => block.type === 'tool_use'),
          results: blocks.filter(block => block.type === 'tool_result'),
        }
      })
      const steps = (await commandThoughts(window, turn.spaceId, turn.conversationId)).map(({ toolInput, toolResult }) => ({
        input: toolInput, output: toolResult?.output, isError: toolResult?.isError,
      }))
      await info.attach('messages-command', { body: JSON.stringify({ shape, observations, receipt, steps, retries: turn.retries }), contentType: 'application/json' })
      expect(receipt).toBe('batch-17\n')
      expect(turn.retries).toEqual([])
      expect(observations).toMatchObject([
        { stream: true, calls: [], results: [] },
        { stream: true, calls: [{ id: callId, name: 'Bash', input }], results: [{ tool_use_id: callId }] },
      ])
      expect(JSON.stringify(observations[1].results)).toContain('entry-added')
      expect(steps).toMatchObject([{ input, output: expect.stringContaining('entry-added'), isError: false }])
      await expectAnswer(window, turn, question, answer)
    })
}

const pairQuestion = 'Append batch-17 to west.txt and batch-42 to east.txt once each, then confirm both batches.'
const receiptCalls = [
  { id: 'call_west', file: 'west.txt', batch: 'batch-17' },
  { id: 'call_east', file: 'east.txt', batch: 'batch-42' },
].map(({ id, file, batch }) => ({
  id, file, batch,
  input: { command: `printf '${batch}\\n' >> ${file} && printf '${batch}'`, run_in_background: false },
}))

for (const shape of ['gemini-separate', 'kimi-positional', 'mixed-reversed']) {
  const unindexed = endpointTest('chat_completions', (sequence, request) => {
    const chunk = chatChunk(sequence)
    const frames = [chunk({ role: 'assistant' })]
    if (sequence === 1) {
      const separate = shape === 'gemini-separate'
      const calls = receiptCalls.map(({ id, input }) => ({
        id, type: 'function', function: { name: 'Bash', arguments: separate ? JSON.stringify(input) : '' },
      }))
      if (separate) {
        for (const call of calls) frames.push(chunk({ tool_calls: [call] }))
        frames.push(chunk({}, 'stop'))
      } else {
        const [west, east] = receiptCalls.map(({ input }) => ({ function: { arguments: JSON.stringify(input) } }))
        const tails = shape === 'mixed-reversed' ? [{ id: calls[1].id, ...east }, west] : [west, east]
        frames.push(chunk({ tool_calls: calls }), chunk({ tool_calls: tails }), chunk({}, 'tool_calls'))
      }
    } else {
      const results = request.messages.filter(message => message.role === 'tool')
      const content = receiptCalls.map(({ id, file }) => {
        const result = results.find(result => result.tool_call_id === id)
        return `${file}: ${result?.content ?? 'missing'}`
      }).join('; ')
      frames.push(chunk({ content }), chunk({}, 'stop'))
    }
    return chatEvents(frames)
  })

  unindexed(`a scripted ${shape} stream keeps both unindexed commands and their matching results`,
    acceptance('models.tool-stream-integrity.unindexed', { shape }), async ({ acceptanceApp, upstream, window }, info) => {
      const files = receiptCalls.map(({ file }) => join(acceptanceApp.profile, '.halo', 'temp', 'artifacts', file))
      for (const file of files) expect(existsSync(file)).toBe(false)
      const turn = await submit(window, pairQuestion)
      const receipts = files.map(file => existsSync(file) ? readFileSync(file, 'utf8') : null)
      const observations = upstream.requests.map(request => observeChat(request, pairQuestion))
      const steps = (await commandThoughts(window, turn.spaceId, turn.conversationId)).map(({ toolInput, toolResult }) => ({
        input: toolInput, output: toolResult?.output, isError: toolResult?.isError,
      }))
      await info.attach('unindexed-commands', {
        body: JSON.stringify({ shape, observations, receipts, steps, retries: turn.retries }), contentType: 'application/json',
      })

      expect(receipts).toEqual(['batch-17\n', 'batch-42\n'])
      expect(turn.retries).toEqual([])
      expect(upstream.requests).toHaveLength(2)
      expect(upstream.requests[0].tools?.some(tool => tool.function.name === 'Bash')).toBe(true)
      expect(observations).toMatchObject([
        { streaming: true, question: true, calls: [], results: [] },
        { streaming: true, question: true },
      ])
      const { calls, results } = observations[1]
      const commands = calls.map(call => ({ id: call.id, name: call.function.name, input: JSON.parse(call.function.arguments) }))
      expect(commands).toHaveLength(2)
      expect(results).toHaveLength(2)
      expect(steps).toHaveLength(2)
      for (const { id, input, batch } of receiptCalls) {
        expect(commands).toContainEqual({ id, name: 'Bash', input })
        expect(results).toContainEqual({ role: 'tool', tool_call_id: id, content: batch })
        expect(steps).toContainEqual({ input, output: batch, isError: false })
      }
      await expectAnswer(window, turn, pairQuestion, 'west.txt: batch-17; east.txt: batch-42')
    })
}

function completedResponse(output: OpenAIResponsesResponse['output']): OpenAIResponsesResponse {
  return {
    id: 'resp_receipt', object: 'response', created_at: 0, model: SCRIPTED_MODEL, status: 'completed', output,
    usage: { input_tokens: 32, output_tokens: 8, total_tokens: 40, output_tokens_details: { reasoning_tokens: 0 } },
  }
}

function responseText(text: string, stream?: boolean) {
  const id = 'msg_receipt'
  const response = completedResponse([{ id, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text }] }])
  if (!stream) return response
  return [
    { type: 'response.output_text.delta', item_id: id, output_index: 0, content_index: 0, delta: text },
    { type: 'response.completed', response },
  ].map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('')
}

const compatible = endpointTest('responses', sequence => {
  const call = { type: 'function_call', id: 'fc_receipt', call_id: callId, name: 'Bash', arguments: JSON.stringify(input), status: 'completed' }
  const events = sequence === 1 ? [
    { type: 'response.output_item.added', output_index: 0, item: { ...call, status: 'in_progress', arguments: '' } },
    { type: 'response.output_item.done', output_index: 0, item: call },
    { type: 'response.completed', response: completedResponse([]) },
  ] : [
    { type: 'response.output_text.delta', output_index: 0, item_id: 'fragment_a', delta: 'The batch ' },
    { type: 'response.output_text.delta', output_index: 0, item_id: 'fragment_b', delta: 'was recorded.' },
    { type: 'response.completed', response: completedResponse([
      { type: 'message', id: 'final', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: answer }] },
    ]) },
  ]
  return events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('')
})

compatible('a confirmed tool survives an empty summary and the answer tolerates rotating text IDs',
  acceptance('models.tool-stream-integrity.compatible'), async ({ acceptanceApp, upstream, window }, info) => {
    const file = join(acceptanceApp.profile, '.halo', 'temp', 'artifacts', 'receipts.txt')
    expect(existsSync(file)).toBe(false)
    const turn = await submit(window, question)
    const observations = upstream.requests.map(request => ({
      stream: request.stream,
      results: Array.isArray(request.input) ? request.input.flatMap(item => item.type === 'function_call_output'
        ? [{ id: item.call_id, saved: JSON.stringify(item.output).includes('entry-added') }] : []) : [],
    }))
    const receipt = existsSync(file) ? readFileSync(file, 'utf8') : null
    await info.attach('responses-compatible', { body: JSON.stringify({ observations, receipt, retries: turn.retries.length }), contentType: 'application/json' })
    expect(receipt).toBe('batch-17\n')
    expect(observations).toEqual([{ stream: true, results: [] }, { stream: true, results: [{ id: callId, saved: true }] }])
    expect(turn.retries).toEqual([])
    await expectAnswer(window, turn, question, answer)
  })

const noEntry = 'No entry was recorded.'
for (const fault of ['text-id', 'cut-stop', 'unassigned-input', 'malformed-fragment']) {
  const ambiguous = endpointTest(fault === 'text-id' ? 'responses' : 'chat_completions', sequence => {
    if (fault === 'text-id') {
      if (sequence > 1) return responseText(noEntry, true)
      const call = { type: 'function_call', id: 'same', call_id: callId, name: 'Bash', status: 'completed', arguments: JSON.stringify(input) }
      return [
        { type: 'response.output_text.delta', item_id: call.id, content_index: 0, delta: 'Checking.' },
        { type: 'response.output_item.done', output_index: 0, item: call },
        { type: 'response.completed', response: { status: 'completed', output: [call] } },
      ].map(event => `data: ${JSON.stringify(event)}\n\n`).join('')
    }
    if (fault === 'unassigned-input' || fault === 'malformed-fragment') {
      const chunk = chatChunk(sequence)
      if (sequence > 1) return chatEvents([chunk({ content: noEntry }, 'stop')])
      if (fault === 'malformed-fragment') {
        const [prefix, suffix] = JSON.stringify(input).split('-17')
        const head = { id: callId, type: 'function', function: { name: 'Bash', arguments: prefix } }
        return chatEvents([chunk({ tool_calls: [head] }), chunk({ tool_calls: ['-17'] }),
          chunk({ tool_calls: [{ function: { arguments: suffix } }] }), chunk({}, 'tool_calls')])
      }
      const headers = ['call_first', 'call_middle', 'call_last'].map(id => ({
        id, type: 'function', function: { name: 'Bash', arguments: '' },
      }))
      const command = { function: { arguments: JSON.stringify(input) } }
      return chatEvents([chunk({ tool_calls: headers }), chunk({ tool_calls: [headers[1], command, headers[1]] }), chunk({}, 'tool_calls')])
    }
    const call = { index: 0, id: callId, type: 'function', function: { name: 'Bash', arguments: JSON.stringify(input).slice(0, -1) } }
    const choice = sequence === 1 ? { delta: { tool_calls: [call] }, finish_reason: null } : { delta: { content: noEntry }, finish_reason: 'stop' }
    return `data: ${JSON.stringify({ choices: [{ index: 0, ...choice }] })}\n\ndata: [DONE]${sequence === 1 ? '' : '\n\n'}`
  })

  ambiguous(`a ${fault} reply cannot authorize an append`,
    acceptance('models.tool-stream-integrity.ambiguous', { fault }), async ({ acceptanceApp, upstream, window }, info) => {
      const file = join(acceptanceApp.profile, '.halo', 'temp', 'artifacts', 'receipts.txt')
      expect(existsSync(file)).toBe(false)
      const turn = await submit(window, question)
      const inputs = upstream.requests.map(request => 'messages' in request ? request.messages : request.input)
      const receipt = existsSync(file) ? readFileSync(file, 'utf8') : null
      const steps = await commandThoughts(window, turn.spaceId, turn.conversationId)
      const modes = upstream.requests.map(request => request.stream)
      const retries = turn.retries.map(event => event.retry?.attempt ?? null)
      const notRun = steps.map(step => step.toolResult?.isError === true && step.toolResult.output.startsWith('Not run:'))
      await info.attach('ambiguous-command', { body: JSON.stringify({ fault, modes, receipt, notRun, retries }), contentType: 'application/json' })
      expect(receipt).toBeNull()
      expect(notRun).toEqual(fault === 'text-id' ? [] : [true])
      expect(modes).toEqual([true, true])
      expect(retries).toEqual([1, null])
      expect(JSON.stringify(inputs[0])).toContain(question)
      expect(inputs[1]).toEqual(inputs[0])
      await expectAnswer(window, turn, question, noEntry)
    })
}

function unreadableStart() {
  // Empty upstream streams get a synthetic stop. An unpaired surrogate makes the SDK's first event unreadable instead.
  const start = { type: 'response.created', response: { id: 'resp_start', status: 'in_progress', model: 'broken-\ud800', output: [] } }
  return `event: response.created\ndata: ${JSON.stringify(start)}\n\n`
}

const fallback = endpointTest('responses', (sequence, request) => {
  if (sequence === 1) return unreadableStart()
  if (sequence === 2 && request.stream === false) {
    return completedResponse([callId, 'call_receipt_copy'].map(call_id => ({
      type: 'function_call', status: 'completed', id: 'fc_receipt', call_id, name: 'Bash', arguments: JSON.stringify(input),
    })))
  }
  return responseText(noEntry, request.stream)
})

fallback('a non-streaming fallback with conflicting calls for one output runs neither command',
  acceptance('models.tool-stream-integrity.duplicate-item'), async ({ acceptanceApp, upstream, window }, info) => {
    const file = join(acceptanceApp.profile, '.halo', 'temp', 'artifacts', 'receipts.txt')
    expect(existsSync(file)).toBe(false)
    const turn = await submit(window, question)
    const { requests } = upstream
    const modes = requests.map(request => request.stream)
    const receipt = existsSync(file) ? readFileSync(file, 'utf8') : null
    await info.attach('responses-fallback', { body: JSON.stringify({ modes, receipt, retries: turn.retries }), contentType: 'application/json' })
    expect(modes, 'The unreadable first event must trigger an actual non-streaming request').toEqual([true, false, false])
    expect(requests[1].tools?.some(tool => tool.type === 'function' && tool.name === 'Bash')).toBe(true)
    expect(JSON.stringify(requests[0].input)).toContain(question)
    expect(requests[1].input).toEqual(requests[0].input)
    expect(requests[2].input).toEqual(requests[0].input)
    expect(receipt).toBeNull()
    expect(await commandThoughts(window, turn.spaceId, turn.conversationId)).toEqual([])
    await expectAnswer(window, turn, question, noEntry)
  })

const batchQuestion = 'Which batch is ready?'
const batchAnswer = 'Batch 17 is ready.'
const notes = ['Checking the number. ', 'Checking the status.']
const paragraphs = [batchAnswer, 'The receipt is complete.']
const interleaved = endpointTest('responses', () => {
  const reasoning = notes.map((text, index) => ({
    id: `rs_${index}`, type: 'reasoning', status: 'completed', summary: [{ type: 'summary_text', text }],
  }))
  const messages = paragraphs.map((text, index) => ({
    id: `msg_${index}`, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text }],
  }))
  return [
    ...reasoning.map((item, output_index) => ({ type: 'response.reasoning_summary_text.delta', output_index, item_id: item.id, summary_index: 0, delta: notes[output_index] })),
    ...reasoning.map((item, output_index) => ({ type: 'response.output_item.done', output_index, item })),
    ...messages.flatMap((item, index) => {
      const position = { output_index: reasoning.length + index, item_id: item.id, content_index: 0 }
      const text = paragraphs[index]
      return [
        { type: 'response.output_text.delta', ...position, delta: text.slice(0, -4) },
        { type: 'response.output_text.done', ...position, text },
        { type: 'response.output_item.done', output_index: position.output_index, item },
      ]
    }),
    { type: 'response.completed', response: { ...completedResponse([]), output: [...reasoning, ...messages] } },
  ].map(event => `data: ${JSON.stringify(event)}\n\n`).join('')
})

interleaved('the saved reply keeps the paragraph endings and does not repeat interleaved reasoning',
  acceptance('models.tool-stream-integrity.interleaved'), async ({ upstream, window }, info) => {
    const turn = await submit(window, batchQuestion)
    const saved = await readAcceptanceConversation(window, turn.spaceId, turn.conversationId)
    const messageId = saved.messages.at(-1)!.id
    const history = await window.evaluate(input => (globalThis as unknown as { halo: HaloAPI }).halo.getMessageThoughts(
      input.spaceId, input.conversationId, input.messageId), { spaceId: turn.spaceId, conversationId: turn.conversationId, messageId })
    expect(history.success).toBe(true)
    const thinking = (history.data as Thought[]).filter(step => step.type === 'thinking').map(step => step.content).join('')
    const evidence = { requests: upstream.requests.length, retries: turn.retries.length, thinking, answer: saved.messages.at(-1)?.content }
    await info.attach('interleaved-reply', { body: JSON.stringify(evidence), contentType: 'application/json' })
    expect(evidence).toEqual({ requests: 1, retries: 0, thinking: notes.join(''), answer: paragraphs.join('\n\n') })
    await expect(window.locator('.message-assistant [data-message-content]').last().locator('p')).toHaveText(paragraphs)
    expect(saved.messages.some(message => message.error)).toBe(false)
  })

const textLimit = endpointTest('responses', (sequence, request) => {
  if (sequence === 1) return unreadableStart()
  if (sequence > 2 || request.stream) return responseText('Extra continuation.', request.stream)
  const message = completedResponse([
    { type: 'message', id: 'msg_limited', role: 'assistant', status: 'incomplete', content: [{ type: 'output_text', text: batchAnswer }] },
  ])
  return { ...message, status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } }
})

textLimit('a text-only fallback at the output limit does not start another request',
  acceptance('models.tool-stream-integrity.text-limit'), async ({ upstream, window }, info) => {
    const turn = await submit(window, batchQuestion)
    const modes = upstream.requests.map(request => request.stream)
    const retries = turn.retries.map(event => event.retry?.attempt ?? null)
    await info.attach('text-limit', { body: JSON.stringify({ modes, retries }), contentType: 'application/json' })
    expect(modes).toEqual([true, false])
    expect(upstream.requests[1].input).toEqual(upstream.requests[0].input)
    expect(retries).toEqual([1, null])
    await expectAnswer(window, turn, batchQuestion, batchAnswer)
  })

const damagedUsage = endpointTest('chat_completions', sequence => {
  const text = sequence === 1 ? batchAnswer : 'Batch 18 is ready.'
  const frames = [
    JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] }),
    JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }),
  ]
  if (sequence === 1) frames.push('{"choices":[],"usage":{"prompt_tokens":32,"completion_tokens":')
  return [...frames, '[DONE]'].map(frame => `data: ${frame}\n\n`).join('')
})

damagedUsage('a damaged usage report after a normal finish does not replace the answer',
  acceptance('models.tool-stream-integrity.usage-tail'), async ({ upstream, window }, info) => {
    const turn = await submit(window, batchQuestion)
    const modes = upstream.requests.map(request => request.stream)
    await info.attach('usage-tail', { body: JSON.stringify({ modes, retries: turn.retries }), contentType: 'application/json' })
    expect(modes).toEqual([true])
    expect(turn.retries).toEqual([])
    await expectAnswer(window, turn, batchQuestion, batchAnswer)
  })

const retryReason = 'The batch service is temporarily unavailable.'
const privateRetry = endpointTest('responses', (sequence, request) => {
  if (sequence === 1) {
    const error = { type: 'error', code: 'server_error', message: `${retryReason} Reference: ${scriptedKey}` }
    return `event: error\ndata: ${JSON.stringify(error)}\n\n`
  }
  return responseText(batchAnswer, request.stream)
})

privateRetry('a Responses retry keeps the reason but not the echoed account key',
  acceptance('models.tool-stream-integrity.private-retry'), async ({ acceptanceApp, upstream, window }, info) => {
    const turn = await submit(window, batchQuestion)
    const log = readFileSync(join(acceptanceApp.profile, '.halo', 'logs', 'main.log'), 'utf8')
    const evidence = {
      authenticated: upstream.authenticated,
      modes: upstream.requests.map(request => request.stream),
      attempts: turn.retries.map(event => event.retry?.attempt ?? null),
      reasonPreserved: turn.retries[0]?.retry?.errorMessage?.includes(retryReason),
      keyInNotice: JSON.stringify(turn.retries).includes(scriptedKey),
      retryLogged: log.includes('api_retry attempt=1'),
      keyInLog: log.includes(scriptedKey),
    }
    await info.attach('responses-retry', { body: JSON.stringify(evidence), contentType: 'application/json' })
    expect(evidence).toEqual({
      authenticated: true, modes: [true, true], attempts: [1, null],
      reasonPreserved: true, keyInNotice: false, retryLogged: true, keyInLog: false,
    })
    expect(upstream.requests[1].input).toEqual(upstream.requests[0].input)
    await expectAnswer(window, turn, batchQuestion, batchAnswer)
  })

const correction = 'Check the recorded line without writing a second one.'

interface BrokenTail {
  url: string
  requests: number
  file: string
  interrupt?: () => void
  correctionReceived?: boolean
  emptyCall?: boolean
}

const worker = automationTest.extend<{ tail: BrokenTail }>({
  tail: async ({}, use) => {
    const app = express()
    const tail: BrokenTail = { url: '', requests: 0, file: '' }
    app.post('/v1/chat/completions', express.json({ limit: '24mb' }), (request, response) => {
      tail.requests++
      if (tail.emptyCall) {
        response.type('text/event-stream').end('data: {"choices":[{"index":0,"delta":{"content":"Checking."},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n')
        return
      }
      if (tail.requests > 1) {
        tail.correctionReceived = JSON.stringify(request.body.messages).includes(correction)
        response.status(401).json({ error: { type: 'authentication_error', message: 'The correction could not be processed.' } })
        return
      }
      response.type('text/event-stream')
      const command = `printf 'recorded\\n' >> ${shellQuote(tail.file)}`
      const send = (delta: unknown) => response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`)
      send({ tool_calls: [{ index: 0, id: callId, type: 'function', function: { name: 'Bash', arguments: JSON.stringify({ command }) } }] })
      send({ content: 'Checking the receipt.' })
      tail.interrupt = () => response.end('data: {"choices":\n\n')
    })
    const server = createServer(app)
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
    tail.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/chat/completions`
    try { await use(tail) } finally {
      await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections() })
    }
  },
  aiSource: async ({ tail }, use) => {
    await use({ provider: 'openai', apiType: 'chat_completions', apiUrl: tail.url, apiKey: 'local-scripted-endpoint', model: SCRIPTED_MODEL })
  },
})

worker('a digital human does not ask for another turn after a committed action and a damaged tail',
  acceptance('models.tool-stream-integrity.committed'), async ({ automation, tail, window }, info) => {
    tail.file = join(automation.session.profile, 'one-receipt.txt')
    await openAutomation(window, automation)
    const run = await startAutomation(window, automation.appId)
    await expect.poll(() => existsSync(tail.file) && readFileSync(tail.file, 'utf8')).toBe('recorded\n')
    tail.interrupt!()
    const ended = await waitForAutomationResult(window, automation.appId, run.runId, 'error')
    const entries = (await readAutomationActivity(window, automation.appId)).filter(entry => entry.runId === run.runId)
    const receipt = readFileSync(tail.file, 'utf8')
    await info.attach('automation-replay-stop', { body: JSON.stringify({ requests: tail.requests, receipt, reason: ended.errorMessage }), contentType: 'application/json' })
    expect(receipt).toBe('recorded\n')
    expect(tail.requests).toBe(1)
    expect(ended.errorMessage).toMatch(/not replayed|replay was stopped/i)
    expect(entries).toMatchObject([{ type: 'run_error', content: { status: 'error', error: ended.errorMessage } }])
    await expect(window.locator(`[id="activity-${entries[0].id}"]`)).toContainText(/not replayed|replay was stopped/i)
  })

worker('a failed correction cannot turn a replay stop into a report reminder',
  acceptance('models.tool-stream-integrity.correction'), async ({ automation, tail, window }, info) => {
    tail.file = join(automation.session.profile, 'corrected-receipt.txt')
    await openAutomation(window, automation)
    const run = await startAutomation(window, automation.appId)
    await expect.poll(() => existsSync(tail.file) && readFileSync(tail.file, 'utf8')).toBe('recorded\n')
    await openAutomationProcess(window, automation.appId, run.runId)
    const input = window.getByPlaceholder('Add a message to guide this run...', { exact: true })
    await input.fill(correction)
    await input.press('Enter')
    await expect.poll(async () => (await readAutomationTranscript(window, automation.appId, run.runId))
      .some(message => message.role === 'user' && message.content.includes(correction))).toBe(true)
    tail.interrupt!()
    const ended = await waitForAutomationResult(window, automation.appId, run.runId, 'error')
    const receipt = readFileSync(tail.file, 'utf8')
    const evidence = { requests: tail.requests, correctionReceived: tail.correctionReceived, receipt, reason: ended.errorMessage }
    await info.attach('automation-correction', { body: JSON.stringify(evidence), contentType: 'application/json' })
    expect(evidence).toMatchObject({ requests: 2, correctionReceived: true, receipt: 'recorded\n', reason: expect.stringMatching(/not replayed|replay was stopped/i) })
    const entries = (await readAutomationActivity(window, automation.appId)).filter(entry => entry.runId === run.runId)
    expect(entries).toContainEqual(expect.objectContaining({ type: 'run_error', content: expect.objectContaining({ error: ended.errorMessage }) }))
  })

worker('a tool-use finish without a call exhausts only the engine recovery attempts',
  acceptance('models.tool-stream-integrity.empty-call'), async ({ automation, tail, window }, info) => {
    tail.emptyCall = true
    await openAutomation(window, automation)
    const run = await startAutomation(window, automation.appId)
    const ended = await waitForAutomationResult(window, automation.appId, run.runId, 'error')
    await info.attach('automation-empty-call', { body: JSON.stringify({ requests: tail.requests, reason: ended.errorMessage }), contentType: 'application/json' })
    expect(tail.requests).toBe(3)
    expect(ended.errorMessage).toContain('no answer or tool call')
    const entry = (await readAutomationActivity(window, automation.appId)).find(row => row.runId === run.runId && row.type === 'run_error')
    expect(entry?.content.error).toBe(ended.errorMessage)
    await expect(window.locator(`[id="activity-${entry!.id}"]`)).toContainText('no answer or tool call')
  })
