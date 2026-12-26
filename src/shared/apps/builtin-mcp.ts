export const IMAGE_SERVER_ID = 'image-gen'
export const MEDIA_SERVER_ID = 'media'

/**
 * Server ids the automation runtime injects as built-in capabilities, as
 * opposed to external installable MCP apps. Source of truth is the mcpServers
 * literals in apps/runtime/execute.ts and app-chat.ts — sync is enforced by
 * tests/unit/shared/builtin-mcp.test.ts.
 *
 * 'email' is the permission-name alias spec authors sometimes write in
 * requires.mcps for the 'halo-email' server.
 */
export const BUILTIN_MCP_SERVER_IDS: ReadonlySet<string> = new Set([
  'ai-browser', 'ai-terminal', 'email', 'halo-email',
  'web-search', 'halo-report', 'halo-notify',
  'halo-apps', 'halo-docs', 'im-file-send', 'ocr', 'halo-api-ref',
  'halo-conversations', 'halo-reminders', 'halo-team', 'canvas', IMAGE_SERVER_ID, MEDIA_SERVER_ID,
])

/** An installed service keeps its name in preference to a built-in fallback. */
export function isInstallableMcp(id: string): boolean {
  return id === IMAGE_SERVER_ID || id === MEDIA_SERVER_ID || !BUILTIN_MCP_SERVER_IDS.has(id)
}
