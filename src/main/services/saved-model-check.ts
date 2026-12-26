import { createHash } from 'node:crypto'
import { getApiCredentialsForSelection, type ApiCredentials } from './agent'
import { validateSavedModel } from './api-validator.service'

type Selection = Parameters<typeof getApiCredentialsForSelection>[0]

/** Share only in-flight probes. Never reuse an earlier connection result after a settings change. */
export function createSavedModelCheck(selection: (appId: string) => Selection | false) {
  const pending = new Map<string, Promise<boolean>>()
  function fingerprint(c: ApiCredentials): string {
    // Claude assigns a new request ID on every read, even for the same saved account.
    const headers = Object.entries(c.customHeaders ?? {}).filter(([name]) => name.toLowerCase() !== 'x-client-request-id')
    return createHash('sha256').update(JSON.stringify([
      c.sourceId, c.credentialsGeneration, c.model, c.baseUrl, c.apiType, c.autoResponses, c.apiKey, headers,
    ])).digest('hex')
  }
  async function read(appId: string) {
    const current = selection(appId)
    return current === false ? null : getApiCredentialsForSelection(current)
  }
  return async (appId: string): Promise<boolean> => {
    const credentials = await read(appId)
    if (!credentials || credentials.delegatedAuth) return false
    const key = fingerprint(credentials)
    let check = pending.get(key)
    if (!check) {
      if (pending.size >= 16) {
        console.warn('[TeamModel] Model check capacity reached')
        return false
      }
      check = validateSavedModel(credentials).finally(() => pending.delete(key))
      pending.set(key, check)
    }
    if (!await check) return false
    const current = await read(appId)
    return !!current && !current.delegatedAuth && fingerprint(current) === key
  }
}
