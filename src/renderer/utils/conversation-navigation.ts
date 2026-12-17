/**
 * Cross-surface conversation navigation.
 *
 * Every surface that links into the main conversation board — the task panel,
 * cross-conversation provenance links, the space resource rail, a bot's session
 * browser — needs the same two moves: switch space first when the target lives
 * elsewhere, and always land on the space view, because a caller outside it
 * would otherwise select a conversation without showing it.
 *
 * Kept out of the PulseList component module so a non-component caller never
 * has to import a component to navigate.
 */

import { api } from '../api'
import { knownAppChatSessions, latestHaloChatId } from '../stores/app-chat-sessions'
import { useAppStore } from '../stores/app.store'
import { useChatStore } from '../stores/chat.store'
import { useCollabMemberViewStore } from '../stores/collab-member-view.store'
import { useSpaceStore } from '../stores/space.store'
import { deriveSkillCommand } from './skill-command'
import { resolveStoreTargetSpace } from './store-target-space'

export function navigateToConversation(spaceId: string, conversationId: string) {
  const chatStore = useChatStore.getState()
  const currentSpaceId = chatStore.currentSpaceId

  useAppStore.getState().navigate('space')

  if (currentSpaceId === spaceId) {
    chatStore.selectConversation(conversationId)
    return
  }

  const spaceStore = useSpaceStore.getState()
  const targetSpace = spaceStore.haloSpace?.id === spaceId
    ? spaceStore.haloSpace
    : spaceStore.spaces.find(s => s.id === spaceId)

  if (!targetSpace) return

  // Set flag for SpacePage to consume after it finishes loading conversations
  useChatStore.setState({ pendingPulseNavigation: conversationId })

  // Switch space — SpacePage's initSpace will pick up the flag and call selectConversation
  spaceStore.setCurrentSpace(targetSpace)
}

/**
 * Navigate to a digital-human conversation, handling cross-space switching
 * exactly like navigateToConversation above, but landing on the app-chat
 * link (selectAppChatConversation) instead of a regular conversation.
 *
 * @param appSpaceId - The digital human's home space.
 */
export function navigateToAppChat(appSpaceId: string, appId: string, conversationId: string) {
  const chatStore = useChatStore.getState()
  useAppStore.getState().navigate('space')

  if (chatStore.currentSpaceId === appSpaceId) {
    chatStore.selectAppChatConversation(appSpaceId, appId, conversationId)
    return
  }

  const spaceStore = useSpaceStore.getState()
  const targetSpace = spaceStore.haloSpace?.id === appSpaceId
    ? spaceStore.haloSpace
    : spaceStore.spaces.find(s => s.id === appSpaceId)
  if (!targetSpace) return

  useChatStore.setState({ pendingAppChatNavigation: { appId, conversationId } })
  spaceStore.setCurrentSpace(targetSpace)
}

/**
 * "Use" an installed skill: open the space it is installed in (the current,
 * first or built-in space for a global skill) with its slash command waiting
 * in that space's composer.
 */
export function openSkillInComposer(skill: { spaceId: string | null; name: string; description?: string }) {
  const spaceStore = useSpaceStore.getState()
  const target = resolveStoreTargetSpace(skill.spaceId, spaceStore)
  if (target) {
    spaceStore.setCurrentSpace(target)
    void spaceStore.refreshCurrentSpace()
    const command = deriveSkillCommand(skill.name)
    useChatStore.setState({
      pendingComposerInput: {
        spaceId: target.id,
        text: `${command} `,
        preserveDraft: true,
        // Shown whether or not the space's session has announced this command itself.
        slashPreview: { command, label: command.slice(1), description: skill.description },
      },
    })
  }
  useAppStore.getState().navigate('space')
}

/**
 * Start a conversation with one digital human and return its conversationId,
 * or null when the backend refused or the call failed (logged here, so every
 * caller reports a failure the same way).
 *
 * The single place the renderer creates a digital-human session: a digital
 * human's "new conversation" action, and every entry point that continues one
 * (see {@link continueDigitalHumanConversation}) when it has none, all mean the
 * same thing and must not each evolve their own request.
 */
export async function startDigitalHumanConversation(appId: string): Promise<string | null> {
  try {
    const result = await api.appSessionCreate(appId)
    if (result.success && result.data?.conversationId) return result.data.conversationId
    console.warn('[ConversationNavigation] Conversation creation refused', { appId, error: result.error })
  } catch (error) {
    console.warn('[ConversationNavigation] Conversation creation failed', { appId, error })
  }
  return null
}

const openingChats = new Map<string, Promise<boolean>>()

/**
 * Its most recent Halo chat, from the records the conversation lists already
 * hold; null when it has none, `unknown` when they could not be read.
 */
async function latestDigitalHumanConversation(appId: string): Promise<string | null | 'unknown'> {
  const sessions = await knownAppChatSessions()
  return sessions ? latestHaloChatId(sessions, appId) : 'unknown'
}

/**
 * The conversation to talk to a digital human in: its most recent Halo chat, or
 * a new one when it has none. Every way of turning to a digital human — Chat,
 * the input's recipient picker, an "@" mention — continues it; only an explicit
 * "new conversation" starts another.
 */
export async function continueDigitalHumanConversation(appId: string): Promise<string | null> {
  const latest = await latestDigitalHumanConversation(appId)
  if (latest === 'unknown') {
    // Deliberate: starting one is what these entry points did before they continued the latest.
    console.warn('[ConversationNavigation] Could not read existing conversations; starting a new one', { appId })
  }
  return (latest === 'unknown' ? null : latest) ?? await startDigitalHumanConversation(appId)
}

/**
 * "Chat" with a digital human: open its most recent conversation on the main
 * board, or start one when it has none. `newConversation` always starts one.
 * Repeat calls for the same digital human while one is still being opened
 * share it, so a double-click doesn't leave an extra empty session behind.
 *
 * Returns false when no conversation could be created.
 */
export function openDigitalHumanChat(
  appId: string,
  appSpaceId: string,
  { newConversation = false }: { newConversation?: boolean } = {}
): Promise<boolean> {
  const pending = openingChats.get(appId)
  if (pending) return pending
  const opening = (async () => {
    const conversationId = newConversation
      ? await startDigitalHumanConversation(appId)
      : await continueDigitalHumanConversation(appId)
    if (!conversationId) return false
    navigateToAppChat(appSpaceId, appId, conversationId)
    return true
  })().finally(() => openingChats.delete(appId))
  openingChats.set(appId, opening)
  return opening
}

/** The parts of a global-search hit that decide which conversation it lands in. */
export interface SearchResultTarget {
  spaceId: string
  conversationId: string
  messageId: string
  kind?: 'chat' | 'digital-human'
  appId?: string
}

/**
 * Open the conversation a search hit lives in, with the hit's message loaded.
 * The caller has already switched to the hit's space. A space conversation is
 * selected whole; a digital human's is opened on the main board and, being
 * paged, widened back to the hit — however far back it is.
 */
export async function openSearchResultConversation(result: SearchResultTarget): Promise<void> {
  const chat = useChatStore.getState()
  await chat.loadConversations(result.spaceId)

  const memberView = useCollabMemberViewStore.getState()
  if (memberView.view?.conversationId === result.conversationId) memberView.close()
  if (result.kind === 'digital-human' && result.appId) {
    chat.selectAppChatConversation(result.spaceId, result.appId, result.conversationId)
    await chat.ensureMessageLoaded(result.conversationId, result.messageId)
    return
  }
  await chat.selectConversation(result.conversationId)
}
