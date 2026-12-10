import type { EngineId } from '../../../shared/types/engine'
import type { StoredModelSelection } from '../../../shared/types/ai-sources'
import { assertEngineSourceCompatible } from '../../../shared/engine-source'
import { getAISourceManager, getGroup } from '../ai-sources'

/**
 * Save-time validation reads the provider descriptor without refreshing a credential or contacting a model.
 * A stored account that was removed is checked as what it runs on, the current account
 * (`getApiCredentialsForSelection`); an account being chosen in this save must still exist.
 */
export async function assertEngineSourceSelection(
  engineId: EngineId,
  selection?: StoredModelSelection | null,
  { choosingAccount = false }: { choosingAccount?: boolean } = {}
): Promise<void> {
  const manager = getAISourceManager()
  await manager.ensureInitialized()
  const pinnedId = selection?.modelSourceId
  if (pinnedId && getGroup(pinnedId)) {
    assertEngineSourceCompatible(engineId, { isGroup: true })
    return
  }
  const pinned = pinnedId ? manager.getSourceConfig(pinnedId) : null
  if (pinnedId && !pinned) {
    if (choosingAccount) throw new Error('The selected model account is unavailable. Choose an available account before changing engines.')
    console.warn(`[AgentService] Engine check: selected source ${pinnedId} no longer exists; checking the current source`)
  }
  const source = pinned ?? manager.getCurrentSourceConfig()
  if (!source) return
  const backend = manager.getBackendConfigForSource(source.id, pinned ? selection?.modelId ?? source.model : source.model)
  assertEngineSourceCompatible(engineId, {
    ...source,
    apiType: backend?.apiType ?? source.apiType,
    delegatedAuth: backend?.delegatedAuth,
  })
}
