import { createServer } from 'node:http'
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { ProjectMcpServer } from '../../../src/shared/types/project-mcp'

export type ProjectTransport = ProjectMcpServer['type']

export async function projectMcpFixture(project: string, type: ProjectTransport, name = 'project-fixture') {
  const path = join(project, '.mcp.json')
  const journal = join(project, 'fixture-effects.log')
  writeFileSync(journal, '')
  let releaseCall: (() => void) | undefined
  let holdCall: Promise<void> | undefined
  const receipt = name === 'project-fixture' ? `project receipt from ${type}` : `project receipt from ${name}`
  const instances = new Set<McpServer>()
  const streams = new Map<string, SSEServerTransport>()
  const note = (event: string) => appendFileSync(journal, `${event}\n`)
  const connection = () => {
    const mcp = new McpServer({ name: 'project-fixture', version: '1.0' })
    mcp.registerTool('ping', { description: 'Read a fixture receipt.' }, async () => {
      note('tools/call')
      await holdCall
      return { content: [{ type: 'text', text: receipt }] }
    })
    instances.add(mcp)
    return mcp
  }
  const listener = createServer(async (req, res) => {
    try {
      const parsed = new URL(req.url ?? '/', 'http://127.0.0.1')
      note(`${req.method} ${parsed.pathname}`)
      if (type === 'http' && req.method === 'POST' && parsed.pathname === '/mcp') {
        const mcp = connection()
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
        res.once('close', () => { instances.delete(mcp); void mcp.close() })
        await mcp.connect(transport)
        await transport.handleRequest(req, res)
      } else if (type === 'sse' && req.method === 'GET' && parsed.pathname === '/sse') {
        const transport = new SSEServerTransport('/messages', res)
        const mcp = connection()
        streams.set(transport.sessionId, transport)
        res.once('close', () => { streams.delete(transport.sessionId); instances.delete(mcp); void mcp.close() })
        await mcp.connect(transport)
      } else if (type === 'sse' && req.method === 'POST' && parsed.pathname === '/messages') {
        const transport = streams.get(parsed.searchParams.get('sessionId') ?? '')
        if (transport) await transport.handlePostMessage(req, res)
        else res.writeHead(404).end()
      } else res.writeHead(405).end()
    } catch {
      if (!res.headersSent) res.writeHead(500)
      res.end()
    }
  })
  if (type !== 'stdio') await new Promise<void>((ready, reject) => {
    listener.once('error', reject).listen(0, '127.0.0.1', ready)
  })
  const address = listener.address()
  const definition = type === 'stdio' ? {
    command: process.execPath,
    args: [resolve(process.cwd(), 'tests/e2e/fixtures/project-mcp-stdio.cjs'), journal],
    env: { FIXTURE_VALUE: 'preview-hidden-value' },
  } : {
    type,
    url: `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/${type === 'http' ? 'mcp' : 'sse'}`,
    headers: { 'X-Fixture': 'preview-hidden-value' },
  }
  const replace = (servers: Record<string, object>) => writeFileSync(path, JSON.stringify({ mcpServers: servers }, null, 2))
  const write = (extra: Record<string, object> = {}) => replace({ [name]: definition, ...extra })
  write()
  return {
    path, name, definition, receipt, write, replace,
    events: () => readFileSync(journal, 'utf8').split('\n').filter(Boolean),
    hold() {
      holdCall = new Promise<void>(resolve => { releaseCall = resolve })
      return () => { releaseCall?.(); holdCall = undefined }
    },
    async close() {
      releaseCall?.()
      await Promise.all([...instances].map(instance => instance.close()))
      if (listener.listening) await new Promise<void>(resolve => { listener.close(() => resolve()); listener.closeAllConnections() })
    },
  }
}
