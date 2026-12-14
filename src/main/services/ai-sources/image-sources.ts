import { randomUUID } from 'node:crypto'
import { CODEX_DEFAULT_MODEL } from '../../../shared/constants/codex-models'
import { normalizeApiKey } from '../../../shared/api-key'
import { canShareImageKey, imageBaseUrl, imageChoices, selectedImageChoice, validImageSettings, type ImageEndpoint, type ImageSettings, type ImageSettingsChange, type ImageSource } from '../../../shared/image-sources'
import type { AISourcesConfig } from '../../../shared/types/ai-sources'
import { getConfig, isConfigUnreadable, saveConfig } from '../../foundation/config.service'
import { MASK_SENTINEL } from '../../foundation/config-encryption'
import { decryptString } from '../../foundation/secure-storage.service'
import { getAISourceManager, peekSavedSources } from './manager'

export type { ImageSource }
export interface ResolvedImageSource extends ImageSource {
  baseUrl: string
  headers: Record<string, string>
  responsesModel?: string
}

function imageAccount(config: AISourcesConfig, id: string) {
  const endpoint = config.images?.endpoints.find(item => item.id === id)
  return endpoint && 'sourceId' in endpoint ? config.sources.find(item => item.id === endpoint.sourceId) : endpoint
}

// Object identity pins the route without putting credentials on the public selection.
let cached: { config: Readonly<AISourcesConfig>; choice?: ImageSource } | undefined

function sameRoute(previous: AISourcesConfig, current: AISourcesConfig, choice: ImageSource): boolean {
  if (choice.kind === 'chatgpt') {
    const before = previous.sources.find(item => item.id === choice.id)
    const after = current.sources.find(item => item.id === choice.id)
    return !!before && !!after && before.accountId === after.accountId && before.user?.uid === after.user?.uid
  }
  const before = imageAccount(previous, choice.id)
  const after = imageAccount(current, choice.id)
  return !!before && !!after && before.id === after.id && before.apiUrl === after.apiUrl && before.apiKey === after.apiKey
}

export function getImageSource(): ImageSource | undefined {
  const config = peekSavedSources()
  if (!config) {
    cached = undefined
    return undefined
  }
  if (cached?.config === config) return cached.choice
  const selected = selectedImageChoice(imageChoices(config), config.images?.defaultId)
  const before = cached?.choice
  let choice: ImageSource | undefined
  if (selected) {
    const { id, kind, model } = selected
    choice = cached && before && before.id === id && before.kind === kind && before.model === model && sameRoute(cached.config, config, before)
      ? before : { id, kind, model }
  }
  cached = { config, choice }
  return choice
}

function requireSelection(id: string): ImageSource {
  const choice = getImageSource()
  if (!choice || choice.id !== id || isConfigUnreadable()) throw new Error('Image source unavailable. Check the image account in Settings.')
  return choice
}

export async function resolveImageSource(id: string): Promise<ResolvedImageSource> {
  const choice = requireSelection(id)
  const manager = getAISourceManager()
  if (choice.kind === 'chatgpt') {
    const responsesModel = CODEX_DEFAULT_MODEL
    await manager.ensureInitialized()
    const token = await manager.ensureValidToken(id, responsesModel)
    if (!token.success || requireSelection(id) !== choice) throw new Error('Sign in to the selected ChatGPT account again.')
    const backend = manager.getBackendConfigForSource(id, responsesModel)
    if (backend?.url !== 'https://chatgpt.com/backend-api/codex/responses' || !backend.headers?.Authorization || !backend.headers['ChatGPT-Account-ID']) {
      throw new Error('ChatGPT account unavailable. Sign in again.')
    }
    return { ...choice, baseUrl: backend.url.slice(0, -'/responses'.length), headers: backend.headers, responsesModel }
  }
  const account = imageAccount(manager.getSavedSources(), id)
  const baseUrl = account && imageBaseUrl(account.apiUrl)
  const key = account?.apiKey && normalizeApiKey(decryptString(account.apiKey))
  if (!baseUrl || !key || key === MASK_SENTINEL) throw new Error('Check the selected image source URL and API key.')
  return { ...choice, baseUrl, headers: { Authorization: `Bearer ${key}` } }
}

function checkedEndpoint(config: AISourcesConfig, change: Extract<ImageSettingsChange, { action: 'save' }>, previous?: ImageEndpoint): ImageEndpoint {
  const id = previous?.id ?? randomUUID()
  const model = change.model.trim()
  if (!model || model.length > 256) throw new Error('Invalid image model')
  if ('sourceId' in change) {
    const account = config.sources.find(source => source.id === change.sourceId)
    if (!account || !canShareImageKey(account)) throw new Error('Unknown API account')
    return { id, model, sourceId: account.id }
  }
  const name = change.name.trim()
  const apiUrl = imageBaseUrl(change.apiUrl)
  const retained = previous && 'apiUrl' in previous && previous.apiUrl === apiUrl ? previous.apiKey : undefined
  const apiKey = normalizeApiKey(change.apiKey || retained)
  if (!name || name.length > 128 || !apiUrl || apiUrl.length > 2048 || !apiKey || apiKey === MASK_SENTINEL || /\s/.test(apiKey)) {
    throw new Error('Invalid image endpoint')
  }
  return { id, model, name, apiUrl, apiKey }
}

export function changeImageSettings(change: ImageSettingsChange): ImageSettings {
  const config = getConfig().aiSources
  if (!config || isConfigUnreadable()) throw new Error('Configuration unavailable')
  if (!validImageSettings(config.images)) throw new Error('Invalid image settings')
  const previous = config.images ?? { revision: 0, endpoints: [] }
  if (change.revision !== previous.revision) throw new Error('Image settings have changed')
  const images = { ...previous, revision: previous.revision + 1, endpoints: [...previous.endpoints] }
  const index = images.endpoints.findIndex(item => item.id === change.id)
  if (change.action === 'select') {
    if (!change.id || !selectedImageChoice(imageChoices(config), change.id)) throw new Error('Unknown image source')
    if (previous.defaultId === change.id) return maskedSettings(previous)
    images.defaultId = change.id
  } else if (change.action === 'remove' && index >= 0) {
    // Keep a removed default pinned until the owner explicitly chooses another account.
    images.endpoints.splice(index, 1)
  } else if (change.action === 'save' && (change.id === undefined || index >= 0)) {
    const endpoint = checkedEndpoint(config, change, images.endpoints[index])
    if (index >= 0) images.endpoints[index] = endpoint
    else images.endpoints.push(endpoint)
  } else {
    throw new Error('Unknown image settings change')
  }
  saveConfig({ aiSources: { ...config, images } })
  if (isConfigUnreadable()) throw new Error('Image settings not saved')
  return maskedSettings(images)
}

function maskedSettings(images: ImageSettings): ImageSettings {
  return { ...images, endpoints: images.endpoints.map(item => 'apiKey' in item && item.apiKey ? { ...item, apiKey: MASK_SENTINEL } : item) }
}
