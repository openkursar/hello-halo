import { formatModelFetchError } from './model-fetch-error'
import type { ModelListFailure } from './model-list-fetcher'

type Translate = (text: string, values?: Record<string, unknown>) => string

/**
 * What a form says under the key when its model list could not be read. A
 * refusal (401 or 403) may be the key or the network the request came from, so
 * it only says who refused, in the gateway's own words.
 */
export function describeModelListFailure(failure: ModelListFailure, t: Translate): string {
  switch (failure.code) {
    case 'MODEL_FETCH_EMPTY':
      return t('No models are available for this key')
    case 'MODEL_FETCH_UNAUTHORIZED':
      return failure.detail
        ? t('The gateway refused this key: {{detail}}', { detail: failure.detail })
        : t('The gateway refused this key')
    default:
      return formatModelFetchError(t, failure.code, failure.detail)
  }
}
