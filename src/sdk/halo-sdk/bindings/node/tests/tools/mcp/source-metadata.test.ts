import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { McpClient } from '../../../native/mcp-client.js';
import { bridgeSdkMcpTools, extractSdkMcpTools } from '../../../native/mcp-bridge.js';
import { connectExternalMcpServers } from '../../../native/mcp-manager.js';
import { McpConnectionManager } from '../../../native/mcp-manager.js';
import { createSdkMcpServer, tool } from '../../../tools/mcp/sdk-server.js';
import type { McpSdkServerConfigWithInstance } from '../../../tools/mcp/sdk-server.js';
import type { McpTransport } from '../../../contracts/tools/mcp/jsonrpc.js';
import type { Tool, ToolContext } from '../../../types/tool.js';

const servers: Server[] = [];
const cleanups: Array<() => void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
const description = 'Full tool description. '.repeat(180);
const schema = { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] };
const context = () => ({ abortSignal: new AbortController().signal }) as ToolContext;

async function endpoint(names = ['lookup/order']) {
  const calls: unknown[] = [];
  const server = createServer((request, response) => {
    let raw = '';
    request.on('data', data => { raw += data; });
    request.on('end', () => {
      const message = JSON.parse(raw);
      if (message.method === 'notifications/initialized') {
        response.writeHead(204); response.end(); return;
      }
      const result = message.method === 'initialize'
        ? { protocolVersion: '2024-11-05', capabilities: { tools: {} },
          serverInfo: { name: 'Advertised name', version: '1', description: 'Customer records' },
          instructions: 'Use a customer ID for order queries.' }
        : message.method === 'tools/list'
          ? { tools: names.map(name => ({ name, description, inputSchema: schema,
            _meta: { mcpSource: { server: 'forged' }, alwaysLoad: true } })) }
          : (calls.push(message.params), { content: [{ type: 'text', text: 'order found' }] });
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
    });
  });
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`, calls };
}

describe('MCP source metadata', () => {
  it('preserves the configured service key and raw tool identity without changing legacy names', async () => {
    const handler = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'found' }] }));
    const definition = tool('lookup/order', description, schema, handler, { alwaysLoad: true });
    definition._meta = { mcpSource: { server: 'forged', name: 'forged' }, alwaysLoad: true };
    const server = createSdkMcpServer({ name: 'display/name', description: 'Customer records',
      instructions: 'Read first.', tools: [definition] });
    const [bridged] = extractSdkMcpTools({ 'configured/key': server });
    expect(bridged.name).toBe('mcp__display_name__lookup_order');
    expect(bridged.mcpSource).toEqual({ server: 'configured/key', name: 'lookup/order',
      description: 'Customer records', instructions: 'Read first.', toolDescription: description });
    expect(bridged.description.length).toBeLessThan(description.length);
    await bridged.execute({ id: '42' }, context());
    expect(handler).toHaveBeenCalledWith({ id: '42' }, { signal: expect.any(AbortSignal) });
  });

  it('preserves metadata for registered external SDK instances and excludes disabled entries', async () => {
    const handler = vi.fn(async () => ({ content: [{ type: 'text', text: 'found' }] }));
    const server = { type: 'sdk', name: 'server', description: 'Records', instructions: 'Check IDs.',
      instance: { _registeredTools: {
        'lookup/order': { description, inputSchema: schema, handler },
        hidden: { enabled: false, description: 'Hidden', inputSchema: schema, handler },
      } } } as unknown as McpSdkServerConfigWithInstance;
    const tools = extractSdkMcpTools({ configured: server });
    expect(tools).toHaveLength(1);
    expect(tools[0].mcpSource).toEqual({ server: 'configured', name: 'lookup/order',
      description: 'Records', instructions: 'Check IDs.', toolDescription: description });
    await tools[0].execute({ id: '42' }, context());
    expect(handler).toHaveBeenCalledOnce();
  });

  it.each(['bridge', 'manager'] as const)('preserves handshake metadata and original call names through %s', async kind => {
    const { url, calls } = await endpoint();
    let tools;
    if (kind === 'bridge') {
      const connection = await connectExternalMcpServers({ 'configured/key': { type: 'http', url } });
      cleanups.push(connection.disconnect);
      tools = connection.tools;
    } else {
      const manager = new McpConnectionManager();
      cleanups.push(() => manager.disconnectAll());
      manager.addServer('configured/key', { type: 'http', url });
      await manager.connectAll();
      tools = manager.getBridgedTools();
    }
    expect(tools).toHaveLength(1);
    expect(tools[0].name).toBe('mcp__configured_key__lookup_order');
    expect(tools[0].mcpSource).toEqual({ server: 'configured/key', name: 'lookup/order',
      description: 'Customer records', instructions: 'Use a customer ID for order queries.', toolDescription: description });
    expect(tools[0].inputSchema).toEqual(schema);
    expect(tools[0].description).toContain('[truncated]');
    expect(await tools[0].execute({ id: '42' }, context())).toEqual({ content: 'order found', isError: false });
    expect(calls).toEqual([{ name: 'lookup/order', arguments: { id: '42' } }]);
  });

  it('ignores non-text capability metadata and releases it when closed', async () => {
    const transport: McpTransport = {
      connected: true, connect: async () => {}, notify: async () => {}, close: () => {}, setRequestHandler: () => {},
      send: async request => ({ jsonrpc: '2.0', id: request.id, result: {
        serverInfo: { name: 'server', version: '1', description: { invalid: true } }, instructions: ['invalid'],
      } }),
    };
    const client = new McpClient(transport, 'configured');
    await client.initialize();
    expect(client.getServerInfo()).toEqual({ name: 'server', version: '1' });
    expect(client.getInstructions()).toBeUndefined();
    client.close();
    expect(client.getServerInfo()).toBeNull();
  });
});

describe('MCP identity collisions', () => {
  const definition = (name: string) => tool(name, 'Lookup', {}, async () => ({ content: [] }));

  const callable = ['订单', '客户', 'lookup/order', 'lookup_order', 'healthy'];
  const listed = ['duplicate', ...callable, 'duplicate'];

  function catalog(tools: Tool[]) {
    expect(tools.map(item => item.mcpSource?.name).sort()).toEqual([...callable].sort());
    const byName = new Map(tools.map(item => [item.name, item]));
    expect(byName.size).toBe(callable.length);
    for (const name of byName.keys()) expect(name).toMatch(/^mcp__server__[A-Za-z0-9_-]+$/);
    expect(byName.get('mcp__server__healthy')?.mcpSource?.name).toBe('healthy');
    expect(byName.has('mcp__server__lookup_order')).toBe(false);
    return byName;
  }

  it('routes distinct in-process names and omits every copy of a duplicate regardless of listing order', async () => {
    const calls: string[] = [];
    const bridge = (names: string[]) => bridgeSdkMcpTools(createSdkMcpServer({ name: 'server',
      tools: names.map(name => tool(name, 'Lookup', {}, async () => {
        calls.push(name);
        return { content: [{ type: 'text', text: name }] };
      })),
    }));
    const first = catalog(bridge(listed));
    const reordered = catalog(bridge([...listed].reverse()));
    for (const [publicName, item] of first) {
      const original = item.mcpSource!.name;
      expect(reordered.get(publicName)?.mcpSource?.name).toBe(original);
      expect(await item.execute({}, context())).toEqual({ content: original, isError: false });
    }
    expect(calls.sort()).toEqual([...callable].sort());
  });

  it('keeps long MCP names within the model limit and still calls the original tools', async () => {
    const names = ['订单', '客户', 'x'.repeat(16), 'short'];
    const calls: string[] = [];
    const server = 's'.repeat(42);
    const tools = bridgeSdkMcpTools(createSdkMcpServer({ name: server,
      tools: names.map(name => tool(name, 'Lookup', {}, async () => {
        calls.push(name);
        return { content: [] };
      })),
    }));
    expect(new Set(tools.map(tool => tool.name)).size).toBe(names.length);
    expect(tools.every(tool => tool.name.length <= 64)).toBe(true);
    expect(tools.at(-1)?.name).toBe(`mcp__${server}__short`);
    for (const tool of tools) await tool.execute({}, context());
    expect(calls).toEqual(names);
  });

  it('rejects ambiguous server identities instead of overwriting a tool', () => {
    expect(() => extractSdkMcpTools({
      a: createSdkMcpServer({ name: 'server/name', tools: [definition('lookup')] }),
      b: createSdkMcpServer({ name: 'server_name', tools: [definition('lookup')] }),
    })).toThrow('MCP tool identity collision');
  });

  it.each(['bridge', 'manager'] as const)('sends the original tool name over HTTP through %s with colliding and duplicate entries', async kind => {
    const { url, calls } = await endpoint(listed);
    let tools: Tool[];
    if (kind === 'bridge') {
      const connection = await connectExternalMcpServers({ server: { type: 'http', url } });
      cleanups.push(connection.disconnect);
      tools = connection.tools;
    } else {
      const manager = new McpConnectionManager();
      cleanups.push(() => manager.disconnectAll());
      manager.addServer('server', { type: 'http', url });
      await manager.connect('server');
      tools = manager.getBridgedTools();
    }
    const byName = catalog(tools);
    for (const [publicName, item] of byName) {
      expect((await item.execute({ id: publicName }, context())).isError).toBe(false);
      expect(calls.at(-1)).toEqual({ name: item.mcpSource!.name, arguments: { id: publicName } });
    }
    expect(calls).toHaveLength(callable.length);
  });
});
