/**
 * What the programs a user session runs get from Halo besides the user's own
 * environment: the organization sign-in's variables, for a session serving the
 * owner, and the session's own browser, for a session with an AI Browser
 * server. Both are fixed when the session starts. dsh builds its children's
 * environment itself and takes them from `sessionHostEnv`.
 */
import { createHash } from 'crypto'
import { applyOrgSessionEnv } from '../enterprise-identity'

/**
 * Adds the organization's variables to a session being built. Their digest
 * joins the credentials fingerprint, so signing in or out, or a turn for
 * someone else on the same conversation, rebuilds the session.
 */
export function applyOrganizationEnvironment(sdkOptions: Record<string, any>): void {
  const organizationEnv: Record<string, string> = {}
  const material = applyOrgSessionEnv(organizationEnv)
  if (!material) return
  sdkOptions.env = { ...sdkOptions.env, ...organizationEnv }
  sdkOptions.organizationEnv = organizationEnv
  sdkOptions.orgSessionEnv = createHash('sha256').update(material).digest('hex').slice(0, 16)
}

/**
 * Lends the session's browser once its MCP server set is final, and records
 * everything Halo lent it in `sessionHostEnv`.
 */
export async function applySessionHostEnvironment(sdkOptions: Record<string, any>): Promise<void> {
  if (!sdkOptions.env) return
  const env = { ...sdkOptions.env }
  const { applyProgramHostEnvironment } = await import('../browser-program-host')
  const browser = await applyProgramHostEnvironment(env, sdkOptions.mcpServers)
  sdkOptions.env = env
  sdkOptions.sessionHostEnv = { ...sdkOptions.organizationEnv, ...browser }
}
