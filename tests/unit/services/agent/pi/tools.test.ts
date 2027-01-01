import { createServer } from 'node:http'
import { describe, it, expect, vi } from 'vitest'
import { PiTools } from '../../../../../src/main/services/agent/pi/tools'
import { createSdkMcpServer, tool } from '../../../../../src/main/services/agent/mcp/sdk-server'

vi.mock('../../../../../src/main/services/proxy-fetch', () => ({ proxyFetch: fetch }))

describe('Pi host tools', () => {
  it('does not accept new work it cannot start, but preserves contact with existing members', async () => {
    const handler = vi.fn(async () => 'ok')
    const team = createSdkMcpServer({ name: 'halo-team', tools: ['spawn_agent', 'team_send']
      .map(name => tool(name, name, {}, handler)) })
    const session = new PiTools()
    await session.prepare({ mcpServers: { 'halo-team': team } })
    expect(session.descriptors.map(tool => tool.name)).toEqual(['mcp__halo-team__team_send'])
    const result = await session.call(JSON.stringify({ name: 'mcp__halo-team__spawn_agent', input: {} }))
    expect(JSON.parse(result).isError).toBe(true)
    expect(handler).not.toHaveBeenCalled()
    await session.close()
  })

  it('keeps colliding names distinct when a sibling is disabled', async () => {
    const names = ['record.lookup', 'record_lookup', 'record_lookup_2']
    const fixture = createSdkMcpServer({ name: 'fixture', tools: names.map(name => tool(name, name, {}, async () => name)) })
    for (const disabled of [[], ['record_lookup'], ['record.lookup']]) {
      const session = new PiTools()
      await session.prepare({ mcpServers: { fixture }, disabledMcpTools: { fixture: disabled } })
      expect(session.descriptors).toHaveLength(3 - disabled.length)
      for (const descriptor of session.descriptors) {
        const result = await session.call(JSON.stringify({ name: descriptor.name, input: {} }))
        expect(JSON.parse(result).content[0].text).toBe(descriptor.description)
        expect(disabled).not.toContain(descriptor.description)
        if (descriptor.description === 'record.lookup') expect(descriptor.name).toBe('mcp__fixture__record_lookup_3')
      }
      await session.close()
    }
  })

  it('cancels an SSE handshake that never advertises an endpoint', async () => {
    const abortController = new AbortController()
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.write(': connected\n\n', () => abortController.abort())
    })
    const session = new PiTools()
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    try {
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('No fixture address')
      const mcpServers = { stalled: { type: 'sse', url: `http://127.0.0.1:${address.port}/sse` } }
      await expect(session.prepare({ mcpServers, abortController })).rejects.toMatchObject({ name: 'AbortError' })
    } finally {
      await session.close()
      server.closeAllConnections()
      server.close()
    }
  })
})
