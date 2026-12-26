import { afterEach, describe, expect, it, vi } from 'vitest'
import { convertAnthropicToOpenAIChat, convertAnthropicToOpenAIResponses } from '../../../src/main/openai-compat-router/converters'
import { handleResponsesRequest } from '../../../src/main/openai-compat-router/server/codex-responses-handler'
import { handleMessagesRequest } from '../../../src/main/openai-compat-router/server/request-handler'
import type { AnthropicRequest, RouterAudioBlock } from '../../../src/main/openai-compat-router/types'

const { proxyFetch } = vi.hoisted(() => ({ proxyFetch: vi.fn() }))
vi.mock('../../../src/main/services/proxy-fetch', () => ({ proxyFetch }))

const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aW1hZ2U=' } } as const
const audio = { type: 'audio', source: { type: 'base64', media_type: 'audio/wav', data: 'YXVkaW8=' } } satisfies RouterAudioBlock
const frameLabel = 'Frame at 2.1666666666666665 s'
const audioLabel = 'Audio from 1.234567 to 2.345678 s'
const inputImage = { type: 'input_image', image_url: 'data:image/png;base64,aW1hZ2U=' }
const inputAudio = { type: 'input_audio', audio_url: 'data:audio/wav;base64,YXVkaW8=' }
const chatAudio = { type: 'input_audio', input_audio: { data: audio.source.data, format: 'wav' } }
const inputText = (text: string) => ({ type: 'input_text', text })
const parts = [inputText('tool data'), inputText(frameLabel), inputImage, inputText(audioLabel), inputAudio]
function request(sound = audio): AnthropicRequest {
  return {
    model: 'fixture', max_tokens: 512, stream: false, messages: [
      { role: 'assistant', content: [{ type: 'tool_use', id: 'capture', name: 'inspect', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'capture', content: [
        { type: 'text', text: 'tool data' }, { type: 'text', text: frameLabel }, image,
        { type: 'text', text: audioLabel }, sound
      ] }] }
    ]
  }
}
const res = () => ({
  status: vi.fn().mockReturnThis(), json: vi.fn(), setHeader: vi.fn(), hasHeader: () => false,
  on: vi.fn(), off: vi.fn(), once: vi.fn(), end: vi.fn(), removeListener: vi.fn()
})
const backend = { url: 'https://example.invalid/v1/responses', key: 'fixture', visionOverride: true, audioInput: true }
const call = { type: 'function_call', call_id: 'capture', name: 'inspect', arguments: '{}' }
const output = { type: 'function_call_output', call_id: 'capture', output: parts }

afterEach(() => { proxyFetch.mockReset(); vi.restoreAllMocks() })

const dashScope = 'https://dashscope.aliyuncs.com/compatible-mode/v1'
const workspace = 'https://example.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'
const google = 'https://generativelanguage.googleapis.com/v1beta/openai'

describe.each(['messages', 'codex'])('%s official audio wires', route => {
  async function send(url: string, model: string, enabled = true, adapterId?: string) {
    const reply = res()
    const apiType = url.endsWith('/responses') ? 'responses' as const : 'chat_completions' as const
    const config = { ...backend, url, model, apiType, audioInput: enabled, visionOverride: enabled, adapterId }
    if (route === 'messages') {
      const payload = request()
      const [calls, results] = payload.messages
      if (Array.isArray(calls.content)) calls.content.push({ type: 'tool_use', id: 'b', name: 'inspect', input: {} })
      if (Array.isArray(results.content)) results.content.push({ type: 'tool_result', tool_use_id: 'b', content: 'done' })
      await handleMessagesRequest({ ...payload, model }, config, reply as never)
    } else {
      const input = [call, { ...call, call_id: 'b' }, output, { type: 'function_call_output', call_id: 'b', output: 'done' }]
      await handleResponsesRequest({ model, input, stream: false }, config, reply as never)
    }
    expect(proxyFetch).toHaveBeenCalledOnce()
    const [target, init, options] = proxyFetch.mock.calls[0]
    expect(target).toBe(url)
    expect(!!options.privateDiagnostics).toBe(enabled)
    return { body: JSON.parse(init.body), result: reply.json.mock.calls[0][0] }
  }

  it.each([dashScope, workspace])('moves Responses media after parallel results on %s', async base => {
    proxyFetch.mockResolvedValueOnce(new Response(`Rejected ${audio.source.data}`, { status: 400 }))
    const { body, result } = await send(`${base}/responses`, 'qwen3.8-omni-flash')
    expect(body.input.slice(2)).toEqual([
      { type: 'function_call_output', call_id: 'capture', output: 'tool data' },
      { type: 'function_call_output', call_id: 'b', output: 'done' },
      { type: 'message', role: 'user', content: [inputText(frameLabel), inputImage, inputText(audioLabel),
        { type: 'input_audio', data: inputAudio.audio_url, format: 'wav' }] }
    ])
    expect(JSON.stringify(result)).not.toContain(audio.source.data)
  })

  it.each([
    [dashScope, 'qwen3.8-omni-flash', `data:;base64,${audio.source.data}`],
    [google, 'gemini-2.5-flash', audio.source.data],
    ['https://dashscope.aliyuncs.com.example.invalid/compatible-mode/v1', 'qwen3.8-omni-flash', audio.source.data]
  ])('uses the user audio encoding expected by %s Chat', async (base, model, data) => {
    proxyFetch.mockResolvedValueOnce(new Response('Rejected', { status: 400 }))
    const { body } = await send(`${base}/chat/completions`, model)
    expect(body.messages.map((message: { role: string }) => message.role)).toEqual(['assistant', 'tool', 'tool', 'user'])
    expect(body.messages[1].content).toContain('tool data')
    expect(body.messages[3].content).toEqual([
      { type: 'text', text: frameLabel }, { type: 'image_url', image_url: { url: inputImage.image_url } },
      { type: 'text', text: audioLabel }, { type: 'input_audio', input_audio: { data, format: 'wav' } }
    ])
  })

  it('keeps the standard format on a custom URL even with a DashScope adapter id', async () => {
    proxyFetch.mockResolvedValueOnce(new Response('Rejected', { status: 400 }))
    const { body } = await send(backend.url, 'qwen3.8-omni-flash', true, 'dashscope')
    expect(body.input[2].output.at(-1)).toEqual(inputAudio)
  })

  it('does not restore disabled modalities', async () => {
    proxyFetch.mockResolvedValueOnce(new Response('Rejected', { status: 400 }))
    const { body } = await send(`${workspace}/responses`, 'qwen3.8-omni-flash', false)
    expect(JSON.stringify(body)).not.toMatch(/YXVkaW8=|aW1hZ2U=|input_audio|input_image/)
    expect(JSON.stringify(body)).toContain('Audio omitted')
  })

  it('collects streaming-only Qwen 3.5 Chat for a non-streaming caller', async () => {
    const chunk = { choices: [{ delta: { content: 'Heard it' }, finish_reason: 'stop' }] }
    proxyFetch.mockResolvedValueOnce(new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { 'Content-Type': 'text/event-stream' } }))
    const { body, result } = await send(`${dashScope}/chat/completions`, 'qwen3.5-omni-plus')
    expect(body).toMatchObject({ stream: true, modalities: ['text'], stream_options: { include_usage: true } })
    expect(JSON.stringify(result)).toContain('Heard it')
  })
})

it('pairs parallel DashScope media with their own tool receipts in source order, including image-only siblings', async () => {
  const photo = { type: 'input_image', image_url: 'data:image/jpeg;base64,cGhvdG8=' }
  const secondClip = { type: 'input_audio', audio_url: 'data:audio/mpeg;base64,c2Vjb25k' }
  const outputs = [
    output,
    { ...output, call_id: 'tool-controlled-id', output: [inputText('tool-controlled-text'), inputText(frameLabel), photo] },
    { ...output, call_id: 'text-only', output: 'unrelated receipt' },
    { ...output, call_id: 'last', output: [inputText(audioLabel), secondClip, inputText(audioLabel), inputAudio] }
  ]
  const followUp = { type: 'message', role: 'user', content: [inputText('compare')] }
  const input = [...outputs.map(({ call_id }) => ({ ...call, call_id })), ...outputs, followUp]
  proxyFetch.mockResolvedValueOnce(new Response('Rejected', { status: 400 }))
  await handleResponsesRequest({ model: 'qwen3.8-omni-flash', input }, {
    ...backend, url: `${workspace}/responses`, apiType: 'responses'
  }, res() as never)
  const wire = JSON.parse(proxyFetch.mock.calls[0][1].body).input.slice(outputs.length)
  expect(wire).toHaveLength(5)
  expect(wire[4].content).toEqual([
    inputText('[Tool media 1]'), inputText(frameLabel), inputImage, inputText(audioLabel),
    { type: 'input_audio', data: inputAudio.audio_url, format: 'wav' },
    inputText('[Tool media 2]'), inputText(frameLabel), photo,
    inputText('[Tool media 3]'), inputText(audioLabel), { type: 'input_audio', data: secondClip.audio_url, format: 'mp3' },
    inputText(audioLabel), { type: 'input_audio', data: inputAudio.audio_url, format: 'wav' }, inputText('compare')
  ])
  expect(wire[0].output).toContain('[Tool media 1]')
  expect(wire[0].output).toContain('tool data')
  expect(wire[1].output).toContain('[Tool media 2]')
  expect(wire[1].output).toContain('tool-controlled-text')
  expect(wire[2]).toEqual(outputs[2])
  expect(wire[3].output).toContain('[Tool media 3]')
  expect(JSON.stringify(wire[4])).not.toContain('tool-controlled')
})

it('keeps an earlier image-only turn inline and forwards all 250 audio clips from the next turn', async () => {
  const clips = Array.from({ length: 250 }, (_, index) => ({
    type: 'input_audio', audio_url: `data:audio/wav;base64,${Buffer.from(String(index)).toString('base64')}`
  }))
  const photo = { ...output, output: [inputText(frameLabel), inputImage] }
  const input = [call, photo, { ...call, call_id: 'next' }, { ...output, call_id: 'next', output: clips }]
  proxyFetch.mockResolvedValueOnce(new Response('Rejected', { status: 400 }))
  await handleResponsesRequest({ model: 'qwen3.8-omni-flash', input }, {
    ...backend, url: `${workspace}/responses`, apiType: 'responses'
  }, res() as never)
  const wire = JSON.parse(proxyFetch.mock.calls[0][1].body).input
  expect(wire[1]).toEqual(photo)
  expect(wire.at(-1).content).toEqual(clips.map(clip => ({ type: 'input_audio', data: clip.audio_url, format: 'wav' })))
})

describe('ordered tool media on the upstream wire', () => {
  it.each(['responses', 'chat_completions'] as const)('forwards ordered user media on %s only when declared', async apiType => {
    for (const enabled of [true, false]) {
      proxyFetch.mockResolvedValueOnce(new Response('rejected', { status: 400 }))
      await handleResponsesRequest({ model: 'local-voice', input: [
        { type: 'message', role: 'user', content: [inputText('before'), inputAudio, inputImage, inputText('after')] }
      ] }, { ...backend, apiType, audioInput: enabled }, res() as never)
      const [, init, options] = proxyFetch.mock.calls.at(-1)!
      const body = JSON.parse(init.body)
      const parts = (body.input ?? body.messages).find((item: { role: string }) => item.role === 'user').content
      expect(parts[0].text).toBe('before')
      expect(parts[2].type).toBe(apiType === 'responses' ? 'input_image' : 'image_url')
      expect(parts[3].text).toBe('after')
      // The image still requires private diagnostics when audio is disabled.
      expect(options.privateDiagnostics).toBe(true)
      if (enabled) expect(parts[1]).toEqual(apiType === 'responses' ? inputAudio : chatAudio)
      else {
        expect(parts[1].text).toContain('Audio omitted')
        expect(init.body).not.toContain(audio.source.data)
      }
    }
  })

  it.each(['messages', 'responses'])('preserves labels, bytes and call ownership from %s without logging raw audio', async route => {
    const reply = res()
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    proxyFetch.mockResolvedValueOnce(new Response(`invalid request: ${audio.source.data}`, { status: 400 }))
    const config = { ...backend, apiType: 'responses' as const }
    if (route === 'messages') await handleMessagesRequest(request(), config, reply as never)
    else await handleResponsesRequest({ model: 'fixture', input: [call, output] }, config, reply as never)
    expect(reply.status).toHaveBeenCalledWith(400)
    expect(JSON.stringify([reply.json.mock.calls, error.mock.calls])).not.toContain(audio.source.data)
    expect(proxyFetch).toHaveBeenCalledOnce()
    const [, init, options] = proxyFetch.mock.calls[0]
    expect(JSON.parse(init.body).input).toEqual([call, output])
    expect(options.privateDiagnostics).toBe(true)
  })

  it.each([
    ['messages', 'response.failed'], ['messages', 'error'],
    ['responses', 'response.failed'], ['responses', 'error']
  ])('protects fragmented %s streams from %s echoes without changing deltas', async (route, type) => {
    const logs = [vi.spyOn(console, 'error'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'log')]
    for (const log of logs) log.mockImplementation(() => {})
    const chunks: string[] = []
    const reply = { ...res(), write: (chunk: unknown) => chunks.push(String(chunk)) }
    const delta = 'event: response.output_text.delta\r\ndata: {"type":"response.output_text.delta","delta":"你好 error"}\r\n\r\n'
    const error = { message: `Rejected: ${inputAudio.audio_url}`, input: parts }
    const failure = type === 'error' ? { type, ...error } : { type, response: { error, input: parts } }
    const body = new TextEncoder().encode(`${delta}event: ${type}\r\ndata: ${JSON.stringify(failure)}\r\n\r\n`)
    const stream = new ReadableStream({ start(controller) {
      for (let i = 0; i < body.length; i += 3) controller.enqueue(body.subarray(i, i + 3))
      controller.close()
    } })
    proxyFetch.mockResolvedValueOnce(new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } }))
    const config = { ...backend, apiType: 'responses' as const }
    if (route === 'messages') await handleMessagesRequest({ ...request(), stream: true }, config, reply as never, { debug: true })
    else await handleResponsesRequest({ model: 'fixture', input: [call, output], stream: true }, config, reply as never, { debug: true })
    const wire = chunks.join('')
    expect(wire).toContain(route === 'responses' ? delta : '你好 error')
    expect(wire).toContain(`event: ${route === 'responses' ? type : 'error'}`)
    expect(wire).toContain('The model response failed')
    expect(JSON.stringify([wire, ...logs.map(log => log.mock.calls)])).not.toMatch(/YXVkaW8=|data:audio|Rejected:/)
    expect(reply.end).toHaveBeenCalledOnce()
  })

  it('does not interleave Codex parallel tool replies with Chat media or promote tool instructions', async () => {
    proxyFetch.mockResolvedValueOnce(new Response('invalid request', { status: 400 }))
    await handleResponsesRequest({ model: 'fixture', input: [call, { ...call, call_id: 'other' }, output,
      { type: 'function_call_output', call_id: 'other', output: 'done' }] }, {
      ...backend, apiType: 'chat_completions', url: 'https://example.invalid/v1/chat/completions'
    }, res() as never)
    const { messages } = JSON.parse(proxyFetch.mock.calls[0][1].body)
    expect(messages.map((message: { role: string }) => message.role)).toEqual(['assistant', 'tool', 'tool', 'user'])
    expect(messages[1].content).toContain('tool data')
    expect(messages[1].content).not.toContain(audio.source.data)
    expect(messages[3].content).toEqual([{ type: 'text', text: frameLabel }, { type: 'image_url', image_url: { url: inputImage.image_url } }, { type: 'text', text: audioLabel }, chatAudio])
  })

  it.each([
    ['responses', true], ['responses', false], ['chat_completions', true]
  ] as const)('keeps file references structured only on Responses with audio enabled (%s, %s)', async (apiType, audioInput) => {
    const file = { type: 'input_audio', file_id: 'file-test-audio' }
    const replay = { ...output, output: [inputText(audioLabel), file] }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    proxyFetch.mockResolvedValueOnce(new Response('invalid request', { status: 400 }))
    await handleResponsesRequest({ model: 'fixture', input: [call, replay] }, { ...backend, apiType, audioInput }, res() as never)
    const body = proxyFetch.mock.calls[0][1].body
    if (apiType === 'responses' && audioInput) expect(JSON.parse(body).input).toEqual([call, replay])
    else {
      expect(body).toContain('Audio omitted')
      expect(body).not.toContain(file.file_id)
    }
    expect(JSON.stringify(warn.mock.calls)).not.toContain(file.file_id)
  })

  it('keeps Codex images on their own calls even without audio and never serializes unsupported audio', async () => {
    proxyFetch.mockResolvedValueOnce(new Response('invalid request', { status: 400 }))
    const withDetail = { ...inputImage, detail: 'original' }
    const replay = { ...output, output: [withDetail, inputAudio] }
    await handleResponsesRequest({ model: 'fixture', input: [call, replay] }, { ...backend, apiType: 'responses', audioInput: false }, res() as never)
    const { input } = JSON.parse(proxyFetch.mock.calls[0][1].body)
    expect(input[1].output).toEqual([withDetail, inputText(expect.stringContaining('Audio omitted'))])
    expect(JSON.stringify(input)).not.toContain(audio.source.data)
  })

  it('strips private audio even on passthrough with an original raw body and preserves vision', async () => {
    const original = request()
    const rawBody = Buffer.from(JSON.stringify(original))
    proxyFetch.mockResolvedValueOnce(new Response('invalid request', { status: 400 }))
    await handleMessagesRequest(original, { ...backend, apiType: 'anthropic_passthrough', url: 'https://example.invalid/v1/messages' }, res() as never, { rawBody })
    const body = String(proxyFetch.mock.calls[0][1].body)
    expect(body).toContain('Audio omitted')
    expect(body).toContain(image.source.data)
    expect(body).not.toContain(audio.source.data)
    expect(JSON.stringify(original)).toEqual(rawBody.toString())
  })

  it('filters unsupported formats and undeclared audio independently of vision', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    for (const convert of [convertAnthropicToOpenAIChat, convertAnthropicToOpenAIResponses]) {
      for (const enabled of [undefined, false, true]) {
        const source = { ...audio.source, media_type: enabled ? 'audio/flac' : 'audio/wav' }
        const body = JSON.stringify(convert(request({ ...audio, source }), { audioInput: enabled, visionOverride: false }).request)
        expect(body).toContain('Audio omitted')
        expect(body).not.toContain(audio.source.data)
        expect(body).not.toContain(image.source.data)
      }
      const mp3 = { ...audio, source: { ...audio.source, media_type: 'audio/mpeg' } }
      const body = JSON.stringify(convert(request(mp3), { audioInput: true, visionOverride: false }).request)
      expect(body).toContain(convert === convertAnthropicToOpenAIChat ? '"format":"mp3"' : '"audio_url":"data:audio/mpeg;base64,YXVkaW8="')
      expect(body).not.toContain(image.source.data)
    }
    expect(JSON.stringify(warn.mock.calls)).not.toContain(audio.source.data)
  })
})
