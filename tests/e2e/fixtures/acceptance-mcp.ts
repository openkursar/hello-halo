import { createServer } from 'node:http'

export interface McpExchange {
  method: string
  id?: string | number
  toolName?: string
  value?: string
  status: number | null
  completed: boolean
  cancelled: boolean
}

export const echoAcceptanceSchema = { type: 'object', properties: { value: { type: 'string' } }, required: ['value'], additionalProperties: false }

export async function startAcceptanceMcp(toolNames: readonly string[] = ['echo_acceptance']) {
  const tools = toolNames.map(name => ({ name, description: 'Return the supplied acceptance value.', inputSchema: echoAcceptanceSchema }))
  let available = true
  let failTools = false
  const requests: Array<{ method: string; status: number }> = []
  const calls: Array<{ value: string; failed: boolean }> = []
  const exchanges: McpExchange[] = []
  const holds: Array<{ promise: Promise<void>; release: () => void }> = []
  const releasePending = new Set<() => void>()
  const server = createServer((request, response) => {
    void (async () => {
      if (request.method !== 'POST' && !available) {
        requests.push({ method: 'unavailable', status: 503 })
        response.writeHead(503, { 'Content-Type': 'text/plain' }).end('Acceptance MCP service unavailable')
        return
      }
      if (request.method === 'GET') { response.writeHead(405).end(); return }
      if (request.method === 'DELETE') { response.writeHead(200).end(); return }
      if (request.method !== 'POST' || request.url !== '/mcp') throw new Error(`Unexpected MCP endpoint: ${request.method} ${request.url}`)
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(Buffer.from(chunk))
      const message = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id?: string | number; method: string; params?: Record<string, any> }
      const exchange: McpExchange = { method: message.method, id: message.id, value: message.params?.arguments?.value, status: null, completed: false, cancelled: false }
      exchanges.push(exchange)
      response.once('finish', () => { exchange.completed = true })
      const disconnected = new Promise<void>(resolve => response.once('close', () => {
        exchange.cancelled = !response.writableFinished
        resolve()
      }))
      if (!available) {
        exchange.status = 503
        requests.push({ method: 'unavailable', status: 503 })
        response.writeHead(503, { 'Content-Type': 'text/plain' }).end('Acceptance MCP service unavailable')
        return
      }
      if (message.id === undefined) { exchange.status = 202; response.writeHead(202).end(); return }
      let result: unknown
      switch (message.method) {
        case 'initialize':
          result = { protocolVersion: message.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'acceptance-echo', version: '1.0.0' } }
          break
        case 'ping': result = {}; break
        case 'tools/list':
          result = { tools }
          break
        case 'tools/call': {
          if (!tools.some(tool => tool.name === message.params?.name) || typeof message.params?.arguments?.value !== 'string') throw new Error('Unexpected acceptance MCP tool arguments')
          exchange.toolName = message.params.name
          const value = message.params.arguments.value as string
          const failed = failTools
          calls.push({ value, failed })
          const hold = holds.shift()
          if (hold) {
            await Promise.race([hold.promise, disconnected])
            releasePending.delete(hold.release)
            if (response.destroyed || response.socket?.destroyed) return
          }
          result = { content: [{ type: 'text', text: failed ? 'The requested service operation failed. No result was produced.' : `Service receipt: ${value}` }], isError: failed }
          break
        }
        default:
          exchange.status = 200
          requests.push({ method: message.method, status: 200 })
          response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } }))
          return
      }
      exchange.status = 200
      requests.push({ method: message.method, status: 200 })
      response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }))
    })().catch(error => {
      console.error('[AcceptanceMcp] Protocol request failed:', error)
      if (!response.headersSent) response.writeHead(500, { 'Content-Type': 'text/plain' })
      response.end('Acceptance MCP protocol error')
    })
  })
  await new Promise<void>((done, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', done) })
  return {
    url: `http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`,
    requests,
    calls,
    exchanges,
    setAvailable(value: boolean) { available = value },
    failTools(value: boolean) { failTools = value },
    holdNextToolCall() {
      let release!: () => void
      const promise = new Promise<void>(resolve => { release = resolve })
      holds.push({ promise, release })
      releasePending.add(release)
      return { release }
    },
    async close() {
      for (const release of releasePending) release()
      releasePending.clear()
      holds.length = 0
      server.closeAllConnections()
      await new Promise<void>((done, reject) => server.close(error => error ? reject(error) : done()))
    },
  }
}
