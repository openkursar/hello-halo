import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import { proxyFetch } from '../../proxy-fetch'

export interface SdkServerConfig {
  type?: 'http' | 'sse' | 'stdio'
  url?: string
  command?: string
  args?: string[]
  cwd?: string
  env?: Record<string, string>
  headers?: Record<string, string>
}

export function buildTransport(config: SdkServerConfig): Transport {
  if (config.type === 'http' || config.type === 'sse') {
    if (!config.url) throw new Error('MCP server config has no URL')
    const url = new URL(config.url)
    const requestInit = config.headers ? { headers: config.headers } : undefined
    const options = { requestInit, fetch: proxyFetch }
    return config.type === 'http'
      ? new StreamableHTTPClientTransport(url, options)
      : new SSEClientTransport(url, options)
  }
  if (!config.command) throw new Error('MCP server config has no command')
  return new StdioClientTransport({
    command: config.command,
    args: config.args,
    cwd: config.cwd,
    env: { ...getDefaultEnvironment(), ...(config.env ?? {}) },
    stderr: 'ignore'
  })
}
