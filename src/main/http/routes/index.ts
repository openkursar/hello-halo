/**
 * API Routes aggregator — REST endpoints for remote access.
 *
 * The route handlers are split by domain into sibling `*.routes.ts` files;
 * shared imports live in `_shared.ts`, and the checks on which paths a remote
 * client may touch live in `_path-guard.ts`. This file only wires the
 * per-domain registrars onto the Express app, mirroring the IPC API surface.
 */
import type { Express } from 'express'
import { registerConfigRoutes } from './config.routes'
import { registerAiSourcesRoutes } from './ai-sources.routes'
import { registerAiGroupsRoutes } from './ai-groups.routes'
import { registerSubagentModelsRoutes } from './subagent-models.routes'
import { registerSpaceRoutes } from './space.routes'
import { registerAgentRoutes } from './agent.routes'
import { registerTerminalRoutes } from './terminal.routes'
import { registerBrowserRoutes } from './browser.routes'
import { registerArtifactRoutes } from './artifact.routes'
import { registerNotifyRoutes } from './notify.routes'
import { registerImRoutes } from './im.routes'
import { registerSystemRoutes } from './system.routes'
import { registerAppsRoutes } from './apps.routes'
import { registerTeamRoutes } from './team.routes'
import { registerStoreRoutes } from './store.routes'
import { registerTlonRoutes } from './tlon.routes'
import { registerTaskRoutes } from './task.routes'
import { registerGitRoutes } from './git.routes'
import { registerCodeReviewRoutes } from './code-review.routes'
import { registerSkillsRoutes } from './skills.routes'
import { registerCanvasRoutes } from './canvas.routes'
import { registerAIBrowserRoutes } from './ai-browser.routes'
import { registerCliToolsRoutes } from './cli-tools.routes'
import { registerEnterpriseIdentityRoutes } from './enterprise-identity.routes'
import { registerUsageRoutes } from './usage.routes'

/**
 * Register all API routes.
 */
export function registerApiRoutes(app: Express, options: { assistant?: boolean } = {}): void {
  registerConfigRoutes(app)
  registerAiSourcesRoutes(app)
  registerAiGroupsRoutes(app)
  registerSubagentModelsRoutes(app)
  registerSpaceRoutes(app)
  registerAgentRoutes(app, options)
  registerTerminalRoutes(app)
  registerBrowserRoutes(app)
  registerArtifactRoutes(app)
  registerNotifyRoutes(app)
  registerImRoutes(app)
  registerSystemRoutes(app)
  registerAppsRoutes(app, options)
  registerTeamRoutes(app, options)
  registerStoreRoutes(app)
  registerTlonRoutes(app)
  registerTaskRoutes(app)
  registerGitRoutes(app)
  registerCodeReviewRoutes(app)
  registerSkillsRoutes(app)
  registerCanvasRoutes(app)
  registerAIBrowserRoutes(app)
  registerCliToolsRoutes(app)
  registerEnterpriseIdentityRoutes(app)
  registerUsageRoutes(app, options)

  console.log('[HTTP] API routes registered')
}
