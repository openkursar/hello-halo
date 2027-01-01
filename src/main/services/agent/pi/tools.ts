import { readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { buildTransport } from '../mcp/client-transport'
import { partitionMcpServers } from '../mcp/partition'
import { normalizeToolResult } from '../mcp/sdk-bridge'
import { mcpToolName, normalizeMcpName } from '../mcp/tool-name'
import type { SdkMcpToolDescriptor } from '../mcp/types'
import { readReadySessionSkills } from '../skill-availability'

type Inputs = Record<string, unknown>
type Handler = (input: Inputs, signal: AbortSignal) => Promise<unknown>

/** Pi can call the host over its existing RPC pipe. No loopback listener or MCP credentials in the child. */
export class PiTools {
  readonly descriptors: SdkMcpToolDescriptor[] = []
  readonly instructions: string[] = []
  readonly servers: { name: string; status: 'connected' | 'failed' }[] = []
  private readonly handlers = new Map<string, Handler>()
  private readonly clients = new Set<Client>()
  private calls = new AbortController()

  async prepare(options: Record<string, any>): Promise<void> {
    const { sdk, external, unusable } = partitionMcpServers(options.mcpServers)
    const signal = options.abortController?.signal as AbortSignal | undefined
    const denied = new Set<string>(options.disallowedTools)
    // A new collaborator inherits this engine and must be able to start an app session.
    denied.add('mcp__halo-team__spawn_agent')
    const pending: { server: string; descriptor: SdkMcpToolDescriptor; handler: Handler; base: string }[] = []
    const register = (server: string, descriptor: SdkMcpToolDescriptor, handler: Handler) => {
      pending.push({ server, descriptor, handler, base: mcpToolName(server, descriptor.name) })
    }
    const failed = (name: string) => {
      this.servers.push({ name, status: 'failed' })
      console.warn(`[Pi][mcp] Could not load tools from ${name}`)
    }
    for (const name of unusable) failed(name)
    for (const [name, instance] of Object.entries(sdk)) {
      for (const tool of instance.listTools()) {
        register(name, tool, (input, signal) => instance.callTool(tool.name, input, { signal }))
      }
      if (instance.instructions) this.instructions.push(`${name}: ${instance.instructions}`)
      this.servers.push({ name, status: 'connected' })
    }
    const skills = denied.has('Skill') ? [] : readReadySessionSkills(options)?.filter(skill => !skill.haloOnly) ?? []
    if (skills.length) {
      this.descriptors.push({ name: 'Skill', description: 'Load the full instructions for a listed skill before using it.\n' +
        skills.map(skill => `${skill.name}: ${skill.description}`).join('\n'),
        inputSchema: { type: 'object', properties: { skill: { type: 'string' }, args: { type: 'string' } }, required: ['skill'] } })
      this.handlers.set('Skill', async (input, signal) => {
        const skill = skills.find(item => item.name === input.skill)
        if (!skill) throw new Error('Skill not available')
        const body = await readFile(skill.source.path, { encoding: 'utf8', signal })
        return `Base directory: ${dirname(skill.source.path)}\n${body}${input.args ? `\nArguments: ${input.args}` : ''}`
      })
    }
    const connected = await Promise.all(Object.entries(external).map(async ([name, server]) => {
      const client = new Client({ name: 'halo-pi', version: '1.0.0' })
      this.clients.add(client)
      const deadline = AbortSignal.timeout(15_000)
      const connection = signal ? AbortSignal.any([signal, deadline]) : deadline
      // SSE start can remain pending after close when no endpoint event arrives.
      let cancel: () => void
      const cancelled = new Promise<never>((_, reject) => {
        cancel = () => reject(connection.reason)
        connection.addEventListener('abort', cancel, { once: true })
      })
      try {
        connection.throwIfAborted()
        await Promise.race([client.connect(buildTransport({ ...server, type: server.transport }), { signal: connection }), cancelled])
        const tools: SdkMcpToolDescriptor[] = []
        let cursor: string | undefined
        do {
          const page = await client.listTools({ cursor }, { signal: connection })
          tools.push(...page.tools)
          cursor = page.nextCursor
        } while (cursor)
        return { client, name, tools }
      } catch {
        void client.close().catch(() => console.warn(`[Pi][mcp] Could not close ${name}`))
        this.clients.delete(client)
        failed(name)
      } finally { connection.removeEventListener('abort', cancel!) }
    }))
    signal?.throwIfAborted()
    for (const entry of connected) {
      if (!entry) continue
      const { client, name, tools } = entry
      for (const tool of tools) {
        register(name, tool, (input, signal) => client.callTool({ name: tool.name, arguments: input }, undefined, { signal }))
      }
      const instructions = client.getInstructions()
      if (instructions) this.instructions.push(`${name}: ${instructions}`)
      this.servers.push({ name, status: 'connected' })
    }
    // Assign aliases before filtering: disabling one tool must not reroute a previous call to its sibling.
    const reserved = new Set(pending.map(tool => tool.base))
    const used = new Set<string>()
    const exact = new Set(pending.filter(tool => tool.base === `mcp__${tool.server}__${tool.descriptor.name}`).map(tool => tool.base))
    for (const { server, descriptor, handler, base } of pending) {
      let name = base
      if (used.has(name) || (exact.has(name) && name !== `mcp__${server}__${descriptor.name}`)) {
        let i = 2
        do { name = `${base}_${i++}` } while (reserved.has(name) || used.has(name))
      }
      used.add(name)
      if (denied.has(name) || denied.has(base) || denied.has(`mcp__${normalizeMcpName(server)}__*`) ||
          options.disabledMcpTools?.[server]?.includes(descriptor.name) ||
          options.disabledMcpToolAliases?.[server]?.includes(normalizeMcpName(descriptor.name))) continue
      this.handlers.set(name, handler)
      this.descriptors.push({ name, description: descriptor.description, inputSchema: descriptor.inputSchema })
    }
  }

  async call(payload: string): Promise<string> {
    try {
      const { name, input } = JSON.parse(payload)
      const handler = this.handlers.get(name)
      if (!handler) throw new Error('Tool not available')
      const signal = this.calls.signal
      signal.throwIfAborted()
      const result = normalizeToolResult(await handler(input, signal))
      return JSON.stringify({ content: result.content.map(block => block.type === 'text' || block.type === 'image'
        ? block : { type: 'text', text: JSON.stringify(block) }), isError: result.isError })
    } catch {
      console.warn('[Pi][tools] Host tool failed or was cancelled')
      return JSON.stringify({ isError: true, content: [{ type: 'text', text: 'The tool failed or was cancelled.' }] })
    }
  }

  interrupt(): void { this.calls.abort() }
  startTurn(): void { if (this.calls.signal.aborted) this.calls = new AbortController() }

  async close(): Promise<void> {
    this.interrupt()
    const clients = [...this.clients]
    this.clients.clear()
    await Promise.all(clients.map(client => client.close().catch(() => console.warn('[Pi][mcp] Client close failed'))))
  }
}
