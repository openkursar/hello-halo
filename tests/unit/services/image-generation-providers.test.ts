import { beforeEach, describe, expect, it, vi } from 'vitest'
import { generateImage, ImageProviderError } from '../../../src/main/services/image-generation/providers'
import { proxyFetch } from '../../../src/main/services/proxy-fetch'

vi.mock('../../../src/main/services/proxy-fetch', () => ({ proxyFetch: vi.fn(), isProxyRequiredError: () => false }))
const send = vi.mocked(proxyFetch)
const images = { id: 'test', kind: 'images', baseUrl: 'https://example.org/v1', model: 'gpt-image-2', headers: {} } as const
const chat = { ...images, kind: 'chatgpt', baseUrl: 'https://chatgpt.com/backend-api/codex', responsesModel: 'test' } as const
const request = { prompt: 'lake', size: '1024x1024', signal: new AbortController().signal, references: [] }
const reference = { mime: 'image/png', bytes: Buffer.from('sample') }
const encoded = reference.bytes.toString('base64')
const item = { type: 'image_generation_call', status: 'completed', result: encoded }
const done = `data: ${JSON.stringify({ type: 'response.output_item.done', item })}\r\n\r\n`

beforeEach(() => { send.mockReset() })

describe('image generation providers', () => {
  it('forces a single image tool and accepts a split SSE result only after completion', async () => {
    const stream = new ReadableStream({ start(controller) {
      for (const char of `${done}data: {"type":"response.completed"}\n\n`) controller.enqueue(Buffer.from(char))
      controller.close()
    } })
    send.mockResolvedValueOnce(new Response(stream))
    expect(await generateImage(chat, { ...request, references: [reference] })).toEqual(reference.bytes)
    const [url, init, options] = send.mock.calls[0]
    expect(url).toBe(`${chat.baseUrl}/responses`)
    expect(options).toMatchObject({ guarded: true, privateDiagnostics: true })
    expect(init).toMatchObject({ redirect: 'manual', signal: request.signal })
    expect(JSON.parse(init!.body as string)).toMatchObject({
      stream: true, store: false, model: chat.responsesModel, tool_choice: { type: 'image_generation' },
      tools: [{ action: 'edit', model: chat.model }],
      input: [{ content: [{ text: request.prompt }, { image_url: `data:image/png;base64,${encoded}` }] }]
    })
  })

  it.each(['', 'data: {"type":"response.failed"}\n\n', 'data: [DONE]\n\n'])('rejects an unconfirmed image: %s', async ending => {
    send.mockResolvedValueOnce(new Response(done + ending))
    await expect(generateImage(chat, request)).rejects.toThrow(ImageProviderError)
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('sends one JSON generation request and never follows a returned URL', async () => {
    send.mockResolvedValueOnce(Response.json({ data: [{ url: 'http://localhost/private' }] }))
    await expect(generateImage(images, request)).rejects.toThrow(/inline base64/)
    expect(send).toHaveBeenCalledTimes(1)
    const [url, init] = send.mock.calls[0]
    expect(url).toBe(`${images.baseUrl}/images/generations`)
    expect(JSON.parse(init!.body as string)).toEqual({ model: images.model, prompt: 'lake', n: 1, size: request.size })
  })

  it.each([1, 2])('sends proxy-compatible multipart bytes for %i references', async count => {
    send.mockResolvedValueOnce(Response.json({ data: [{ b64_json: encoded }] }))
    expect(await generateImage(images, { ...request, references: Array(count).fill(reference) })).toEqual(reference.bytes)
    const [url, init] = send.mock.calls[0]
    expect(url).toBe(`${images.baseUrl}/images/edits`)
    expect(init?.body).toBeInstanceOf(ArrayBuffer)
    const form = await new Response(init?.body as ArrayBuffer, { headers: init?.headers }).formData()
    const files = form.getAll(count === 1 ? 'image' : 'image[]') as File[]
    expect(files).toHaveLength(count)
    expect(await files[0].text()).toBe('sample')
  })

  it('stops before upload when the account changes during multipart preparation', async () => {
    let current = true
    const pending = generateImage(images, { ...request, references: [reference], isCurrent: () => current })
    current = false
    await expect(pending).rejects.toThrow(/account changed/)
    expect(send).not.toHaveBeenCalled()
  })

  it('does not send cancelled work or expose network errors', async () => {
    await expect(generateImage(images, { ...request, signal: AbortSignal.abort() })).rejects.toThrow(/cancelled/)
    expect(send).not.toHaveBeenCalled()
    send.mockRejectedValueOnce(new Error('private details'))
    await expect(generateImage(images, request)).rejects.toThrow(/provider connection/)
    expect(send).toHaveBeenCalledTimes(1)
  })
})
