/**
 * The live model catalog of API-key accounts: which accounts have an endpoint
 * worth asking, what a fresh list changes, and which marks a save can keep.
 * The manager owns the request, the schedule and the write.
 */

import { createHash } from 'crypto'
import { getBuiltinProvider, isAnthropicProvider } from '../../../shared/constants'
import { trimPastedValue } from '../../../shared/pasted-value'
import { normalizeApiKey } from '../../../shared/api-key'
import { gatewayBaseUrl, sameGatewayAddress } from '../../../shared/gateway-address'
import type { AISource, ModelOption, PresetApiConfig } from '../../../shared/types'
import { recordCatalogChange } from './catalog-models'
import type { FetchedModel } from './model-list'
import { catalogAudioById, modelListReadFrom } from './model-list-reads'

/** Whether a vendor's saved list is still a subset of its shipped list, without hand-typed or live entries. */
export function curatedBuiltinModels(source: AISource): readonly ModelOption[] | undefined {
  if (source.authType !== 'api-key' || source.liveCatalog) return undefined
  const builtin = getBuiltinProvider(source.provider)?.models
  const stored = source.availableModels ?? []
  if (!builtin?.length || !stored.length) return undefined
  const shipped = new Set(builtin.map(model => model.id))
  return stored.every(model => !model.userAdded && shipped.has(model.id)) ? builtin : undefined
}

function endpointWire(source: AISource): string {
  if (isAnthropicProvider(source.provider)) return 'anthropic'
  return source.apiType ?? getBuiltinProvider(source.provider)?.apiType ?? 'chat_completions'
}

/** Whether the account's endpoint is asked for its model list: an OpenAI-compatible wire the account keeps no curated list for. */
export function readsLiveCatalog(source: AISource): boolean {
  if (source.authType !== 'api-key' || !normalizeApiKey(source.apiKey) || !trimPastedValue(source.apiUrl ?? '') || source.managedBy) return false
  const wire = endpointWire(source)
  return wire !== 'anthropic' && wire !== 'anthropic_passthrough' && wire !== 'kiro' && !curatedBuiltinModels(source)
}

/** The product preset an account was made from, found by its fixed address (base or chat-endpoint form alike). */
export function presetOf(source: AISource, presets: readonly PresetApiConfig[]): PresetApiConfig | undefined {
  return presets.find(preset => sameGatewayAddress(preset.baseUrl, source.apiUrl))
}

/** What a read of the model list was made with: it says nothing about another URL or key. */
export function endpointVersion(source: AISource): string {
  const key = createHash('sha256').update(normalizeApiKey(source.apiKey)).digest('hex').slice(0, 16)
  return [gatewayBaseUrl(source.apiUrl), endpointWire(source), key].join('\n')
}

/** Whether `captured` still reaches the endpoint the stored account does; a cosmetic rewrite of the URL is the same endpoint. */
export function sameEndpoint(stored: AISource, captured: AISource): boolean {
  return (stored.apiKey === captured.apiKey || normalizeApiKey(stored.apiKey) === normalizeApiKey(captured.apiKey)) &&
    (stored.apiUrl === captured.apiUrl || gatewayBaseUrl(stored.apiUrl) === gatewayBaseUrl(captured.apiUrl)) &&
    (stored.provider === captured.provider && stored.apiType === captured.apiType || endpointWire(stored) === endpointWire(captured))
}

/** What a read can change in an account; timestamps excluded. */
export function catalogStamp(source: AISource): string {
  return JSON.stringify([
    source.availableModels, source.model, source.withdrawnModels ?? null,
    source.modelReplacement ?? null, source.keyRejected ?? null, source.liveCatalog ?? null
  ])
}

/**
 * The account after the endpoint listed `live`: new models appear, listed ones
 * take the endpoint's facts, and a model the endpoint stopped listing is
 * recorded as withdrawn — with the account's own model moved, with a notice, to
 * the first of `preferred` that is listed, else the first listed.
 *
 * A model the person typed is never withdrawn or replaced, and neither is a
 * model the account holds that its list does not name. A list a client wrote
 * (no `liveCatalog`) cannot say which entries were typed: an entry the endpoint
 * does not list stays, and is flagged as typed, when its name is just its id —
 * the only shape the settings forms gave a typed id — whereas one with a
 * display name came from a catalog and is withdrawn like any catalog model.
 * So is one of the preset's `preferred` ids: a form offers those before the
 * gateway has answered, so an account saved then holds one it never listed.
 */
export function applyLiveCatalog(
  current: AISource,
  live: readonly FetchedModel[],
  preferred: readonly string[] | undefined,
  at: string
): AISource {
  if (live.length === 0) return current
  const stored = current.availableModels ?? []
  const listed = catalogAudioById(live)
  const typed = new Set(stored.filter(model => model.userAdded).map(model => model.id))
  const offeredByPreset = new Set(preferred ?? [])
  const mayBeTyped = (model: ModelOption): boolean =>
    model.userAdded === true ||
    (current.liveCatalog !== true && model.name === model.id && !offeredByPreset.has(model.id))

  const kept: ModelOption[] = []
  for (const model of stored) {
    if (listed.has(model.id) || !mayBeTyped(model) || kept.some(item => item.id === model.id)) continue
    kept.push({ ...model, userAdded: true })
  }
  const availableModels: ModelOption[] = [
    ...kept,
    ...live.map(model => {
      const audioInput = listed.get(model.id)
      const entry = audioInput === model.audioInput ? model : { ...model, audioInput }
      return typed.has(model.id) ? { ...entry, userAdded: true as const } : entry
    })
  ]

  const dropped = stored.some(model => model.id === current.model) &&
    !availableModels.some(model => model.id === current.model)
  const replacement = preferred?.find(id => listed.has(id)) ?? live[0].id

  return recordCatalogChange(current, {
    ...current,
    availableModels,
    model: dropped ? replacement : current.model,
    liveCatalog: true,
    keyRejected: undefined,
    updatedAt: at
  }, at)
}

/** The account with the endpoint's refusal recorded; the same account when it already says so. */
export function withKeyRejected(current: AISource, detail: string | undefined, at: string): AISource {
  if (current.keyRejected && current.keyRejected.detail === detail) return current
  return { ...current, keyRejected: { ...(detail ? { detail } : {}), at }, updatedAt: at }
}

/**
 * Whether a list a client saved came from the endpoint: it holds a model that
 * was listed, and every one of its models that the person did not type is one
 * `known` ids vouch for (what a read of the endpoint returned, plus what the
 * account was already known to list there).
 */
export function listedByEndpoint(models: readonly ModelOption[], known: ReadonlySet<string>): boolean {
  return models.some(model => known.has(model.id)) && models.every(model => model.userAdded || known.has(model.id))
}

/** Derive server-owned marks on every client save from the saved account and actual reads. */
export function withBackendMarks(saved: AISource, stored?: AISource): AISource {
  const { keyRejected: _refusal, liveCatalog: _origin, ...editable } = saved
  const account: AISource = editable
  if (account.authType !== 'api-key') return account
  if (typeof account.apiKey === 'string') account.apiKey = normalizeApiKey(account.apiKey)
  const same = stored?.authType === 'api-key' && sameEndpoint(stored, account) ? stored : undefined
  if (same?.keyRejected) account.keyRejected = same.keyRejected
  const models = account.availableModels ?? []
  if (same?.liveCatalog && account.availableModels === same.availableModels) {
    account.liveCatalog = true
    return account
  }
  const known = new Set<string>()
  const keptTyped = new Set<string>()
  const previous = catalogAudioById(same?.availableModels ?? [])
  if (same?.liveCatalog) {
    for (const model of same.availableModels ?? []) (model.userAdded ? keptTyped : known).add(model.id)
  }
  // A failed read after an endpoint edit leaves the old list in the form. Only
  // a read or a saved declaration for this address and key can authorize audio.
  const read = modelListReadFrom(account.apiKey, account.apiUrl)
  for (const [index, model] of models.entries()) {
    const listed = read?.has(model.id)
    if (listed) known.add(model.id)
    const reported = listed ? read?.get(model.id) : previous.get(model.id)
    if (model.audioInput === false || model.audioInput === reported) continue
    if (account.availableModels === models) account.availableModels = [...models]
    const { audioInput: _unverified, ...rest } = model
    account.availableModels[index] = reported === undefined ? rest : { ...rest, audioInput: reported }
  }
  // Keep an all-typed list's mark without vouching for a previously typed ID that arrives unflagged.
  if (listedByEndpoint(models, known) || (
    models.every(model => model.userAdded) && models.some(model => keptTyped.has(model.id))
  )) account.liveCatalog = true
  return account
}
