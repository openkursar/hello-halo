import { buildLocalSessionKey, getAppChatConversationId } from '../../../shared/apps/im-keys'
import { LOCAL_SESSION_CHANNEL, NATIVE_DEFAULT_CHAT_ID, NATIVE_SESSION_CHANNEL } from '../../../shared/types/im-channel'
import { getAppManager } from '../manager'
import { getImSessionRegistry } from './im-session-registry'

export function getOrganizationAppChats(spaceId: string) {
  const manager = getAppManager()
  const registry = getImSessionRegistry()
  const chats = new Map<string, { appId: string; activeAt: number }>()
  if (!manager || !registry) return chats
  const candidates = manager.listAppLocations(spaceId).map(app => app.id)
  if (!candidates.length) return chats
  const installed = new Set(manager.listInstalledPeople(spaceId, candidates))
  for (const { appId, channel, chatId, lastActiveAt } of registry.nativeActivity(installed)) {
    if (channel === LOCAL_SESSION_CHANNEL) {
      chats.set(buildLocalSessionKey(appId, chatId), { appId, activeAt: lastActiveAt })
    } else if (channel === NATIVE_SESSION_CHANNEL && chatId === NATIVE_DEFAULT_CHAT_ID) {
      chats.set(getAppChatConversationId(appId), { appId, activeAt: lastActiveAt })
    }
  }
  return chats
}
