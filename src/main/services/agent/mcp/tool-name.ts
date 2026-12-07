/**
 * Claude Code's model-facing MCP name for its `disallowedTools` option.
 */
export function mcpToolName(server: string, tool: string): string {
  return `mcp__${normalize(server)}__${normalize(tool)}`
}

function normalize(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, '_')
}
