/**
 * When an API-key form asks its endpoint for a model list, and whether an
 * answer may still be applied.
 *
 * The form commits an entry (pasting a key, leaving a field, Enter); the
 * fetcher decides what that commit means:
 *  - It never asks again for inputs it has already answered, even after a
 *    failure; only an explicit refresh does. A list is the exception once
 *    other inputs are entered: a new account's form has dropped it by then,
 *    so returning to its inputs asks again.
 *  - A newer request supersedes an older one.
 *  - An answer lands only while the form still holds the inputs it was asked
 *    for, so a list never outlives the key or URL it belongs to.
 *
 * The result is delivered through `onModels`; what the form does with it
 * (ordering, choosing a model) is the form's decision.
 */

import type { ModelOption } from '../../shared/types'
import { trimPastedValue } from '../../shared/pasted-value'
import { normalizeApiKey } from '../../shared/api-key'
import { createRequestGate } from './request-gate'

export interface ModelListInputs {
  apiKey: string
  apiUrl: string
  modelsPath?: string
}

export interface ModelListResponse {
  success: boolean
  data?: { models: ModelOption[] }
  error?: string
  code?: string
}

export interface ModelListFailure {
  /** The endpoint's own error code, or `MODEL_FETCH_EMPTY` when it listed nothing. */
  code?: string
  /** The gateway's own words. */
  detail?: string
}

export interface ModelListView {
  /** An answer for the current inputs is on its way. */
  fetching: boolean
  /** The endpoint's refusal or failure for the current inputs. */
  failure: ModelListFailure | null
}

interface ModelListFetcherDeps {
  fetchModels: (apiKey: string, apiUrl: string, modelsPath?: string) => Promise<ModelListResponse>
  /** Called with the fetched list, only for inputs that are still current. */
  onModels: (models: ModelOption[]) => void
  /** The view changed; read it again. */
  onChange: () => void
  /** A request failed or was refused (never called with the key). */
  onFailure?: (failure: ModelListFailure) => void
}

export interface ModelListFetcher {
  /** The inputs the form holds now. Fetches nothing by itself. */
  setInputs(inputs: ModelListInputs | null): void
  view(): ModelListView
  /** The user finished an entry: ask unless these inputs were already answered. */
  commit(): void
  /** The user asked again: ask regardless. */
  refresh(): void
  /** These inputs are already known (a saved account's key and endpoint). */
  markKnown(inputs: ModelListInputs): void
  dispose(): void
}

const NO_FAILURE: ModelListView = { fetching: false, failure: null }

/** What the endpoint is asked with; a request exists only when both a key and an endpoint do. */
function normalize(inputs: ModelListInputs | null): ModelListInputs | null {
  if (!inputs) return null
  const apiKey = normalizeApiKey(inputs.apiKey)
  const apiUrl = trimPastedValue(inputs.apiUrl)
  if (!apiKey || !apiUrl) return null
  return { apiKey, apiUrl, ...(inputs.modelsPath ? { modelsPath: inputs.modelsPath } : {}) }
}

function signatureOf(inputs: ModelListInputs): string {
  return JSON.stringify([inputs.apiKey, inputs.apiUrl, inputs.modelsPath ?? ''])
}

export function createModelListFetcher(deps: ModelListFetcherDeps): ModelListFetcher {
  const gate = createRequestGate()
  let current: ModelListInputs | null = null
  let inFlight: { token: number; signature: string } | null = null
  let settled: { signature: string; failure: ModelListFailure | null } | null = null

  const currentSignature = () => (current ? signatureOf(current) : null)

  const request = (force: boolean) => {
    const inputs = current
    if (!inputs) return
    const signature = signatureOf(inputs)
    if (!force && (settled?.signature === signature || inFlight?.signature === signature)) return

    const token = gate.begin()
    inFlight = { token, signature }
    // An answer being asked for again no longer stands.
    if (settled?.signature === signature) settled = null
    deps.onChange()

    const settle = (failure: ModelListFailure | null, models?: ModelOption[]) => {
      if (!gate.isCurrent(token)) return
      inFlight = null
      if (currentSignature() !== signature) {
        deps.onChange()
        return
      }
      settled = { signature, failure }
      if (failure) deps.onFailure?.(failure)
      else if (models) deps.onModels(models)
      deps.onChange()
    }

    deps.fetchModels(inputs.apiKey, inputs.apiUrl, inputs.modelsPath).then(response => {
      if (!response.success) {
        settle({ code: response.code, detail: response.error })
        return
      }
      const models = response.data?.models ?? []
      if (models.length === 0) settle({ code: 'MODEL_FETCH_EMPTY' })
      else settle(null, models)
    }, () => {
      settle({ code: 'MODEL_FETCH_NETWORK' })
    })
  }

  return {
    setInputs(inputs) {
      current = normalize(inputs)
      if (settled && !settled.failure && settled.signature !== currentSignature()) settled = null
    },
    view() {
      const signature = currentSignature()
      if (!signature) return NO_FAILURE
      return {
        fetching: inFlight?.signature === signature,
        failure: settled?.signature === signature ? settled.failure : null
      }
    },
    commit: () => request(false),
    refresh: () => request(true),
    markKnown(inputs) {
      const known = normalize(inputs)
      if (known) settled = { signature: signatureOf(known), failure: null }
    },
    dispose() {
      gate.invalidate()
      inFlight = null
      current = null
    }
  }
}
