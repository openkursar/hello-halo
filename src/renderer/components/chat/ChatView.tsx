/**
 * Chat View - the one chat page, for space conversations and digital-human
 * conversations alike.
 *
 * What differs between the two is decided by the chat store's conversation
 * sources, not here; this component only reads the conversation on screen
 * (`selectActiveConversationId`) and a few presentation flags derived from its
 * kind (composer placeholder, hidden capability controls, header of the empty
 * state). Uses session-based state for multi-conversation support and supports
 * onboarding mode with mock AI response.
 *
 * Layout modes:
 * - Full width (isCompact=false): Centered content with max-width
 * - Compact mode (isCompact=true): Sidebar-style when Canvas is open
 */

import { forwardRef, useState, useCallback, useEffect, useRef, useMemo } from 'react'
import { ConversationRemindersMark } from '../apps/ConversationReminders'
import { useShallow } from 'zustand/react/shallow'
import type { ComponentType, ReactNode } from 'react'
import { SquareCheckBig, Code, Bot, FileText, BookOpen, AlertCircle } from 'lucide-react'
import brandMarkAnimated from '../../assets/brand/halo-mark-animated.svg'
import { useSpaceStore } from '../../stores/space.store'
import { useAppStore } from '../../stores/app.store'
import { ModelSelector } from '../ai-config/ModelSelector'
import { QuotaPill } from '../ai-config/QuotaPill'
import { OrgSignInStatus } from '../org-sign-in/OrgSignInStatus'
import { OrgSignInHomeLine } from '../org-sign-in/OrgSignInHomeLine'
import { useChatStore, selectActiveConversationId, conversationKind, digitalHumanAppId } from '../../stores/chat.store'
import { useAppsStore } from '../../stores/apps.store'
import { useOnboardingStore } from '../../stores/onboarding.store'
import { useTaskPanelStore } from '../../stores/taskPanel.store'
import { useCollabMemberViewStore, type CollabMemberFocus } from '../../stores/collab-member-view.store'
import { MessageList } from './MessageList'
import type { MessageListHandle, MessageListProps } from './MessageList'
import { InputArea } from './InputArea'
import { EngineRecoveryNotice } from '../settings/EngineRecoveryNotice'
import { GroupSwitchNotice } from '../ai-groups/GroupSwitchNotice'
import { TokenCostContext } from './token-cost-context'
import { useActiveGroup } from '../../hooks/useActiveGroup'
import { useActiveModelTarget } from '../../hooks/useActiveModelTarget'
import { useSelectionAcceptsImages } from '../../hooks/useSelectionAcceptsImages'
import { useConversationMentionCandidates } from './cross-conversation'
import { ScrollToBottomButton } from './ScrollToBottomButton'
import { AutomationAvatar } from '../apps/AutomationAvatar'
import {
  ONBOARDING_ARTIFACT_NAME,
  getOnboardingAiResponse,
  getOnboardingHtmlArtifact,
  getOnboardingPrompt,
} from '../onboarding/onboardingData'
import { api } from '../../api'
import { orgSignInOffered } from '../../api/enterprise-identity.api'
import { useConversationDetail } from '../../hooks/useConversationDetail'
import { useConversationEngineId } from '../../hooks/useConversationEngine'
import { useEngineCapabilities } from '../../stores/engine.store'
import { useVisibleConversation } from '../../hooks/useVisibleConversation'
import type { ImageAttachment, Thought } from '../../types'
import type { SlashCommandItem } from '../../types/slash-command'
import { useTranslation, getCurrentLanguage } from '../../i18n'
import { ClearChatControl } from './ClearChatControl'
import { useWsRecovery } from '../../hooks/useWsRecovery'
import { useSpaceDigitalHumans } from '../../hooks/useSpaceDigitalHumans'
import { resolveSpecI18n } from '../../utils/spec-i18n'
import { getAppChatConversationId } from '../../api/_shared'
import type { DigitalHumanSelectorConfig } from './DigitalHumanSelector'
import { countTaskItems, useTaskItems } from '../../stores/task.store'
import {
  capCount,
  markEntry,
  noteTurnSent,
  peekEntry,
  setComposerOrigin,
  trackHome,
  trackHomeOnce,
} from '../../services/home-telemetry'
import { useGoalComposer } from '../goal'
import { ConversationReferenceScope } from '../references'
import { useActiveConversationTitle } from '../../hooks/useActiveConversationTitle'
import { showsMessageList } from './conversation-body'
import type { GoalInput } from '../../../shared/types/goal'
import type { ContentReference } from '../../../shared/types/content-reference'
import { isConversationCollabEnabled } from '../../../shared/apps/app-types'

interface ChatViewProps {
  isCompact?: boolean
  isVisible?: boolean
  promptSlot?: HTMLElement | null
  collaboration: {
    Bar: ComponentType<{ spaceId: string; conversationId?: string; onOpenMember: (appId: string, focus?: CollabMemberFocus) => void }>
    MemberView: ComponentType<{ spaceId: string; conversationId: string; appId: string; focus?: CollabMemberFocus; onSelect: (appId: string) => void; onReturn: () => void }>
  }
}

export function ChatView({ isCompact = false, isVisible = true, collaboration, promptSlot }: ChatViewProps) {
  const { Bar: TeamCollabBar, MemberView: TeamCollabMemberView } = collaboration
  const { t } = useTranslation()
  const { currentSpace } = useSpaceStore()
  // Subscriptions are per field on purpose. The chat store is the shared
  // real-time bus for every conversation in the app — digital humans and team
  // members included — so subscribing to the whole store would re-render this
  // whole page on every token of every background turn. Actions are stable
  // references; only the fields read below can trigger a render, and the live
  // turn arrives through `session` further down.
  const sessionInitInfo = useChatStore(s => s.sessionInitInfo)
  const sendMessage = useChatStore(s => s.sendMessage)
  const stopGeneration = useChatStore(s => s.stopGeneration)
  const injectMessage = useChatStore(s => s.injectMessage)
  const continueAfterInterrupt = useChatStore(s => s.continueAfterInterrupt)
  const answerQuestion = useChatStore(s => s.answerQuestion)
  const loadMessageThoughts = useChatStore(s => s.loadMessageThoughts)
  const loadEarlierMessages = useChatStore(s => s.loadEarlierMessages)
  const refreshConversation = useChatStore(s => s.refreshConversation)
  const openConversation = useChatStore(s => s.openConversation)
  const currentSpaceId = useChatStore(s => s.currentSpaceId)
  const selectAppChatConversation = useChatStore(s => s.selectAppChatConversation)
  const clearAppChatSelection = useChatStore(s => s.clearAppChatSelection)

  // ── Digital-human selection ──
  const selectedAppChat = useChatStore(
    s => (currentSpaceId ? s.spaceStates.get(currentSpaceId)?.selectedAppChat ?? null : null)
  )
  const activeConversationId = useChatStore(selectActiveConversationId)
  useVisibleConversation(isVisible ? activeConversationId : null)
  const isDigitalHuman = !!activeConversationId && conversationKind(activeConversationId) === 'digital-human'
  const activeConversationTitle = useActiveConversationTitle()
  // A group has no single account whose quota the pill could show.
  const runsOnGroup = useActiveGroup() !== null
  const modelTarget = useActiveModelTarget()
  const acceptsImages = useSelectionAcceptsImages(modelTarget.kind === 'conversation' ? modelTarget.conversation : modelTarget)
  // String identity, so this only re-renders when the selection changes.
  const currentSourceId = useAppStore(state => {
    const src = state.config?.aiSources
    return src?.version === 2 && src.currentId && src.sources.some(s => s.id === src.currentId)
      ? src.currentId
      : undefined
  })
  const activeAppId = activeConversationId ? digitalHumanAppId(activeConversationId) : null
  const activeApp = useAppsStore(s => activeAppId ? s.apps.find(app => app.id === activeAppId) : undefined)
  const engineId = useConversationEngineId(activeConversationId, currentSpaceId, activeApp?.userOverrides.engineId)
  const requestedEngine = useChatStore(state => activeConversationId ? state.conversationCache.get(activeConversationId)?.engineOverride : undefined)
  const activeAppName = activeApp ? resolveSpecI18n(activeApp.spec, getCurrentLanguage()).name || activeApp.id : undefined
  // The roster, not the conversation list: a digital human you have never
  // talked to has no conversation rows but still has to be selectable.
  const spaceDigitalHumans = useSpaceDigitalHumans(currentSpaceId ?? null)
  const digitalHumanOptions = useMemo(
    () => spaceDigitalHumans.map(app => ({
      appId: app.id,
      name: resolveSpecI18n(app.spec, getCurrentLanguage()).name || app.id,
      status: app.status ?? 'active',
    })),
    [spaceDigitalHumans]
  )

  // Onboarding state
  const {
    isActive: isOnboarding,
    currentStep,
    nextStep,
    setMockAnimating,
    setMockThinking,
    isMockAnimating,
    isMockThinking
  } = useOnboardingStore()

  // Mock onboarding state
  const [mockUserMessage, setMockUserMessage] = useState<string | null>(null)
  const [mockAiResponse, setMockAiResponse] = useState<string | null>(null)
  const [mockStreamingContent, setMockStreamingContent] = useState<string>('')
  // Sibling candidate source for the same @ menu: conversations in this space
  const mentionConversations = useConversationMentionCandidates()

  // Clear mock state when onboarding completes
  useEffect(() => {
    if (!isOnboarding) {
      setMockUserMessage(null)
      setMockAiResponse(null)
      setMockStreamingContent('')
    }
  }, [isOnboarding])

  const messageListRef = useRef<MessageListHandle>(null)

  const collabView = useCollabMemberViewStore(state => state.view)
  const collabMemberAppId = collabView && collabView.conversationId === activeConversationId ? collabView.appId : null
  const openCollabMember = useCallback((appId: string, focus?: CollabMemberFocus) => {
    if (activeConversationId) useCollabMemberViewStore.getState().open(activeConversationId, appId, focus)
  }, [activeConversationId])
  const closeCollabMember = useCollabMemberViewStore(state => state.close)

  // Scroll-to-bottom button visibility — driven by MessageList's at-bottom state
  const [showScrollButton, setShowScrollButton] = useState(false)
  const handleAtBottomStateChange = useCallback((atBottom: boolean) => {
    setShowScrollButton(!atBottom)
  }, [])

  // Handle search result navigation - scroll to message and highlight search term.
  // MessageList mounts the message if it is in unloaded history, then the
  // highlight is applied to its DOM once rendered.
  useEffect(() => {
    const handleNavigateToMessage = (event: Event) => {
      const customEvent = event as CustomEvent<{ messageId: string; query: string }>
      const { messageId, query } = customEvent.detail

      console.log(`[ChatView] Attempting to navigate to message: ${messageId}`)

      // Remove previous highlights from all messages
      document.querySelectorAll('.search-highlight').forEach(el => {
        el.classList.remove('search-highlight')
      })
      document.querySelectorAll('.search-term-highlight').forEach(el => {
        const textNode = document.createTextNode(el.textContent || '')
        el.replaceWith(textNode)
      })

      if (!messageListRef.current?.scrollToMessage(messageId, 'smooth')) {
        console.warn(`[ChatView] Message not found in transcript for ID: ${messageId}`)
        return
      }

      // Wait for the message to mount and scroll into place, then apply DOM highlighting
      const applyHighlight = (retries = 0) => {
        const messageElement = document.querySelector(`[data-message-id="${messageId}"]`)
        if (!messageElement) {
          if (retries < 10) {
            setTimeout(() => applyHighlight(retries + 1), 100)
          } else {
            console.warn(`[ChatView] Message element not found after scrollToIndex for ID: ${messageId}`)
          }
          return
        }

        console.log(`[ChatView] Found message element, highlighting`)

        // Add highlight animation
        messageElement.classList.add('search-highlight')
        setTimeout(() => {
          messageElement.classList.remove('search-highlight')
        }, 2000)

        // Highlight search terms in the message (simple text highlight)
        const contentElement = messageElement.querySelector('[data-message-content]')
        if (contentElement && query) {
          try {
            const regex = new RegExp(`(${query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, 'gi')
            const originalHTML = contentElement.innerHTML

            if (!originalHTML.includes('search-term-highlight')) {
              contentElement.innerHTML = originalHTML.replace(
                regex,
                '<mark class="search-term-highlight bg-yellow-400/30 font-semibold rounded px-0.5">$1</mark>'
              )
              console.log(`[ChatView] Highlighted search term: "${query}"`)
            }
          } catch (error) {
            console.error(`[ChatView] Error highlighting search term:`, error)
          }
        }
      }

      // Small delay to allow the scroll to start and the row to render
      setTimeout(() => applyHighlight(), 150)
    }

    // Clear all search highlights when requested
    const handleClearHighlights = () => {
      console.log(`[ChatView] Clearing all search highlights`)
      document.querySelectorAll('.search-highlight').forEach(el => {
        el.classList.remove('search-highlight')
      })
      document.querySelectorAll('.search-term-highlight').forEach(el => {
        const textNode = document.createTextNode(el.textContent || '')
        el.replaceWith(textNode)
      })
    }

    window.addEventListener('search:navigate-to-message', handleNavigateToMessage)
    window.addEventListener('search:clear-highlights', handleClearHighlights)
    return () => {
      window.removeEventListener('search:navigate-to-message', handleNavigateToMessage)
      window.removeEventListener('search:clear-highlights', handleClearHighlights)
    }
  }, [])

  // The conversation on screen and the low-frequency state of its live turn.
  // Tokens and steps are read by `LiveTranscript`, so a streaming reply never
  // re-renders this page or the composer.
  const currentConversation = useChatStore(s =>
    activeConversationId ? s.conversationCache.get(activeConversationId) ?? null : null
  )
  const isLoadingConversation = useChatStore(s => s.isLoadingConversation)
  const loadError = useChatStore(s => activeConversationId ? s.conversationLoadErrors.get(activeConversationId) ?? null : null)
  const { isGenerating, canAdd, isThinking, compactInfo, error, errorType, workDirIssue, pendingQuestion, hasStreamingContent } = useChatStore(
    useShallow(s => {
      const live = s.sessions.get(activeConversationId ?? '')
      return {
        isGenerating: live?.isGenerating ?? false,
        canAdd: live?.inputTurnId !== null && !live?.stopRequested,
        isThinking: live?.isThinking ?? false,
        compactInfo: live?.compactInfo ?? null,
        error: live?.error ?? null,
        errorType: live?.errorType ?? null,
        workDirIssue: live?.workDirIssue ?? null,
        pendingQuestion: live?.pendingQuestion ?? null,
        hasStreamingContent: !!live?.streamingContent,
      }
    })
  )

  // Main streams a conversation's full detail only while a view retains it;
  // every other conversation arrives as status events.
  useConversationDetail(activeConversationId)

  // A conversation on screen that is not in the cache (evicted, never read, or
  // landed on without a read — the next one after a delete, the regular
  // conversation behind a digital human) is read in here, whatever brought it on
  // screen. Reads are deduplicated by the backend, and a failed one shows its
  // error with a retry instead of retrying here.
  const isUncached = !!activeConversationId && !currentConversation && !loadError
  useEffect(() => {
    if (isUncached && activeConversationId) void openConversation(activeConversationId)
  }, [isUncached, activeConversationId, openConversation])

  // Until that read lands the page says it is loading, never "no messages yet".
  const isLoading = isUncached || (isLoadingConversation && !currentConversation)

  // Lazy loader for a message's separated thoughts, bound to the active
  // space + conversation ids. Passed to MessageList's thoughtsLoader prop.
  const thoughtsLoader = useCallback(
    (messageId: string) =>
      currentSpaceId && activeConversationId
        ? loadMessageThoughts(currentSpaceId, activeConversationId, messageId)
        : Promise.resolve([]),
    [loadMessageThoughts, currentSpaceId, activeConversationId]
  )

  // Older messages exist beyond what is loaded (digital-human transcripts are paged).
  const hasEarlier = !!currentConversation?.earlier?.hasMore
  const handleLoadEarlier = useCallback(() => {
    if (activeConversationId) void loadEarlierMessages(activeConversationId)
  }, [activeConversationId, loadEarlierMessages])

  // Events during a dropped connection are gone: re-read what is on screen.
  useWsRecovery(useCallback(() => {
    if (activeConversationId) void refreshConversation(activeConversationId)
  }, [activeConversationId, refreshConversation]))

  // ── Digital-human selector wiring ──
  // Locking reads the active conversation's own session so switching is
  // blocked mid-reply no matter which side (Halo or a digital human) is
  // currently generating.
  const digitalHumanSelectorLocked = useChatStore(s => {
    const active = s.sessions.get(activeConversationId ?? '')
    return !!active && (active.isGenerating || active.queuedMessages.length > 0)
  })
  const selectedAppId = selectedAppChat?.appId ?? null
  const digitalHumanSelector = useMemo<DigitalHumanSelectorConfig | undefined>(() => currentSpaceId ? {
    current: selectedAppId,
    currentName: activeAppId === selectedAppId ? activeAppName : undefined,
    options: digitalHumanOptions,
    locked: digitalHumanSelectorLocked,
    onChange: (appId, conversationId) => {
      trackHome('home.composer.recipient.switch', {
        to: appId ? 'digital_human' : 'halo',
        appId: appId ?? undefined,
        surface: 'selector',
        entry: peekEntry(),
      })
      if (appId === null) {
        void clearAppChatSelection(currentSpaceId)
      } else {
        selectAppChatConversation(currentSpaceId, appId, conversationId ?? getAppChatConversationId(appId))
      }
    },
  } : undefined, [currentSpaceId, selectedAppId, activeAppId, activeAppName, digitalHumanOptions, digitalHumanSelectorLocked, clearAppChatSelection, selectAppChatConversation])

  const composerEngineId = isGenerating ? engineId : (isDigitalHuman ? activeApp?.userOverrides.engineId : requestedEngine) ?? engineId
  const composerEngineCapabilities = useEngineCapabilities(composerEngineId)
  const engineSupportsOcr = composerEngineCapabilities?.features.mcp === true
  const imagesUnsupported = !acceptsImages && composerEngineCapabilities?.features.mcp === false
  const sendWithGoal = useCallback(
    (content: string, images: ImageAttachment[] | undefined, thinkingEnabled: boolean, goal: GoalInput, references?: ContentReference[]) =>
      sendMessage(content, images, thinkingEnabled, { goal, ...(references?.length ? { references } : {}) }),
    [sendMessage]
  )
  // Goals belong to space conversations; a digital human keeps none.
  const goalComposer = useGoalComposer({
    engineId: composerEngineId,
    spaceId: currentSpaceId,
    conversationId: isDigitalHuman ? null : activeConversationId,
    draftKey: activeConversationId ?? undefined,
    isGenerating,
    send: sendWithGoal,
  })

  // Build the slash-command list for the autocomplete menu.
  // Only reads from SDK slash_commands array.
  // Commands are categorized as 'skill' if they appear in the skills array, otherwise 'builtin'.
  const slashCommands = useMemo<SlashCommandItem[]>(() => {
    const initInfo = activeConversationId ? sessionInitInfo.get(activeConversationId) : null

    const items: SlashCommandItem[] = []
    const itemsByCommand = new Map<string, SlashCommandItem>()

    const addItem = (item: SlashCommandItem) => {
      if (!itemsByCommand.has(item.command)) {
        itemsByCommand.set(item.command, item)
        items.push(item)
      }
    }

    // SDK slash_commands - categorize based on skills array
    if (initInfo?.slashCommands) {
      const skillsSet = new Set(initInfo.skills || [])

      initInfo.slashCommands.forEach((cmd) => {
        const category = skillsSet.has(cmd) ? 'skill' : 'builtin'
        addItem({
          id: `${category}-${cmd}`,
          command: `/${cmd}`,
          label: cmd,
          category,
        })
      })
    }

    return items
  }, [sessionInitInfo, activeConversationId])

  const onboardingPrompt = getOnboardingPrompt(t)
  const onboardingResponse = getOnboardingAiResponse(t)
  const onboardingHtml = getOnboardingHtmlArtifact(t)

  // Handle mock onboarding send
  const handleOnboardingSend = useCallback(async () => {
    if (!currentSpace) return

    // Step 1: Show user message immediately
    setMockUserMessage(onboardingPrompt)

    // Step 2: Start "thinking" phase (2.5 seconds) - no spotlight during this time
    setMockThinking(true)
    setMockAnimating(true)
    await new Promise(resolve => setTimeout(resolve, 2000))
    setMockThinking(false)

    // Step 3: Stream mock AI response
    const response = onboardingResponse
    for (let i = 0; i <= response.length; i++) {
      setMockStreamingContent(response.slice(0, i))
      await new Promise(resolve => setTimeout(resolve, 15))
    }

    // Step 4: Complete response
    setMockAiResponse(response)
    setMockStreamingContent('')

    // Step 5: Write the actual HTML file to disk BEFORE stopping animation
    // This ensures the file exists when ArtifactRail tries to load it
    try {
      await api.writeOnboardingArtifact(
        currentSpace.id,
        ONBOARDING_ARTIFACT_NAME,
        onboardingHtml
      )

      // Also save the conversation to disk
      await api.saveOnboardingConversation(currentSpace.id, onboardingPrompt, onboardingResponse)

      // Small delay to ensure file system has synced
      await new Promise(resolve => setTimeout(resolve, 200))
    } catch (err) {
      console.error('Failed to write onboarding artifact:', err)
    }

    // Step 6: Animation done
    // Note: Don't call nextStep() here - it's already called by Spotlight's handleHoleClick
    // We just need to stop the animation so the Spotlight can show the artifact
    setMockAnimating(false)
  }, [currentSpace, onboardingHtml, onboardingPrompt, onboardingResponse, setMockAnimating, setMockThinking])

  // Handle send (with optional images for multi-modal messages, optional thinking mode)
  const handleSend = useCallback(async (
    content: string,
    images?: ImageAttachment[],
    thinkingEnabled?: boolean,
    options?: { references?: ContentReference[] }
  ) => {
    // In onboarding mode, intercept and play mock response
    if (isOnboarding && currentStep === 'send-message') {
      handleOnboardingSend()
      return
    }

    // Can send with text, images, or only the places the user pointed at
    const references = options?.references?.length ? options.references : undefined
    // Not sent: false has the composer put back what it took.
    if ((!content.trim() && (!images || images.length === 0) && !references) || isGenerating) return false

    if (activeConversationId) noteTurnSent(activeConversationId, isDigitalHuman ? 'digital_human' : 'halo')
    // Sending returns the reader to the end, wherever they were reading.
    messageListRef.current?.scrollToBottom('auto')
    return sendMessage(content, images, thinkingEnabled, references ? { references } : undefined)
  }, [isOnboarding, currentStep, handleOnboardingSend, isGenerating, activeConversationId, isDigitalHuman, sendMessage])

  // Handle stop - stops the current conversation's generation
  const handleStop = useCallback(async () => {
    if (activeConversationId) {
      await stopGeneration(activeConversationId)
    }
  }, [activeConversationId, stopGeneration])

  const handleInject = useCallback(async (content: string, references?: ContentReference[], images?: ImageAttachment[]) => {
    // Not added: false has the composer put back what it took.
    if (!activeConversationId) return false
    return injectMessage(activeConversationId, content, references, images)
  }, [activeConversationId, injectMessage])


  // Combine real messages with mock onboarding messages
  const realMessages = currentConversation?.messages || []
  const displayMessages = mockUserMessage
    ? [
        ...realMessages,
        { id: 'onboarding-user', role: 'user' as const, content: mockUserMessage, timestamp: new Date().toISOString() },
        ...(mockAiResponse
          ? [{ id: 'onboarding-ai', role: 'assistant' as const, content: mockAiResponse, timestamp: new Date().toISOString() }]
          : [])
      ]
    : realMessages

  const displayIsGenerating = isMockAnimating || isGenerating
  const displayIsThinking = isMockThinking || isThinking
  const hasMessages = showsMessageList({
    messageCount: displayMessages.length,
    hasStreamingContent: !!mockStreamingContent || hasStreamingContent,
    isThinking: displayIsThinking,
    error,
  })

  // Track previous compact state for smooth transitions
  const prevCompactRef = useRef(isCompact)
  const isTransitioningLayout = prevCompactRef.current !== isCompact

  useEffect(() => {
    prevCompactRef.current = isCompact
  }, [isCompact])

  // Full-takeover empty state: composer and suggestions centered on screen,
  // no docked input below — matches the prototype, where the composer only
  // sinks to a bottom dock once the first message is sent. Loading, compact
  // (canvas-open) and digital-human conversations keep the docked-input layout.
  const isFullTakeoverEmpty = !isCompact && !hasMessages && !isLoading && !isDigitalHuman

  const composerPlaceholder = isDigitalHuman
    ? (activeAppName ? t('Chat with {{name}}...', { name: activeAppName }) : t('Chat with this App...'))
    : isCompact ? t('Continue conversation...') : (currentSpace?.isTemp ? t('Say something to Halo...') : undefined)

  // Built once and handed to whichever position needs it (docked at the
  // bottom, or centered inline in the full-takeover empty state) — only one
  // of those two ever mounts at a time, so there's no duplicate instance,
  // just two possible slots for the same props. The key follows the
  // conversation, never its loading state, so opening one does not rebuild the
  // composer (and lose focus).
  // Next to send, where the choice applies (the model of this conversation, or
  // the digital human's own, read-only).
  const sendControls = (
    <>
      <QuotaPill sourceId={runsOnGroup ? undefined : currentSourceId} />
      <ModelSelector />
    </>
  )
  // After Knowledge: what the organization sign-in opens, in builds that offer it.
  const orgTools = orgSignInOffered() ? <OrgSignInStatus /> : undefined

  const inputArea = (
    <>
    <EngineRecoveryNotice engineId={composerEngineId} spaceId={currentSpaceId} failure={errorType === 'engine_unavailable' ? error : null} />
    <div className={isCompact ? 'px-3' : 'px-6'}>
      <div className="mx-auto w-full max-w-chat">
        <GroupSwitchNotice />
      </div>
    </div>
    {isFullTakeoverEmpty && <OrgSignInHomeLine />}
    <InputArea
      key={activeConversationId ?? 'none'}
      onSend={handleSend}
      onInject={canAdd ? handleInject : undefined}
      recoverAdditions
      onStop={handleStop}
      isGenerating={isGenerating}
      placeholder={composerPlaceholder}
      isCompact={isCompact}
      slashCommands={slashCommands}
      mentionSpaceId={currentSpace?.id}
      // A digital human's tools and knowledge live in its own settings; it can
      // only act on a reference to another conversation once collaboration is on.
      mentionConversations={isDigitalHuman && !(activeApp && isConversationCollabEnabled(activeApp)) ? undefined : mentionConversations}
      hideToolsetControls={isDigitalHuman}
      hideKnowledgeControls={isDigitalHuman}
      standalone={isFullTakeoverEmpty}
      digitalHumanSelector={digitalHumanSelector}
      draftKey={activeConversationId ?? undefined}
      goal={goalComposer}
      toolbarSlot={orgTools}
      sendSlot={sendControls}
      leadingSlot={isDigitalHuman && activeAppId && activeConversationId ? <ConversationRemindersMark appId={activeAppId} conversationId={activeConversationId} /> : undefined}
      imagesViaOcr={!acceptsImages && engineSupportsOcr}
      imagesUnsupported={imagesUnsupported}
    />
    </>
  )

  if (isFullTakeoverEmpty) {
    return (
      <div className="flex-1 flex flex-col h-full bg-background" data-chat-area>
        <EmptyState
          conversationId={activeConversationId}
          // Prototype's chips fill the composer, they don't send — the user
          // reviews/edits the canned prompt before deciding to send it.
          onSuggestion={(prompt) => {
            if (currentSpaceId) useChatStore.setState({ pendingComposerInput: { spaceId: currentSpaceId, text: prompt } })
          }}
          composer={inputArea}
        />
      </div>
    )
  }

  return (
    <div
      className={`
        flex-1 flex flex-col h-full
        transition-[padding] duration-300 ease-out
        ${isCompact ? 'bg-background/50' : 'bg-background'}
      `}
      data-chat-area
    >
      {collabMemberAppId && currentSpaceId && activeConversationId ? (
        <TeamCollabMemberView spaceId={currentSpaceId} conversationId={activeConversationId} appId={collabMemberAppId} focus={collabView?.focus}
          onSelect={openCollabMember} onReturn={closeCollabMember} />
      ) : <>
      {/* Messages area wrapper - relative for button positioning */}
      <div className="flex-1 relative overflow-hidden">
        {/* MessageList owns the scroll container. This wrapper itself isn't
            remounted on conversation switch (only its children are, via
            MessageList's own `key`), so the entrance animation plays once when
            the chat page first mounts — not on every switch. A transform on an
            ancestor doesn't affect the scroller's scrollHeight/clientHeight. */}
        <div
          className={`
            h-full animate-fade-up
            ${isLoading || loadError || !hasMessages ? (isCompact ? 'px-3' : 'px-6') : ''}
          `}
        >
          {isLoading ? (
            <LoadingState />
          ) : loadError && !currentConversation ? (
            <LoadFailedState
              message={loadError}
              onRetry={activeConversationId ? () => void openConversation(activeConversationId) : undefined}
            />
          ) : !hasMessages ? (
            <EmptyState
              isCompact
              message={isDigitalHuman
                ? (activeAppName
                  ? t('Send a message to start chatting with {{name}}', { name: activeAppName })
                  : t('Send a message to start chatting with this App'))
                : undefined}
              avatarName={isDigitalHuman ? activeAppName : undefined}
            />
          ) : (
            // Replies here can be pointed at, and their file mentions open in the canvas.
            <ConversationReferenceScope
              conversationId={activeConversationId}
              conversationTitle={activeConversationTitle ?? ''}
              spaceId={currentSpaceId}
              baseDir={currentSpace ? currentSpace.workingDir || currentSpace.path : undefined}
            >
              <LiveTranscript
                key={activeConversationId ?? 'empty'}
                ref={messageListRef}
                costShown={!runsOnGroup}
                conversationId={activeConversationId ?? undefined}
                thoughtsLoader={thoughtsLoader}
                messages={displayMessages}
                mockStreamingContent={mockStreamingContent}
                isGenerating={displayIsGenerating}
                isThinking={displayIsThinking}
                compactInfo={compactInfo}
                error={error}
                errorType={errorType}
                workDirIssue={workDirIssue}
                engineNoticeShown
                onContinue={activeConversationId ? () => continueAfterInterrupt(activeConversationId) : undefined}
                onStop={handleStop}
                isCompact={isCompact}
                pendingQuestion={pendingQuestion}
                onAnswerQuestion={activeConversationId ? (answers) => answerQuestion(activeConversationId, answers) : undefined}
                promptNavigation={isVisible}
                promptSlot={promptSlot}
                onAtBottomStateChange={handleAtBottomStateChange}
                onLoadEarlier={hasEarlier ? handleLoadEarlier : undefined}
                footerExtra={isDigitalHuman && realMessages.length > 0 && !isGenerating && activeConversationId
                  ? <ClearChatControl conversationId={activeConversationId} />
                  : undefined}
              />
            </ConversationReferenceScope>
          )}
        </div>

        {/* Scroll to bottom button - positioned outside scroll container */}
        <ScrollToBottomButton
          visible={showScrollButton && hasMessages}
          onClick={() => messageListRef.current?.scrollToBottom('auto')}
        />
      </div>

      {currentSpaceId && <div className={`shrink-0 min-w-0 ${isCompact ? 'px-3' : 'px-6'}`}>
        <div className={isCompact ? '' : 'mx-auto max-w-chat'}><TeamCollabBar spaceId={currentSpaceId} conversationId={activeConversationId ?? undefined} onOpenMember={openCollabMember} /></div>
      </div>}
      {inputArea}
      </>}
    </div>
  )
}

const NO_THOUGHTS: Thought[] = []

type LiveTranscriptProps = Omit<MessageListProps, 'streamingContent' | 'isStreaming' | 'thoughts' | 'textBlockVersion'> & {
  /** Onboarding's simulated reply, shown in place of the live one. */
  mockStreamingContent?: string
  /** Whether the dollar figures of a reply can be shown; passed down because this component re-renders per token. */
  costShown?: boolean
}

/**
 * The transcript plus the live turn's per-token state (text, steps), which is
 * subscribed here so that streaming re-renders this subtree only.
 */
const LiveTranscript = forwardRef<MessageListHandle, LiveTranscriptProps>(function LiveTranscript(
  { mockStreamingContent, costShown = true, ...props },
  ref,
) {
  const live = useChatStore(useShallow(s => {
    const session = s.sessions.get(props.conversationId ?? '')
    return {
      streamingContent: session?.streamingContent ?? '',
      isStreaming: session?.isStreaming ?? false,
      thoughts: session?.thoughts ?? NO_THOUGHTS,
      textBlockVersion: session?.textBlockVersion ?? 0,
    }
  }))
  return (
    <TokenCostContext.Provider value={costShown}>
      <MessageList
        ref={ref}
        {...props}
        allowViewChanges
        streamingContent={mockStreamingContent || live.streamingContent}
        isStreaming={live.isStreaming}
        thoughts={live.thoughts}
        textBlockVersion={live.textBlockVersion}
      />
    </TokenCostContext.Provider>
  )
})

// Loading state component
function LoadingState() {
  const { t } = useTranslation()
  return (
    <div className="h-full flex flex-col items-center justify-center">
      <div className="w-6 h-6 border-2 border-primary/30 border-t-primary rounded-full animate-spin" />
      <p className="mt-3 text-sm text-muted-foreground">{t('Loading conversation...')}</p>
    </div>
  )
}

function LoadFailedState({ message, onRetry }: { message: string; onRetry?: () => void }) {
  const { t } = useTranslation()
  return (
    <div className="h-full flex flex-col items-center justify-center gap-2 text-center max-w-sm mx-auto">
      <AlertCircle className="w-5 h-5 text-destructive" />
      <p className="text-sm text-muted-foreground">{t('Failed to load chat')}</p>
      <p className="text-xs text-muted-foreground/60 break-words">{message}</p>
      {onRetry && (
        <button
          onClick={onRetry}
          className="mt-1 px-3 py-1 text-xs rounded-sm border border-border text-foreground hover:bg-secondary transition-colors"
        >
          {t('Retry')}
        </button>
      )}
    </div>
  )
}

// Fixed hover/press treatment shared by every suggestion chip below.
const CHIP_CLASS = 'group flex items-center gap-[7px] h-[34px] px-3.5 rounded-full border border-border-faint bg-card text-[13px] text-muted-foreground transition-colors ease-halo hover:text-foreground hover:border-border hover:bg-secondary'
const CHIP_ICON_CLASS = 'w-[15px] h-[15px] text-subtle-foreground transition-colors ease-halo group-hover:text-foreground'

// Empty state component - adapts to compact mode
type EmptyStateChip = 'continue_task' | 'generate_code' | 'create_dh' | 'analyze_doc' | 'mount_kb'

function EmptyState({
  isCompact = false,
  message,
  avatarName,
  conversationId,
  onSuggestion,
  composer,
}: {
  isCompact?: boolean
  /** Replaces the compact hint (a digital human's empty conversation says who to talk to). */
  message?: string
  /** A digital human's display name; the compact view shows its avatar instead of the brand mark. */
  avatarName?: string
  conversationId?: string | null
  onSuggestion?: (prompt: string) => void
  /** Centered composer, only rendered in the full (non-compact) takeover. */
  composer?: ReactNode
}) {
  const { t } = useTranslation()
  const openTaskPanel = useTaskPanelStore(s => s.open)
  const taskItems = useTaskItems()

  useEffect(() => {
    if (isCompact) return
    trackHomeOnce(`empty:${conversationId ?? 'none'}`, 'home.empty_state.view', { chipCount: 5 })
  }, [isCompact, conversationId])

  const handleChip = (chip: EmptyStateChip, prompt?: string) => {
    trackHome('home.chip.click', { chip })
    markEntry('home_chip')
    if (prompt === undefined) {
      const counts = countTaskItems(taskItems)
      trackHome('nav.task_panel.toggle', {
        open: true,
        surface: 'chip',
        continueCount: capCount(counts.continueCount),
        runningCount: capCount(counts.runningCount),
        pinnedCount: capCount(counts.pinnedCount),
      })
      openTaskPanel()
      return
    }
    setComposerOrigin({ source: 'chip', chip })
    onSuggestion?.(prompt)
  }

  // Compact mode shows minimal UI
  if (isCompact) {
    return (
      <div className="h-full flex flex-col items-center justify-center text-center px-4">
        {/* A digital human shows its own face (same seed as the conversation
            list); a plain conversation shows the brand mark. */}
        {avatarName
          ? <span className="flex"><AutomationAvatar name={avatarName} size={44} /></span>
          : <img src={brandMarkAnimated} alt="" aria-hidden="true" className="w-10 h-10" />}
        <p className="mt-4 text-sm text-muted-foreground">
          {message ?? t('Continue the conversation here')}
        </p>
      </div>
    )
  }

  return (
    // Outer scroll container keeps content reachable on short viewports
    <div className="h-full overflow-y-auto px-6 sm:px-8">
      <div className="min-h-full flex flex-col items-center justify-center text-center py-8 animate-fade-up">
        {/* Brand mark, animated (glances and blinks). One asset for both
            themes: it carries its own tile, so the background doesn't matter. */}
        <img src={brandMarkAnimated} alt="" aria-hidden="true" className="w-11 h-11 mb-4" />

        {/* Title */}
        <h2 className="text-2xl font-semibold tracking-[-0.01em]">
          {t('What do you want to do today?')}
        </h2>

        {/* Composer — centered here until the first message is sent, then
            it docks to the bottom instead (see ChatView's render). Matches
            the docked composer's own width (InputArea.tsx's non-standalone
            `max-w-chat`) so it doesn't visibly narrow once the first
            message sends it to the bottom. */}
        {/* text-left stops the empty state's centering (meant for the logo,
            title and chips) from reaching into the composer, whose menus and
            hints are ordinary left-reading UI. */}
        {composer && (
          <div className="mt-7 w-full max-w-chat text-left">
            {composer}
          </div>
        )}

        {/* Fixed set of entry points into Halo's capabilities. Wider cap than
            the composer above: English labels ("Continue recent task",
            "Create digital human", ...) run noticeably longer than the
            Chinese originals and wrapped to two lines at 640px. flex-wrap
            still handles narrow viewports — this only matters once the
            viewport has the room to use it. */}
        <div className="mt-[18px] w-full max-w-[900px] flex flex-wrap items-center justify-center gap-2">
          <button onClick={() => handleChip('continue_task')} className={CHIP_CLASS}>
            <SquareCheckBig className={CHIP_ICON_CLASS} strokeWidth={1.8} />
            {t('Continue recent task')}
          </button>
          <button onClick={() => handleChip('generate_code', t('Help me generate code'))} className={CHIP_CLASS}>
            <Code className={CHIP_ICON_CLASS} strokeWidth={1.8} />
            {t('Generate code')}
          </button>
          <button onClick={() => handleChip('create_dh', t('Help me create a digital human'))} className={CHIP_CLASS}>
            <Bot className={CHIP_ICON_CLASS} strokeWidth={1.8} />
            {t('Create digital human')}
          </button>
          <button onClick={() => handleChip('analyze_doc', t('Help me analyze this document'))} className={CHIP_CLASS}>
            <FileText className={CHIP_ICON_CLASS} strokeWidth={1.8} />
            {t('Analyze document')}
          </button>
          <button onClick={() => handleChip('mount_kb', t('Mount my knowledge base'))} className={CHIP_CLASS}>
            <BookOpen className={CHIP_ICON_CLASS} strokeWidth={1.8} />
            {t('Mount knowledge base')}
          </button>
        </div>
      </div>
    </div>
  )
}
