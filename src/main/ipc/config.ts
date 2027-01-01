/**
 * Config IPC Handlers (v2)
 */

import { ipcMain } from 'electron'
import { isDesktopOwner } from './desktop-owner'
import { getConfig, getCredentialDecodeFailures } from '../foundation/config.service'
import { getAISourceManager } from '../services/ai-sources'
import { decryptString } from '../foundation/secure-storage.service'
import { maskDesktopConfigFields, maskOAuthFields } from '../foundation/config-encryption'
import { validateApiConnection } from '../services/api-validator.service'
import {
  changeImageSettings,
  getConfigReadMetadata,
  fetchModels as controllerFetchModels,
  getConfigReadFailure as controllerGetConfigReadFailure,
  notSavedWhileConfigUnreadable,
  updateConfig,
} from '../controllers/config.controller'
import { runConfigProbe, emitConfigChange } from '../services/health'
import { isSelected, type AISourcesConfig, type AISource } from '../../shared/types'
import { configRpc, type ApiValidationProtocol } from '../../shared/rpc/contracts/config.contract'
import { logHost } from '../../shared/log-fields'
import { registerRawRpcHandlers } from './rpc'

export function registerConfigHandlers(): void {
  const handlers = {
    changeImageSettings,
    // Get configuration
    getConfig: async () => {
      console.log('[Settings] config:get - Loading settings')
      try {
        const config = getConfig() as Record<string, any>

        // Legacy secure-storage migration: old enc:-prefixed values are
        // decrypted to plaintext on read (decryptString handles both
        // encrypted and plain inputs transparently).
        if (config.aiSources?.version === 2 && Array.isArray(config.aiSources.sources)) {
          for (const source of config.aiSources.sources as AISource[]) {
            if (source.apiKey) source.apiKey = decryptString(source.apiKey)
            if (source.accessToken) source.accessToken = decryptString(source.accessToken)
            if (source.refreshToken) source.refreshToken = decryptString(source.refreshToken)
          }
        }
        if (config.api?.apiKey) {
          config.api.apiKey = decryptString(config.api.apiKey)
        }

        console.log('[Settings] config:get - Loaded, aiSources v2, currentId:', config.aiSources?.currentId || 'none')
        return {
          success: true,
          data: maskDesktopConfigFields(config as unknown as Record<string, unknown>),
          ...getConfigReadMetadata(),
        }
      } catch (error: unknown) {
        const err = error as Error
        console.error('[Settings] config:get - Failed:', err.message)
        return { success: false, error: err.message }
      }
    },

    // Credential fields that could not be decoded at rest (for the alert
    // banner). Never returns ciphertext — only path + human label.
    getCredentialFailures: async () => {
      try {
        return { success: true, data: getCredentialDecodeFailures() }
      } catch (error: unknown) {
        return { success: false, error: (error as Error).message }
      }
    },

    getConfigReadFailure: async () => controllerGetConfigReadFailure(),

    // Save configuration. `snapshotEpoch`: stamp of the settings this save was built on.
    setConfig: async (updates: Record<string, unknown>, snapshotEpoch?: number, desktopOwner = false) => {
      // Log what's being updated (without sensitive data)
      const updateKeys = Object.keys(updates)
      console.debug('[IPC] config:set keys:', updateKeys.join(', '), updates.agent ? `agent=${JSON.stringify(updates.agent)}` : '')
      const incomingAiSources = (updates.aiSources as AISourcesConfig | undefined)
      const aiSourcesCurrentId = incomingAiSources?.currentId
      console.log('[Settings] config:set - Saving:', updateKeys.join(', '), aiSourcesCurrentId ? `(currentId: ${aiSourcesCurrentId})` : '')

      // Log detailed source info for debugging provider configuration issues
      if (incomingAiSources?.sources) {
        const currentSource = incomingAiSources.sources.find(s => s.id === aiSourcesCurrentId)
        if (currentSource) {
          console.log('[Settings] config:set - Current source:', {
            name: currentSource.name,
            provider: currentSource.provider,
            host: logHost(currentSource.apiUrl),
            model: currentSource.model,
            hasApiKey: !!currentSource.apiKey,
            availableModels: currentSource.availableModels?.length || 0
          })
        }
        console.log('[Settings] config:set - Total sources:', incomingAiSources.sources.length,
          'names:', incomingAiSources.sources.map(s => s.name).join(', '))
      }

      try {
        const saved = updateConfig({ ...updates }, snapshotEpoch, desktopOwner)
        if (!saved.success) {
          console.warn('[Settings] config:set - Not saved:', saved.code || 'CONFIG_WRITE_FAILED')
          return saved
        }
        const config = saved.data
        console.log('[Settings] config:set - Saved successfully')

        // Check if aiSources changed - run config validation
        if (incomingAiSources) {
          // Emit config change event for health monitoring
          emitConfigChange(['aiSources'])

          // Run config probe to validate (async, don't block response)
          runConfigProbe().then(result => {
            if (!result.healthy) {
              console.warn('[Settings] config:set - Validation warning:', result.message)
            }
          }).catch(err => {
            console.error('[Settings] config:set - Probe failed:', err)
          })
        }

        return { success: true, data: maskDesktopConfigFields(config as unknown as Record<string, unknown>) }
      } catch (error: unknown) {
        const err = error as Error
        console.error('[Settings] config:set - Failed:', err.message)
        return { success: false, error: err.message }
      }
    },

    // Validate API connection via SDK
    validateApi: async (apiKey: string, apiUrl: string, provider: ApiValidationProtocol, model?: string) => {
      console.log('[Settings] config:validate-api - Validating:', provider, apiUrl ? `(host: ${logHost(apiUrl)})` : '(default url)', model ? `(model: ${model})` : '(no model)')
      try {
        const result = await validateApiConnection({
          apiKey,
          apiUrl,
          provider,
          model
        })
        console.log('[Settings] config:validate-api - Result:', result.valid ? 'valid' : 'invalid')
        return { success: true, data: result }
      } catch (error: unknown) {
        const err = error as Error
        console.error('[Settings] config:validate-api - Failed:', err.message)
        return { success: false, error: err.message }
      }
    },

    // Fetch available models from API endpoint
    fetchModels: async (apiKey: string, apiUrl: string, modelsPath?: string) => {
      console.log('[Settings] config:fetch-models - Fetching from:', apiUrl ? logHost(apiUrl) : '(no url)')
      const response = await controllerFetchModels(apiKey, apiUrl, modelsPath)
      if (response.success) {
        const data = response.data as { models: unknown[] }
        console.log('[Settings] config:fetch-models - Found', data.models.length, 'models')
      } else {
        console.error('[Settings] config:fetch-models - Failed:', response.code || 'MODEL_FETCH_FAILED')
      }
      return response
    },

    // Refresh AI sources configuration (auto-detects logged-in sources)
    refreshAISourcesConfig: async () => {
      console.log('[Settings] config:refresh-ai-sources - Refreshing all AI sources')
      try {
        const manager = getAISourceManager()
        const modelRefresh = await manager.refreshAllConfigs()
        const config = getConfig()
        console.log('[Settings] config:refresh-ai-sources - Completed:', modelRefresh)
        return { success: true, data: maskDesktopConfigFields(config as unknown as Record<string, unknown>), modelRefresh }
      } catch (error: unknown) {
        const err = error as Error
        console.error('[Settings] config:refresh-ai-sources - Failed:', err.message)
        return { success: false, error: err.message }
      }
    },

    refreshStaleModelCatalogs: async () => {
      void getAISourceManager().refreshStaleCatalogs('picker')
      return { success: true }
    },

    // ===== AI Sources CRUD (atomic operations) =====
    // These handlers read from disk before writing, ensuring rotating tokens are never overwritten.

    // Switch current source
    aiSourcesSwitchSource: async (sourceId: string) => {
      console.log('[Settings] ai-sources:switch-source - Switching to:', sourceId)
      try {
        const manager = getAISourceManager()
        const result = manager.switchCurrentSource(sourceId)
        const notSaved = notSavedWhileConfigUnreadable()
        if (notSaved) return notSaved
        if (!isSelected(result, sourceId)) {
          return { success: false, error: `Source not found: ${sourceId}` }
        }
        emitConfigChange([result.currentGroupId === sourceId ? 'aiSources.currentGroupId' : 'aiSources.currentId'])
        runConfigProbe().catch(err => console.error('[Settings] ai-sources:switch-source - Probe failed:', err))
        return { success: true, data: maskOAuthFields({ aiSources: result }).aiSources }
      } catch (error: unknown) {
        const err = error as Error
        console.error('[Settings] ai-sources:switch-source - Failed:', err.message)
        return { success: false, error: err.message }
      }
    },

    // Set model for current source
    aiSourcesSetModel: async (modelId: string) => {
      console.log('[Settings] ai-sources:set-model - Setting model:', modelId)
      try {
        const manager = getAISourceManager()
        const result = manager.switchCurrentModel(modelId)
        const notSaved = notSavedWhileConfigUnreadable()
        if (notSaved) return notSaved
        emitConfigChange(['aiSources.model'])
        return { success: true, data: maskOAuthFields({ aiSources: result }).aiSources }
      } catch (error: unknown) {
        const err = error as Error
        console.error('[Settings] ai-sources:set-model - Failed:', err.message)
        return { success: false, error: err.message }
      }
    },

    // Add new source
    aiSourcesAddSource: async (source: AISource) => {
      console.log('[Settings] ai-sources:add-source - Adding source:', source.name)
      try {
        const manager = getAISourceManager()
        const result = manager.addSource(source)
        const notSaved = notSavedWhileConfigUnreadable()
        if (notSaved) return notSaved
        emitConfigChange(['aiSources.sources'])
        runConfigProbe().catch(err => console.error('[Settings] ai-sources:add-source - Probe failed:', err))
        return { success: true, data: maskOAuthFields({ aiSources: result }).aiSources }
      } catch (error: unknown) {
        const err = error as Error
        console.error('[Settings] ai-sources:add-source - Failed:', err.message)
        return { success: false, error: err.message }
      }
    },

    // Update existing source (merges updates into disk state via manager.updateSource)
    aiSourcesUpdateSource: async (sourceId: string, updates: Partial<AISource>) => {
      console.log('[Settings] ai-sources:update-source - Updating:', sourceId)
      try {
        const manager = getAISourceManager()
        const result = manager.updateSource(sourceId, updates)
        const notSaved = notSavedWhileConfigUnreadable()
        if (notSaved) return notSaved
        emitConfigChange(['aiSources.sources'])
        runConfigProbe().catch(err => console.error('[Settings] ai-sources:update-source - Probe failed:', err))
        return { success: true, data: maskOAuthFields({ aiSources: result }).aiSources }
      } catch (error: unknown) {
        const err = error as Error
        console.error('[Settings] ai-sources:update-source - Failed:', err.message)
        return { success: false, error: err.message }
      }
    },

    // Delete source
    aiSourcesDeleteSource: async (sourceId: string) => {
      console.log('[Settings] ai-sources:delete-source - Deleting:', sourceId)
      try {
        const manager = getAISourceManager()
        const result = manager.deleteSource(sourceId)
        const notSaved = notSavedWhileConfigUnreadable()
        if (notSaved) return notSaved
        emitConfigChange(['aiSources.sources'])
        return { success: true, data: maskOAuthFields({ aiSources: result }).aiSources }
      } catch (error: unknown) {
        const err = error as Error
        console.error('[Settings] ai-sources:delete-source - Failed:', err.message)
        return { success: false, error: err.message }
      }
    },

    aiSourcesConnectOrganizationAccount: async (providerType: unknown) => {
      if (typeof providerType !== 'string' || !providerType) return { success: false, error: 'Invalid account type' }
      // A token issued while nothing can be saved would be dropped.
      const unreadable = notSavedWhileConfigUnreadable()
      if (unreadable) return unreadable
      try {
        const result = await getAISourceManager().connectOrganizationAccount(providerType)
        if (!result.success) return { success: false, error: result.error }
        const notSaved = notSavedWhileConfigUnreadable()
        if (notSaved) return notSaved
        emitConfigChange(['aiSources.sources'])
        return { success: true }
      } catch (error: unknown) {
        const err = error as Error
        console.error('[Settings] ai-sources:connect-organization-account - Failed:', err.message)
        return { success: false, error: err.message }
      }
    },
  }
  const { setConfig, ...configMethods } = configRpc
  const { setConfig: saveSettings, ...rawHandlers } = handlers
  ipcMain.handle(setConfig.channel, (event, updates: Record<string, unknown>, snapshotEpoch?: number) =>
    saveSettings(updates, snapshotEpoch, isDesktopOwner(event)))
  registerRawRpcHandlers(configMethods, rawHandlers)

  console.log('[Settings] Config handlers registered')
}
