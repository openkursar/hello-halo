import { isProjectMcpEnabled } from '../../foundation/config.service'
import type { InstalledApp } from '../../../shared/apps/app-types'
import { onConversationDeleted } from '../conversation.service'
import { readProjectMcp, type ProjectMcpSnapshot } from '../project-mcp'
import { getProjectWorkingDir } from '../space.service'

const LOG_TAG = '[Agent][ProjectMcp]'

type Snapshot = ProjectMcpSnapshot['servers']
export interface ProjectMcpConfig {
  servers: Snapshot
  installed: readonly InstalledApp[]
}

const mounted = new WeakMap<object, { names: ReadonlySet<string> }>()
const conversations = new Map<string, { workDir: string; servers: Promise<Snapshot | undefined> }>()

const conversationKey = (spaceId: string, conversationId: string) => JSON.stringify([spaceId, conversationId])
let watchesConversationDeletion = false

export function recordProjectMcpMount(session: object, names: ReadonlySet<string>): void {
  mounted.set(session, { names })
}

export function getProjectMcpMount(session: object) {
  return mounted.get(session)
}

/** Pin even an absent or disabled source; rebuilding the engine is not a new conversation. */
export function conversationProjectMcp(spaceId: string, conversationId: string, workDir: string): Promise<Snapshot | undefined> {
  const key = conversationKey(spaceId, conversationId)
  const previous = conversations.get(key)
  if (previous) return previous.workDir === workDir ? previous.servers : Promise.resolve(undefined)

  const servers = !isProjectMcpEnabled() || getProjectWorkingDir(spaceId) !== workDir
    ? Promise.resolve(undefined)
    : readProjectMcp(workDir).then(result => {
      if (!result.success) {
        if (result.issue !== 'missing') console.warn(`${LOG_TAG} Skipped project MCP file: workspace=${spaceId} reason=${result.issue}`)
        return
      }
      if (getProjectWorkingDir(spaceId) === workDir) return result.data.servers
      console.warn(`${LOG_TAG} Skipped project tools because the workspace folder changed: workspace=${spaceId}`)
    })
  if (!watchesConversationDeletion) {
    onConversationDeleted((deletedSpaceId, deletedId) => { conversations.delete(conversationKey(deletedSpaceId, deletedId)) })
    watchesConversationDeletion = true
  }
  conversations.set(key, { workDir, servers })
  return servers
}
