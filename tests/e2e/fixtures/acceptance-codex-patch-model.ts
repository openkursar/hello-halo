import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'

function responseText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter(part => ['input_text', 'output_text', 'text'].includes(part?.type) && typeof part.text === 'string')
    .map(part => part.text).join('\n')
}

interface PatchRequest {
  model: string
  prompt: string
  tools: string[]
  results: Array<{ id: string; text: string }>
}

interface ResponsesRequest {
  stream?: boolean
  model?: string
  input?: Array<{ role?: string; content?: unknown; type?: string; call_id?: unknown; output?: unknown }>
  tools?: Array<{ name?: unknown; function?: { name?: unknown } }>
}

type PatchReply = { text: string } | { callId: string; patch: string }

export async function startCodexPatchModel() {
  const exchanges: Array<{ request: PatchRequest; reply: PatchReply; completed: boolean }> = []
  const errors: string[] = []
  let script: (request: PatchRequest) => PatchReply = () => { throw new Error('No Codex patch model script registered') }
  const server = createServer((request, response) => {
    void serve(request, response).catch(error => {
      errors.push(String(error))
      if (!response.headersSent) response.writeHead(500)
      response.end()
    })
  })

  async function serve(request: IncomingMessage, response: ServerResponse) {
    if (request.method !== 'POST' || request.url !== '/v1/responses') throw new Error('Expected a scripted POST /v1/responses')
    let size = 0
    const chunks: Buffer[] = []
    for await (const chunk of request) {
      if ((size += chunk.length) > 4 * 1024 * 1024) throw new Error('Codex patch fixture request exceeds 4 MiB')
      chunks.push(chunk)
    }
    const body: ResponsesRequest | null = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (body?.stream !== true || !Array.isArray(body.input) || !Array.isArray(body.tools) || typeof body.model !== 'string') throw new Error('Expected a streaming Responses request')
    const upstream: PatchRequest = {
      model: body.model,
      prompt: body.input.filter(item => item.role === 'user').map(item => responseText(item.content)).join('\n'),
      tools: body.tools.map(tool => tool.name ?? tool.function?.name).filter((name): name is string => typeof name === 'string'),
      results: body.input.flatMap(item => (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') && typeof item.call_id === 'string'
        ? [{ id: item.call_id, text: responseText(item.output) }] : []),
    }
    const reply = script(upstream)
    const exchange = { request: upstream, reply, completed: false }
    exchanges.push(exchange)
    const index = exchanges.length
    const usage = { input_tokens: 100, output_tokens: 20, total_tokens: 120 }
    const summary = { id: `resp_patch_${index}`, object: 'response', model: upstream.model, created_at: 1 }
    const item = 'patch' in reply
      ? { type: 'custom_tool_call', id: `ctc_patch_${index}`, call_id: reply.callId, name: 'apply_patch', input: reply.patch, status: 'completed' }
      : { type: 'message', id: `msg_patch_${index}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: reply.text, annotations: [] }] }
    response.setHeader('Content-Type', 'text/event-stream')
    let sequence = 0
    const send = (type: string, payload: object) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: ++sequence, ...payload })}\n\n`)
    send('response.created', { response: { ...summary, status: 'in_progress', output: [] } })
    send('response.output_item.added', { output_index: 0, item: 'patch' in reply ? { ...item, input: '', status: 'in_progress' } : item })
    if ('patch' in reply) {
      send('response.custom_tool_call_input.delta', { item_id: item.id, output_index: 0, delta: reply.patch })
    }
    send('response.output_item.done', { output_index: 0, item })
    send('response.completed', { response: { ...summary, status: 'completed', output: [item], usage } })
    exchange.completed = true
    response.end()
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  return {
    url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    exchanges,
    errors,
    respond(next: typeof script) { script = next },
    async close() {
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    },
  }
}
