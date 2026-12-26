/**
 * Unit test: the localhost MCP bridge that carries Halo's in-process tools
 * across a process boundary.
 *
 * Every engine that runs in a child process reaches Halo's built-in tools —
 * AI Browser, memory, web search, the Apps surface — only through this bridge.
 * A regression here does not degrade a feature, it removes the entire built-in
 * tool set from that engine with no error at the call site: the model simply
 * never sees the tools.
 *
 * The assertions therefore drive a real MCP client over real HTTP rather than
 * calling the instance directly, because what has to hold is the wire contract,
 * not the delegation.
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SdkMcpBridge } from '../../../../../src/main/services/agent/mcp/sdk-bridge'
import { createSdkMcpServer } from '../../../../../src/main/services/agent/mcp/sdk-server'
import type { SdkMcpServerInstance } from '../../../../../src/main/services/agent/mcp/types'

const bridges: SdkMcpBridge[] = []
const clients: Client[] = []

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  try {
    await Promise.all(clients.splice(0).map(client => client.close()))
  } finally {
    await Promise.all(bridges.splice(0).map(bridge => bridge.close()))
  }
})

function stubInstance(overrides: Partial<SdkMcpServerInstance> = {}): SdkMcpServerInstance {
  return {
    name: 'stub',
    version: '1.0.0',
    listTools: () => [
      {
        name: 'echo',
        description: 'Echo the input back',
        inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
      },
    ],
    callTool: async (_name, args) => ({ content: [{ type: 'text', text: String(args.text) }] }),
    ...overrides,
  }
}

async function connect(bridge: SdkMcpBridge, url: string): Promise<Client> {
  const client = new Client({ name: 'test', version: '1.0.0' })
  await client.connect(new StreamableHTTPClientTransport(new URL(url)))
  clients.push(client)
  return client
}

async function start(servers: Record<string, SdkMcpServerInstance>): Promise<Record<string, string>> {
  const bridge = new SdkMcpBridge(servers)
  bridges.push(bridge)
  return bridge.start()
}

describe('SdkMcpBridge', () => {
  it('publishes factory service metadata in the MCP initialization handshake', async () => {
    const server = createSdkMcpServer({
      name: 'internal-memory',
      version: '2.0.0',
      description: 'Read and update session memory',
      instructions: 'Read existing facts before storing a new fact.\nKeep facts concise.',
    })
    const urls = await start({ memory: server.instance })
    const client = await connect(bridges[0], urls.memory)

    expect(client.getServerVersion()).toEqual({
      name: 'memory',
      version: '2.0.0',
      description: server.description,
    })
    expect(client.getInstructions()).toBe(server.instructions)
    expect(await client.listTools()).toEqual({ tools: [] })
  })

  it('initializes legacy instances without metadata using the existing version fallback', async () => {
    const urls = await start({ memory: stubInstance({ version: undefined }) })
    const client = await connect(bridges[0], urls.memory)

    expect(client.getServerVersion()).toEqual({ name: 'memory', version: '1.0.0' })
    expect(client.getInstructions()).toBeUndefined()
    expect((await client.listTools()).tools.map(tool => tool.name)).toEqual(['echo'])
    expect((await client.callTool({ name: 'echo', arguments: { text: 'legacy' } })).content)
      .toEqual([{ type: 'text', text: 'legacy' }])
  })

  it('supports the standalone SDK HTTP client and releases its protocol session on close', async () => {
    const { McpClient, HttpTransport } = await import('@hello-halo/agent-sdk')
    const urls = await start({ team: stubInstance() })
    const transport = new HttpTransport({ url: urls.team })
    const client = new McpClient(transport, 'team')
    try {
      await transport.connect()
      await client.initialize()
      expect(await client.callTool('echo', { text: 'from SDK' })).toMatchObject({ content: [{ text: 'from SDK' }] })
      expect(bridges[0].diagnostics().sessions).toBe(1)
    } finally { client.close(); await client.whenClosed() }
    expect(bridges[0].diagnostics().sessions).toBe(0)
  })

  it('serves each server on its own loopback URL', async () => {
    const urls = await start({ memory: stubInstance(), 'web-search': stubInstance() })

    expect(Object.keys(urls).sort()).toEqual(['memory', 'web-search'])
    for (const url of Object.values(urls)) {
      expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp\//)
    }
  })

  it('publishes the instance tool list over the wire', async () => {
    const urls = await start({ memory: stubInstance() })
    const client = await connect(bridges[0], urls.memory)

    const { tools } = await client.listTools()

    expect(tools.map((tool) => tool.name)).toEqual(['echo'])
    expect(tools[0].inputSchema).toEqual({
      type: 'object',
      properties: { text: { type: 'string' } },
    })
  })

  it('routes a call to the instance that owns the name', async () => {
    const memory = vi.fn(async () => ({ content: [{ type: 'text', text: 'from memory' }] }))
    const search = vi.fn(async () => ({ content: [{ type: 'text', text: 'from search' }] }))
    const urls = await start({
      memory: stubInstance({ callTool: memory }),
      'web-search': stubInstance({ callTool: search }),
    })

    const client = await connect(bridges[0], urls['web-search'])
    const result = await client.callTool({ name: 'echo', arguments: { text: 'hi' } })

    expect(search).toHaveBeenCalledWith('echo', { text: 'hi' }, { signal: expect.any(AbortSignal) })
    expect(memory).not.toHaveBeenCalled()
    expect(result.content).toEqual([{ type: 'text', text: 'from search' }])
  })

  it('propagates cancellation across the HTTP bridge before a delayed tool can write', async () => {
    let entered!: () => void
    const started = new Promise<void>(resolve => { entered = resolve })
    let received: AbortSignal | undefined
    let changed = false
    let finish!: () => void
    const urls = await start({ team: stubInstance({
      async callTool(_name, _input, context) {
        received = context?.signal
        entered()
        await new Promise<void>(resolve => {
          finish = resolve
          received?.addEventListener('abort', () => resolve(), { once: true })
        })
        if (!received?.aborted) changed = true
        return { content: [{ type: 'text', text: 'settled' }] }
      },
    }) })
    const client = await connect(bridges[0], urls.team)
    const controller = new AbortController()
    const pending = client.callTool({ name: 'echo', arguments: {} }, undefined, { signal: controller.signal })
    const rejected = expect(pending).rejects.toThrow('cancel delayed tool')
    try {
      await started
      expect(received).toBeInstanceOf(AbortSignal)
      expect(received?.aborted).toBe(false)
      expect(bridges[0].diagnostics().activeCalls).toBe(1)
      controller.abort(new Error('cancel delayed tool'))
      await rejected
      await vi.waitFor(() => expect(received?.aborted).toBe(true))
      await vi.waitFor(() => expect(bridges[0].diagnostics().activeCalls).toBe(0))
      expect(changed).toBe(false)
    } finally { controller.abort(); finish?.() }
  })

  it('wraps a bare return value in MCP content instead of dropping it', async () => {
    // Halo's in-process tools predate this bridge and several return a plain
    // string or object. Passing one through unwrapped yields a result the
    // client rejects, which surfaces as a tool that always fails.
    const urls = await start({ memory: stubInstance({ callTool: async () => 'plain string' as any }) })
    const client = await connect(bridges[0], urls.memory)

    const result = await client.callTool({ name: 'echo', arguments: {} })

    expect(result.content).toEqual([{ type: 'text', text: 'plain string' }])
  })

  it('reports an undefined result as an error rather than an empty success', async () => {
    const urls = await start({ memory: stubInstance({ callTool: async () => undefined }) })
    const client = await connect(bridges[0], urls.memory)

    const result = await client.callTool({ name: 'echo', arguments: {} })

    expect(result.isError).toBe(true)
  })

  it('substitutes an open schema for a tool that declares none', async () => {
    // The MCP client rejects a tool whose inputSchema is not an object, and one
    // malformed tool would fail the whole listTools call for its server.
    const urls = await start({
      memory: stubInstance({
        listTools: () => [{ name: 'no-schema', description: 'x' }],
      }),
    })
    const client = await connect(bridges[0], urls.memory)

    const { tools } = await client.listTools()

    expect(tools[0].inputSchema.type).toBe('object')
  })

  it('answers an unknown server name with 404 rather than another server', async () => {
    const urls = await start({ memory: stubInstance() })
    const base = urls.memory.slice(0, urls.memory.lastIndexOf('/'))

    const response = await fetch(`${base}/not-installed`, { method: 'POST' })

    expect(response.status).toBe(404)
  })

  it('stops listening once closed', async () => {
    const urls = await start({ memory: stubInstance() })
    expect((await connect(bridges[0], urls.memory)).getServerVersion()?.name).toBe('memory')
    await bridges[0].close()
    expect(bridges[0].diagnostics()).toEqual({ sessions: 0, activeCalls: 0 })
    await expect(fetch(urls.memory, { method: 'POST' })).rejects.toMatchObject({ cause: { code: 'ECONNREFUSED' } })
  })

  it('is idempotent on start so a retried session does not leak a second listener', async () => {
    const bridge = new SdkMcpBridge({ memory: stubInstance() })
    bridges.push(bridge)

    expect(await bridge.start()).toEqual(await bridge.start())
  })
})

/**
 * An engine's MCP client dials after its runtime already answers as ready, so
 * a turn started at that moment goes out before the tools exist. This wait is
 * the only evidence Halo has that discovery happened; resolving it early is
 * indistinguishable from not having it, and the failure is silent — a first
 * turn missing every built-in tool.
 */
describe('SdkMcpBridge.whenDialled', () => {
  it('returns immediately when there is nothing to wait for', async () => {
    const bridge = new SdkMcpBridge({})
    bridges.push(bridge)
    await bridge.start()

    vi.useFakeTimers()
    await expect(bridge.whenDialled(50)).resolves.toBeUndefined()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('waits for the catalogue to be read, not merely for a connection', async () => {
    const urls = await start({ memory: stubInstance() })
    const client = new Client({ name: 'test', version: '1.0.0' })
    clients.push(client)

    let settled = false
    const dialled = bridges[0].whenDialled(5000).then(() => { settled = true })

    // Connecting performs the MCP handshake but reads no tools.
    await client.connect(new StreamableHTTPClientTransport(new URL(urls.memory)))
    expect(settled, 'settled on connection alone').toBe(false)

    expect((await client.listTools()).tools.map(tool => tool.name)).toEqual(['echo'])
    expect(settled, 'catalogue arrived but the wait still needs its timeout').toBe(true)
    await dialled
  })

  it('waits for every server, not just the first', async () => {
    const urls = await start({ memory: stubInstance(), 'web-search': stubInstance() })

    let settled = false
    const dialled = bridges[0].whenDialled(5000).then(() => { settled = true })

    const first = await connect(bridges[0], urls.memory)
    await first.listTools()
    expect(settled).toBe(false)
    await first.listTools()
    expect(settled, 'listing one server twice is not discovery of both').toBe(false)

    const second = await connect(bridges[0], urls['web-search'])
    expect(settled).toBe(false)
    await second.listTools()
    expect(settled).toBe(true)
    await dialled
  })

  it('gives up after the timeout rather than stranding the session', async () => {
    // A runtime that never dials must cost one bounded wait, not the session.
    await start({ memory: stubInstance() })

    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.useFakeTimers()
    const finished = vi.fn()
    const dialled = bridges[0].whenDialled(100).then(finished)
    await vi.advanceTimersByTimeAsync(99)
    expect(finished).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(finished).toHaveBeenCalledOnce()
    expect(warning).toHaveBeenCalledWith(expect.stringContaining('memory'))
    await dialled
  })
})
