type Translate = (text: string) => string

/** What `validateApi` answered, over desktop IPC (`data`) or the remote HTTP API (`error` plus `data.detail`). */
interface ConnectionTestResponse {
  error?: unknown
  data?: { message?: unknown; detail?: unknown }
}

export interface ConnectionTestFailure {
  /** The failure's category, in the interface language. */
  message: string
  /** The gateway's own words about it, as main sanitized them. */
  detail?: string
}

/** The failure categories main reports, each as the stored English text so translation finds it. */
function categoryText(message: unknown, t: Translate): string {
  switch (message) {
    case 'Please select a model before testing the connection':
      return t('Please select a model before testing the connection')
    case 'Connection timeout - server may be slow or unreachable':
      return t('Connection timeout - server may be slow or unreachable')
    case 'Invalid API key':
      return t('Invalid API key')
    case 'Access denied - check API key permissions':
      return t('Access denied - check API key permissions')
    case 'Requested model is not available':
      return t('Requested model is not available')
    case 'API endpoint not found - check URL':
      return t('API endpoint not found - check URL')
    case 'Rate limited - try again later':
      return t('Rate limited - try again later')
    case 'Cannot connect to API server - check URL':
      return t('Cannot connect to API server - check URL')
    case 'No response received from API':
      return t('No response received from API')
    default:
      return t('Connection failed')
  }
}

export function describeConnectionFailure(response: ConnectionTestResponse, t: Translate): ConnectionTestFailure {
  const { detail } = response.data ?? {}
  const category = response.data?.message || response.error
  const message = categoryText(category, t)
  // A gateway that answers in the category's own words has nothing to add.
  const repeats = typeof detail === 'string' && [category, message].some(text => typeof text === 'string' && text.trim() === detail.trim())
  return { message, ...(typeof detail === 'string' && detail && !repeats && { detail }) }
}
