import { normalizeMcpName } from '../../../../shared/apps/mcp-tool-names'

/**
 * The legacy model-facing MCP name used by name-based tool denials.
 */
export function mcpToolName(server: string, tool: string): string {
  return `mcp__${normalizeMcpName(server)}__${normalizeMcpName(tool)}`
}

export { normalizeMcpName }
