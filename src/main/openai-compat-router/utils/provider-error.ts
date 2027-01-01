import { isCredentialField } from '../../../shared/credential-headers'
import { gatewayErrorMessage } from '../../../shared/gateway-error-text'

export interface ProviderCredentials {
  apiKey: string
  headers?: Record<string, string>
  sdkHeaders?: Record<string, string>
}

/** Local servers use their names as placeholder keys, including in diagnostics. */
const placeholders = new Set(['ollama', 'EMPTY', 'lm-studio'])

export function providerErrorMessage(value: unknown, credentials?: ProviderCredentials): string {
  const keys = new Set<string>()
  if (credentials?.apiKey && !placeholders.has(credentials.apiKey)) keys.add(credentials.apiKey)
  for (const headers of [credentials?.headers, credentials?.sdkHeaders]) {
    if (!headers) continue
    for (const [name, header] of Object.entries(headers)) {
      if (!isCredentialField(name) || typeof header !== 'string') continue
      const secret = header.replace(/^(?:Bearer|Basic|Token)\s+/i, '').trim()
      if (secret && !placeholders.has(secret)) keys.add(secret)
    }
  }
  return gatewayErrorMessage(value, [...keys].sort((a, b) => b.length - a.length)) ?? 'The model response failed. Please retry.'
}
