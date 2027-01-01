/**
 * A sender's standing, and which chats a channel instance takes, under the
 * instance's settings as they are now — for an inbound message, and for a
 * reminder that comes due long after the person asked for it. One rule each,
 * so the two can never read the same person or chat differently.
 *
 *   permissionEnabled=false            → everyone is owner (personal use default)
 *   permissionEnabled=true, owners=[]  → everyone is guest, deny-all
 *   permissionEnabled=true, owners=[…] → only listed IDs are owners; others are guests
 */

import type { GuestPolicy, ImChannelInstanceConfig, ImSessionRecord } from '../../../shared/types/im-channel'
import type { ImPermissionContext } from './im-permission-registry'

export function resolveImPermission(
  instanceConfig: Pick<ImChannelInstanceConfig, 'permissionEnabled' | 'owners' | 'guestPolicy'> | undefined,
  senderId: string,
  senderName: string
): ImPermissionContext {
  const permissionEnabled = instanceConfig?.permissionEnabled ?? false
  const owners = permissionEnabled ? instanceConfig?.owners : undefined
  const hasOwnerRestriction = Array.isArray(owners) && owners.length > 0
  return {
    senderId,
    senderName,
    isOwner: !permissionEnabled || (hasOwnerRestriction && owners!.includes(senderId)),
    guestPolicy: currentGuestPolicy(instanceConfig),
    ownerIds: hasOwnerRestriction ? owners! : undefined,
  }
}

/**
 * What a chat's guests may use right now; undefined when the chat has no guest
 * access — then nobody is a guest there, and nothing is lent to one either.
 */
export function currentGuestPolicy(
  instanceConfig: Pick<ImChannelInstanceConfig, 'permissionEnabled' | 'guestPolicy'> | undefined
): GuestPolicy | undefined {
  return instanceConfig?.permissionEnabled ? instanceConfig.guestPolicy : undefined
}

/** Private questions follow the current owner roster, or the selected result recipients without one. */
export function receivesImQuestions(
  config: Pick<ImChannelInstanceConfig, 'id' | 'appId' | 'enabled' | 'permissionEnabled' | 'owners'>,
  session: ImSessionRecord | undefined,
): boolean {
  if (!config.enabled || !session || session.instanceId !== config.id || session.appId !== config.appId ||
    session.source !== 'im' || session.chatType !== 'direct') return false
  return config.permissionEnabled
    ? (config.owners ?? []).includes(session.contactId ?? session.chatId)
    : session.proactive
}

export class ImWakeOutsideScopeError extends Error {
  constructor() {
    super('This chat is outside the current IM reply scope. The team wake was not started.')
  }
}

type ChatSettings = Pick<ImChannelInstanceConfig, 'permissionEnabled' | 'owners' | 'replyScope'> | undefined

/** Permission control is on and no owner is bound yet: everyone is a guest who may do nothing. */
export function isOwnerUnbound(instanceConfig: ChatSettings): boolean {
  return instanceConfig?.permissionEnabled === true &&
    (!Array.isArray(instanceConfig.owners) || instanceConfig.owners.length === 0)
}

/** Whether the reply scope covers chats of this type; an instance from before the setting covers all. */
export function replyScopeCovers(instanceConfig: ChatSettings, chatType: 'direct' | 'group'): boolean {
  const scope = instanceConfig?.replyScope ?? 'all'
  return scope === 'all' || scope === chatType
}

/**
 * Whether the instance takes a turn in a chat that no new message started — a
 * reminder coming due. Refused wherever an inbound message of that chat type
 * is refused before its sender counts: outside the reply scope, and in a group
 * while no owner is bound. A private chat with no owner bound is taken, as a
 * message there is; its sender is a guest until someone claims the instance.
 */
export function instanceTakesChat(instanceConfig: ChatSettings, chatType: 'direct' | 'group'): boolean {
  if (chatType === 'group' && isOwnerUnbound(instanceConfig)) return false
  return replyScopeCovers(instanceConfig, chatType)
}
