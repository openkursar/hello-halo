import { createHash } from 'node:crypto'
import { getApiCredentialsForSelection, type ApiCredentials } from './agent'
import { validateSavedModel } from './api-validator.service'

type Selection = Parameters<typeof getApiCredentialsForSelection>[0]

/** Coalesce concurrent task views without caching account secrets or sharing results across settings changes. */
export function createSavedModelCheck(selection: (appId: string) => Selection | false) {
  const checks = new Map<string, { until: number; startedAt: number; result: Promise<boolean> }>()
  const fingerprint = (c: ApiCredentials) => createHash('sha256').update(JSON.stringify([c.sourceId, c.credentialsGeneration, c.model, c.baseUrl, c.apiKey, c.customHeaders])).digest('hex')
  async function read(appId: string) {
    const current = selection(appId)
    return current === false ? null : getApiCredentialsForSelection(current)
  }
  return async (appId: string, failedAt: number | null): Promise<boolean> => {
    const credentials = await read(appId)
    if (!credentials || credentials.delegatedAuth) return false
    const key = fingerprint(credentials)
    const now = Date.now()
    let check = checks.get(key)
    if (!check || check.until <= now) {
      for (const [id, value] of checks) if (value.until <= now) checks.delete(id)
      if (checks.size >= 16) {
        console.warn('[TeamModel] Model check rate limit reached')
        return false
      }
      const entry = { startedAt: now, until: Infinity, result: validateSavedModel(credentials).finally(() => { entry.until = Date.now() + 30_000 }) }
      checks.set(key, entry)
      check = entry
    } else if (failedAt === null || failedAt <= 0 || failedAt >= check.startedAt) {
      console.warn(`[TeamModel] No probe confirmed after failure app=${appId}; waiting for cooldown`)
      return false
    }
    if (!await check.result || (failedAt !== null && failedAt > check.startedAt)) return false
    const current = await read(appId)
    return !!current && fingerprint(current) === key
  }
}
