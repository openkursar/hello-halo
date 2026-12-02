/**
 * The one reader of an OpenAI-compatible endpoint's model list. Settings forms,
 * preset forms and background catalog refreshes all go through it, so the URL
 * rule and the failure text are decided here once.
 *
 * Runs in the main process: the renderer cannot reach these endpoints (CORS)
 * and would bypass Halo's proxy settings.
 */

import { proxyFetch } from '../proxy-fetch'
import {
  ModelFetchError,
  modelFetchFailureFromError,
  modelFetchFailureFromResponse
} from '../../../shared/model-fetch-error'
import { parseCatalogModelOption } from '../../../shared/model-catalog'
import { normalizeApiKey } from '../../../shared/api-key'
import { trimPastedValue } from '../../../shared/pasted-value'
import { gatewayBaseUrl } from '../../../shared/gateway-address'
import type { ModelOption } from '../../../shared/types/ai-sources'

const DEFAULT_TIMEOUT_MS = 15_000

export interface FetchModelListParams {
  apiKey: string
  apiUrl: string
  /** Path under the account URL that replaces the derived `/v1/models`. */
  modelsPath?: string
  /** Whole-read deadline; an unreachable endpoint fails by then whatever the transport does. */
  timeoutMs?: number
}

/** What a model-list read yields: a stored entry minus the facts only a person can add. */
export type FetchedModel = Omit<ModelOption, 'userAdded'>

/**
 * Where an account's model list lives. Without `modelsPath`: the account URL
 * without its chat endpoint, `/v1` added unless the URL already names an API
 * version, then `/models`.
 *
 * A path that already names a version is kept, since a gateway like Zhipu's
 * Coding Plan ends in `/v4` and `/v4/v1/models` would 404 once the key
 * authenticates.
 */
export function modelsUrlFor(apiUrl: string, modelsPath?: string): string {
  const base = gatewayBaseUrl(apiUrl)
  const path = typeof modelsPath === 'string' ? modelsPath.trim().replace(/^\/+/, '') : ''
  if (path) return `${base}/${path}`
  const versioned = /\/v\d+$/.test(base) || base.includes('/v1') || base.includes('/api/paas')
  return `${versioned ? base : `${base}/v1`}/models`
}

/**
 * Read the models an account's key may use. Throws `ModelFetchError`, whose
 * `detail` is the gateway's own sanitized text when it sent any; an empty list
 * counts as a failure, since no account works with no models.
 */
export async function fetchModelList(params: FetchModelListParams): Promise<FetchedModel[]> {
  const { apiUrl, modelsPath, timeoutMs = DEFAULT_TIMEOUT_MS } = params
  // The key the chat will send, so the list is read with the very string a saved account uses.
  const apiKey = normalizeApiKey(params.apiKey)
  if (!apiKey || !trimPastedValue(apiUrl ?? '')) {
    throw new Error('API key and URL are required')
  }

  const controller = new AbortController()
  const timeout = Object.assign(new Error('Model list request timed out'), { name: 'TimeoutError' })
  const timer = setTimeout(() => controller.abort(timeout), timeoutMs)
  // Some transports (SOCKS dials) ignore the signal, so the deadline also settles the read itself.
  const deadline = new Promise<never>((_resolve, reject) => {
    controller.signal.addEventListener('abort', () => reject(timeout), { once: true })
  })

  try {
    const reading = readModels(modelsUrlFor(apiUrl, modelsPath), apiKey, controller.signal)
    reading.catch(() => undefined)
    return await Promise.race([reading, deadline])
  } catch (error) {
    if (error instanceof ModelFetchError) throw error
    throw new ModelFetchError(modelFetchFailureFromError(error))
  } finally {
    clearTimeout(timer)
  }
}

/** A gateway may move its list within its own address; this many moves is plenty. */
const MAX_SAME_ORIGIN_REDIRECTS = 3
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

/**
 * The key goes only to the address the account names. A redirect within that
 * origin is followed; one to another origin is a failure, whose reason says
 * where it led, and the key is not sent there.
 */
async function readModels(url: string, apiKey: string, signal: AbortSignal): Promise<FetchedModel[]> {
  let target = url
  let response: Response
  for (let moves = 0; ; moves++) {
    // The request carries the account's key: it stays out of the developer HTTP log, and a redirect is ours to judge.
    response = await proxyFetch(target, {
      method: 'GET',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      redirect: 'manual',
      signal
    }, { privateDiagnostics: true })

    const next = redirectTarget(response, target)
    if (!next) break
    await response.body?.cancel().catch(() => undefined)
    if (next.origin !== new URL(target).origin) {
      throw new ModelFetchError({
        code: 'MODEL_FETCH_FAILED',
        detail: `The address redirects to another origin (${next.origin}); the key was not sent there.`
      })
    }
    if (moves >= MAX_SAME_ORIGIN_REDIRECTS) {
      throw new ModelFetchError({ code: 'MODEL_FETCH_FAILED', detail: 'The address redirects too many times.' })
    }
    target = next.toString()
  }

  if (!response.ok) {
    throw new ModelFetchError(modelFetchFailureFromResponse(response.status, await response.text(), apiKey))
  }

  const data = await response.json() as { data?: unknown }
  if (!Array.isArray(data.data)) throw new Error('Invalid API response format')

  const models = data.data
    .map(parseCatalogModelOption)
    .filter((model): model is FetchedModel => model !== undefined)
    .sort((a, b) => a.id.localeCompare(b.id))
  if (models.length === 0) throw new Error('No models found')
  return models
}

function redirectTarget(response: Response, from: string): URL | null {
  const location = REDIRECT_STATUSES.has(response.status) ? response.headers.get('location') : null
  if (!location) return null
  try {
    return new URL(location, from)
  } catch {
    return null
  }
}
