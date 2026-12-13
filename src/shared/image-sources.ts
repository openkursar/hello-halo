import type { AISource, AISourcesConfig } from './types/ai-sources'
import { CHATGPT_PROVIDER_ID } from './constants/providers'
import { gatewayBaseUrl } from './gateway-address'

export const DEFAULT_IMAGE_MODEL = 'gpt-image-2'

export type ImageEndpoint = { id: string; model: string } & (
  | { sourceId: string }
  | { name: string; apiUrl: string; apiKey: string }
)
export interface ImageSettings {
  revision: number
  defaultId?: string
  endpoints: ImageEndpoint[]
}
export type ImageSettingsChange = { revision: number } & (
  | { action: 'select' | 'remove'; id: string }
  | { action: 'save'; id?: string; model: string; sourceId: string }
  | { action: 'save'; id?: string; model: string; name: string; apiUrl: string; apiKey?: string }
)
export interface ImageSource {
  id: string
  kind: 'chatgpt' | 'images'
  model: string
}
export interface ImageChoice extends ImageSource {
  name: string
  available: boolean
}

export function imageBaseUrl(value: string): string | undefined {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value.trim())) return
  const base = gatewayBaseUrl(value).replace(/\/images\/(generations|edits)$/, '')
  if (/[?#\\]/.test(base)) return
  try {
    const url = new URL(base)
    if (url.username || url.password) return
    return url.origin + (url.pathname === '/' ? '/v1' : url.pathname.replace(/\/+$/, ''))
  } catch {
    return undefined
  }
}

export function canShareImageKey(account: AISource): boolean {
  return account.authType === 'api-key' && !account.managedBy && !!account.apiKey && !!imageBaseUrl(account.apiUrl)
}

function nonempty(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim()
}

// A broken list is not an empty list: discarding even one entry can silently change who pays.
export function validImageSettings(images: ImageSettings | undefined): boolean {
  if (images === undefined) return true
  if (!images || !Number.isSafeInteger(images.revision) || images.revision < 0 ||
    (images.defaultId !== undefined && !nonempty(images.defaultId)) || !Array.isArray(images.endpoints)) return false
  const ids = new Set<string>()
  for (const item of images.endpoints) {
    if (!item || !nonempty(item.id) || ids.has(item.id) || !nonempty(item.model) || item.model.length > 256) return false
    ids.add(item.id)
    if ('sourceId' in item) {
      if (!nonempty(item.sourceId) || 'apiKey' in item || 'apiUrl' in item) return false
    } else if (!nonempty(item.name) || !nonempty(item.apiUrl) || typeof item.apiKey !== 'string') return false
  }
  return true
}

export function imageChoices(config: AISourcesConfig): ImageChoice[] {
  if (!validImageSettings(config.images)) return []
  const choices: ImageChoice[] = []
  for (const account of config.sources) {
    if (account.authType !== 'oauth' || account.provider !== CHATGPT_PROVIDER_ID) continue
    choices.push({ id: account.id, kind: 'chatgpt', model: DEFAULT_IMAGE_MODEL,
      name: [account.name, account.user?.name].filter(Boolean).join(' · '), available: !!account.accessToken })
  }
  if (!config.images?.endpoints.length) return choices
  const accounts = new Map(config.sources.map(source => [source.id, source]))
  if (accounts.size !== config.sources.length) return []
  for (const endpoint of config.images.endpoints) {
    const { id, model } = endpoint
    if (accounts.has(id)) return []
    if ('sourceId' in endpoint) {
      const account = accounts.get(endpoint.sourceId)
      choices.push({ id, kind: 'images', model, name: account?.name ?? '', available: !!account && canShareImageKey(account) })
    } else {
      choices.push({ id, kind: 'images', model, name: endpoint.name, available: !!endpoint.apiKey && !!imageBaseUrl(endpoint.apiUrl) })
    }
  }
  return choices
}

export function selectedImageChoice(choices: ImageChoice[], defaultId?: string): ImageChoice | undefined {
  const choice = defaultId !== undefined ? choices.find(item => item.id === defaultId) : choices.length === 1 ? choices[0] : undefined
  return choice?.available ? choice : undefined
}
