/**
 * Config RPC contract (passthrough). Settings load/save, API validation,
 * model discovery, and AI-sources CRUD. Handler bodies build their own
 * `{ success, data | error }` envelopes, so these are raw passthrough.
 */
import { rawRpcMethod, type RpcResponse } from '../define'

/** Read-only build defaults stay outside the persisted user configuration. */
export interface ConfigReadMetadata {
  configEpoch?: number
  /** Remote bootstrap capability; desktop reads its preload flag instead. */
  orgSignIn?: boolean
  productDefaults?: {
    federation: {
      gatewayUrl: string | null
    }
  }
}

/** `code` of a write declined because config.json cannot be read: nothing was saved. */
export const CONFIG_UNREADABLE_CODE = 'CONFIG_UNREADABLE'

/**
 * `code` of a whole-settings save declined because the client's settings were
 * loaded before the latest failed read of config.json, or during it: nothing
 * was saved, and the client should reload its settings.
 *
 * The stamp that decides this travels as `configEpoch` on a config:get
 * response and comes back as the second argument of config:set
 * (`?snapshotEpoch=` on `POST /api/config`).
 */
export const CONFIG_RELOAD_REQUIRED_CODE = 'CONFIG_RELOAD_REQUIRED'

/** Wire protocol used by the connection test. */
export type ApiValidationProtocol = 'anthropic' | 'openai' | 'responses'

export const configRpc = {
  getConfig: rawRpcMethod<[], RpcResponse & ConfigReadMetadata>('config:get'),
  setConfig: rawRpcMethod('config:set'),
  getCredentialFailures: rawRpcMethod('config:get-credential-failures'),
  getConfigReadFailure: rawRpcMethod('config:get-read-failure'),
  validateApi: rawRpcMethod<[
    apiKey: string,
    apiUrl: string,
    protocol: ApiValidationProtocol,
    model?: string,
  ], RpcResponse>('config:validate-api'),
  fetchModels: rawRpcMethod<[apiKey: string, apiUrl: string, modelsPath?: string]>('config:fetch-models'),
  refreshAISourcesConfig: rawRpcMethod('config:refresh-ai-sources'),
  /** Returns at once; changed lists arrive as `ai-sources:catalog-changed`. */
  refreshStaleModelCatalogs: rawRpcMethod('ai-sources:refresh-stale-catalogs'),
  aiSourcesSwitchSource: rawRpcMethod('ai-sources:switch-source'),
  aiSourcesSetModel: rawRpcMethod('ai-sources:set-model'),
  changeImageSettings: rawRpcMethod<[change: import('../../image-sources').ImageSettingsChange]>('ai-sources:change-image-settings'),
  aiSourcesAddSource: rawRpcMethod('ai-sources:add-source'),
  aiSourcesUpdateSource: rawRpcMethod('ai-sources:update-source'),
  aiSourcesDeleteSource: rawRpcMethod('ai-sources:delete-source'),
  /** Signs in now the model account of this type that comes with the organization sign-in. */
  aiSourcesConnectOrganizationAccount: rawRpcMethod('ai-sources:connect-organization-account'),
}
