/**
 * AI Sources Module
 *
 * Unified entry point for AI source management.
 * Import from this module for clean access to all AI source functionality.
 */

export { SubagentModelError, getSubagentModelConfigurationSnapshot, type SubagentModelConfigurationSnapshot, getSubagentModelSettings, getSubagentModelProfile, listSubagentModels, createSubagentModel, updateSubagentModel, clearBuiltinSubagentModel, deleteSubagentModel, setSubagentModelSelectionMode } from './subagent-models'

// Image selection is credential-free; only execution resolves the chosen account.
export { getImageSource, resolveImageSource, changeImageSettings, type ImageSource, type ResolvedImageSource } from './image-sources'

// Manager
export { getAISourceManager, AISourceManager } from './manager'
export { followOrganizationSignIn, peekOrganizationModelAccounts, type OrganizationAccountsState } from './organization-accounts'
export { watchListedSources } from './listed-sources'

// Model list of an OpenAI-compatible endpoint (settings forms and background refresh)
export { fetchModelList, modelsUrlFor, type FetchedModel, type FetchModelListParams } from './model-list'
export { noteModelListRead } from './model-list-reads'
export { withBackendMarks } from './api-key-catalog'

// Load-balancing groups
export { GroupError, listGroups, getGroup, createGroup, updateGroup, deleteGroup, selectGroup } from './groups'
export { startGroupRouting, getGroupRoutes, getHealthOfGroup, releaseGroupRest } from './group-routing'

// Auth Loader (for dynamic provider loading)
export {
  loadAuthProviders,
  getEnabledAuthProviderConfigs,
  isProviderAvailable,
  getProviderByType,
  isOAuthProvider,
  type AuthProviderConfig,
  type LoadedProvider
} from './auth-loader'

// Product config now lives in the foundation tier; re-exported here so
// existing `services/ai-sources` consumers keep a stable import surface.
export { loadProductConfig, type ProductConfig } from '../../foundation/product-config'

// Built-in Providers
export { getCustomProvider, CustomAISourceProvider } from './providers/custom.provider'
export { getGitHubCopilotProvider, GitHubCopilotProvider } from './providers/github-copilot.provider'
export { getClaudeProvider, ClaudeProvider } from './providers/claude.provider'
