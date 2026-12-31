/**
 * Message List - Displays chat messages with streaming and thinking support
 * Layout: User message -> [Thinking Process above] -> [Assistant Reply]
 * Thinking process is always displayed ABOVE the assistant message (like ChatGPT/Cursor)
 *
 * Scrolling is native: rows are ordinary DOM in one scroll container, so the
 * browser owns heights and scroll position. Cost is bounded by the transcript
 * primitives instead of list virtualization — contained rows skip layout and
 * paint off-screen, a history window bounds how many rows React builds, and a
 * size-driven follower keeps the view on the newest content. See
 * `./transcript/DESIGN.md`.
 *
 * Key Feature: StreamingBubble with scroll animation
 * When AI outputs text -> calls tool -> outputs more text:
 * - Old content smoothly scrolls up and out of view
 * - New content appears in place
 * - Creates a clean, focused reading experience
 */

import { useRef, useMemo, useCallback, useState, useEffect, forwardRef, useImperativeHandle } from 'react'
import type { ReactNode } from 'react'
import { MessageRow } from './MessageRow'
import { TranscriptTimeLabel } from './TranscriptTimeLabel'
import { receivedLineKey, type OpenerReveal } from './team-collab'
import { StreamingSection } from './StreamingSection'
import { WorkViewMemoryProvider, useTranscriptWorkView } from './work-history/view-memory'
import { withoutLiveInputs } from '../../utils/live-inputs'
import type { LiveInput } from '../../types'
import { useBrowserToolCalls, type BrowserToolCall } from './useBrowserToolCalls'
import { useTerminalToolCalls, type TerminalToolCall } from './useTerminalToolCalls'
import { CompactNotice } from './CompactNotice'
import { InterruptedBubble } from './InterruptedBubble'
import { PromptNavigation } from './PromptNavigation'
import { useStickToBottom, useHistoryWindow, transcriptRowClass, revealRowInView, nextTranscriptRows, openerOwner, liveArrivals, showsTimeLabel, previousDrawn, type ScrollMotion, type TranscriptRows } from './transcript'
import type { Message, Thought, CompactInfo, AgentErrorType, PendingQuestion, WorkDirIssue } from '../../types'
import { WorkingDirUnavailableNotice } from './WorkingDirUnavailableNotice'
import { TurnErrorBubble } from './TurnErrorBubble'
import { useTranslation, getCurrentLanguage } from '../../i18n'
import { useChatStore } from '../../stores/chat.store'
import { useAppsStore } from '../../stores/apps.store'
import { appChatAppId } from '../../../shared/apps/im-keys'
import { resolveSpecI18n } from '../../utils/spec-i18n'

export interface MessageListProps {
  /**
   * Conversation this list belongs to. Drives the streaming session subscription
   * in the footer (queued messages + per-token re-render). This is the only link
   * to chat.store — the store is the shared real-time bus, keyed by conversationId,
   * not a "main chat" singleton. Surfaces using virtual ids (e.g. "app-chat:{appId}"
   * or IM session keys) pass that id here.
   */
  conversationId?: string
  messages: Message[]
  streamingContent: string
  isGenerating: boolean
  isStreaming?: boolean  // True during token-level text streaming
  thoughts?: Thought[]
  isThinking?: boolean
  compactInfo?: CompactInfo | null
  error?: string | null  // Error message to display when generation fails
  errorType?: AgentErrorType | null  // Special error type for custom UI handling
  /** The folder a turn could not start in; offers to change it where the surface passes it. */
  workDirIssue?: WorkDirIssue | null
  /** This surface shows the engine note below the transcript, so an engine failure may point at it. */
  engineNoticeShown?: boolean
  onContinue?: () => void  // Callback to continue after interrupt (for InterruptedBubble)
  /** Stops the running turn; offered on the live retry notice. */
  onStop?: () => void
  isCompact?: boolean  // Compact mode when Canvas is open
  promptNavigation?: boolean
  promptSlot?: HTMLElement | null
  /** Side padding for the transcript; defaults to the main chat's. */
  sidePadClassName?: string
  textBlockVersion?: number  // Increments on each new text block (for StreamingBubble reset)
  pendingQuestion?: PendingQuestion | null  // Active question from AskUserQuestion tool
  onAnswerQuestion?: (answers: Record<string, string>) => void  // Callback when user answers
  onAtBottomStateChange?: (atBottom: boolean) => void  // Callback when at-bottom state changes
  /**
   * Lazily load a message's separated thoughts (v2 format). Source-agnostic: the
   * space surface loads from .thoughts.json; other surfaces can pass inline/no-op.
   * Omit to disable lazy loading (LazyCollapsedThoughtProcess degrades gracefully).
   */
  thoughtsLoader?: (messageId: string) => Promise<Thought[]>
  /**
   * Hide the "View live feed" button on BrowserTaskCard (both persisted rows and the
   * live streaming section). Set true where the conversation has no live browser
   * view to show (automation runs, IM and team transcripts).
   */
  hideBrowserLiveView?: boolean
  /**
   * Hide the "Open" button on TerminalTaskCard. Set true where there is no
   * canvas to open a terminal in (automation runs, IM and team transcripts).
   */
  hideTerminalOpen?: boolean
  allowViewChanges?: boolean
  /**
   * Older messages exist beyond the loaded ones: called when the reader reaches
   * the top of everything loaded. Pass only while more exists; the surface
   * reads the next page in and the list keeps the view where it is.
   */
  onLoadEarlier?: () => void
  /**
   * Start every reply's work open. For trace/debug viewers (automation run
   * detail) where the full execution timeline is the point.
   */
  defaultThoughtsExpanded?: boolean
  /**
   * Show every operation of each reply's work from the start. Pairs with
   * defaultThoughtsExpanded for trace viewers.
   */
  showOperations?: boolean
  /**
   * Slot rendered at the end of the footer. The shell stays domain-agnostic — callers
   * inject surface-specific affordances (Continue, live indicator, clear, ...) here.
   */
  footerExtra?: ReactNode
}

/** Handle exposed to parent for scroll control */
export interface MessageListHandle {
  /**
   * Bring a message to the middle of the view, mounting older history if
   * needed. Returns false when the message is not part of this transcript.
   */
  scrollToMessage: (messageId: string, behavior?: ScrollMotion) => boolean
  scrollToBottom: (behavior?: ScrollMotion) => void
}

/**
 * Live turn area. Subscribes to this conversation's session itself so queued
 * messages and the retry notice update without routing through the list.
 */
function StreamingFooter({
  conversationId,
  streamingContent,
  isStreaming,
  thoughts,
  isThinking,
  textBlockVersion,
  browserToolCalls,
  terminalToolCalls,
  showBrowserViewButton,
  showTerminalOpenButton,
  pendingQuestion,
  onAnswerQuestion,
  onStop,
  senderName,
  arrivals,
  openers,
  openerReveal,
}: {
  conversationId: string
  streamingContent: string
  isStreaming: boolean
  thoughts: Thought[]
  isThinking: boolean
  textBlockVersion: number
  browserToolCalls: BrowserToolCall[]
  terminalToolCalls: TerminalToolCall[]
  showBrowserViewButton: boolean
  showTerminalOpenButton: boolean
  pendingQuestion: PendingQuestion | null
  onAnswerQuestion?: (answers: Record<string, string>) => void
  onStop?: () => void
  senderName?: string
  arrivals: Message[]
  openers: readonly Message[]
  openerReveal?: OpenerReveal
}) {
  const queuedMessages = useChatStore(s => s.sessions.get(conversationId)?.queuedMessages)
  const liveInputs = useChatStore(s => s.sessions.get(conversationId)?.liveInputs)
  const apiRetry = useChatStore(s => s.sessions.get(conversationId)?.apiRetry ?? null)

  return (
    <StreamingSection
      streamingContent={streamingContent}
      isStreaming={isStreaming}
      thoughts={thoughts}
      isThinking={isThinking}
      textBlockVersion={textBlockVersion}
      browserToolCalls={browserToolCalls}
      terminalToolCalls={terminalToolCalls}
      showBrowserViewButton={showBrowserViewButton}
      showTerminalOpenButton={showTerminalOpenButton}
      pendingQuestion={pendingQuestion}
      onAnswerQuestion={onAnswerQuestion}
      queuedMessages={queuedMessages ?? EMPTY_QUEUE}
      liveInputs={liveInputs ?? EMPTY_LIVE_INPUTS}
      arrivals={arrivals}
      openers={openers}
      openerReveal={openerReveal}
      senderName={senderName}
      apiRetry={apiRetry}
      onStop={onStop}
    />
  )
}

const EMPTY_QUEUE: never[] = []
const EMPTY_LIVE_INPUTS: LiveInput[] = []
const EMPTY_ARRIVALS: Message[] = []

/** Consecutive messages from one team, or one other conversation, read as one received line, drawn on the run's first row. */
function continuesReceivedRun(messages: readonly Message[], index: number): boolean {
  const key = index > 0 ? receivedLineKey(messages[index]) : null
  return key !== null && receivedLineKey(messages[index - 1]) === key
}

function receivedRunFrom(messages: readonly Message[], index: number): Message[] | undefined {
  if (receivedLineKey(messages[index]) === null) return undefined
  let end = index + 1
  while (end < messages.length && continuesReceivedRun(messages, end)) end++
  return messages.slice(index, end)
}

export const MessageList = forwardRef<MessageListHandle, MessageListProps>(function MessageList({
  conversationId = '',
  messages,
  streamingContent,
  isGenerating,
  isStreaming = false,
  thoughts = [],
  isThinking = false,
  compactInfo = null,
  error = null,
  errorType = null,
  workDirIssue = null,
  engineNoticeShown = false,
  onContinue,
  onStop,
  isCompact = false,
  promptNavigation = false,
  promptSlot,
  sidePadClassName,
  textBlockVersion = 0,
  pendingQuestion = null,
  onAnswerQuestion,
  onAtBottomStateChange,
  thoughtsLoader,
  hideBrowserLiveView = false,
  hideTerminalOpen = false,
  allowViewChanges = false,
  onLoadEarlier,
  defaultThoughtsExpanded = false,
  showOperations = false,
  footerExtra,
}, ref) {
  const { t } = useTranslation()

  // Reply-sender name — derived from conversationId, not stored on
  // the message. Not app-chat → "Halo"; app-chat → the digital human's own
  // resolved display name (falls back to appId while the apps list hasn't
  // loaded yet, mirroring DigitalHumansTab's own fallback).
  const apps = useAppsStore(s => s.apps)
  const senderName = useMemo(() => {
    const appId = conversationId ? appChatAppId(conversationId) : null
    if (!appId) return t('Halo')
    const app = apps.find(a => a.id === appId)
    if (!app) return appId
    return resolveSpecI18n(app.spec, getCurrentLanguage()).name || appId
  }, [conversationId, apps, t])

  // Rows, keys, previous costs and injected messages, derived again only from
  // the first message that changed (see transcript/transcript-rows).
  const liveInputs = useChatStore(s => s.sessions.get(conversationId)?.liveInputs ?? EMPTY_LIVE_INPUTS)
  const activeArrivals = useMemo(() => isGenerating ? liveArrivals(messages, liveInputs) : EMPTY_ARRIVALS, [messages, liveInputs, isGenerating])
  const shownMessages = useMemo(() => {
    if (!isGenerating) return messages
    const activeIds = new Set(activeArrivals.map(message => message.id))
    return withoutLiveInputs(messages, liveInputs).filter(message => !activeIds.has(message.id))
  }, [messages, liveInputs, activeArrivals, isGenerating])
  const transcriptRef = useRef<TranscriptRows | null>(null)
  const transcript = useMemo(() => {
    const next = nextTranscriptRows(transcriptRef.current, shownMessages, isGenerating)
    transcriptRef.current = next
    return next
  }, [shownMessages, isGenerating])
  const { messages: displayMessages, keys: rowKeys, previousCosts, injections, arrivals, openers, liveOpeners } = transcript
  // What the person opened in each reply's work, kept as the running reply becomes its saved row.
  const latestReplyId = displayMessages.findLast(message => message.role === 'assistant')?.id
  const workView = useTranscriptWorkView(isGenerating, latestReplyId)
  // The steps just streamed stand in for the finished reply's while they load, if its work was left open.
  const streamedThoughts = !isGenerating && latestReplyId && workView.carriedOpen(latestReplyId) && thoughts.length > 0 ? thoughts : undefined

  const follower = useStickToBottom({ onAtBottomChange: onAtBottomStateChange, live: isGenerating })
  const history = useHistoryWindow(transcript, follower.scroller, { onReachStart: onLoadEarlier })
  const { scroller, detach } = follower
  const { reveal, toEnd } = history
  const jump = useRef<AbortController | null>(null)
  useEffect(() => () => jump.current?.abort(), [scroller])
  const jumpToRow = useCallback((index: number, behavior: ScrollMotion, prompt = false) => {
    if (!scroller) return
    jump.current?.abort()
    const controller = new AbortController()
    jump.current = controller
    detach()
    reveal(index, row => revealRowInView(scroller, row, behavior, controller, prompt))
  }, [scroller, detach, reveal])
  const jumpToPrompt = useCallback((index: number) => jumpToRow(index, 'smooth', true), [jumpToRow])
  const scrollToBottom = useCallback((behavior?: ScrollMotion) => {
    jump.current?.abort()
    toEnd(() => follower.scrollToBottom(behavior))
  }, [toEnd, follower.scrollToBottom])

  const displayMessagesRef = useRef(displayMessages)
  displayMessagesRef.current = displayMessages
  const [openerReveal, setOpenerReveal] = useState<OpenerReveal | null>(null)

  useImperativeHandle(ref, () => ({
    scrollToMessage: (messageId: string, behavior: ScrollMotion = 'smooth') => {
      if (!scroller) return false
      const rows = transcriptRef.current
      let index = displayMessagesRef.current.findIndex(m => m.id === messageId)
      if (index < 0 && rows) {
        // A teammate's delivery is drawn on the reply it opened, not as a row of its own.
        if (rows.liveOpeners.some(m => m.id === messageId)) {
          setOpenerReveal({ messageId })
          scrollToBottom(behavior)
          return true
        }
        const owner = openerOwner(rows, messageId)
        if (owner) index = displayMessagesRef.current.findIndex(m => m.id === owner)
        if (index >= 0) setOpenerReveal({ messageId })
      }
      if (index < 0) return false
      if (receivedLineKey(displayMessagesRef.current[index]) !== null) {
        while (continuesReceivedRun(displayMessagesRef.current, index)) index--
        setOpenerReveal({ messageId })
      }
      jumpToRow(index, behavior)
      return true
    },
    scrollToBottom,
  }), [scroller, jumpToRow, scrollToBottom])

  // Extract real-time browser tool calls from streaming thoughts
  const streamingBrowserToolCalls = useBrowserToolCalls(thoughts)
  const streamingTerminalToolCalls = useTerminalToolCalls(thoughts)

  // One identity for the whole list lifetime, so memoized rows are not
  // re-rendered by a parent passing a fresh loader closure.
  const thoughtsLoaderRef = useRef(thoughtsLoader)
  thoughtsLoaderRef.current = thoughtsLoader
  const handleLoadThoughts = useCallback((messageId: string) => {
    return thoughtsLoaderRef.current ? thoughtsLoaderRef.current(messageId) : Promise.resolve([])
  }, [])
  const hasThoughtsLoader = !!thoughtsLoader

  const contentWidthClass = isCompact ? 'max-w-full' : 'max-w-chat mx-auto'
  const navigable = promptNavigation && transcript.prompts.length >= 5
  const sidePadClass = sidePadClassName ?? (isCompact ? 'px-3' : 'px-6')

  // Built only when the transcript itself changes: tokens streaming into the
  // footer re-render this component but reuse these elements untouched.
  // Rows outside the live range are placeholders of their measured height
  // (see transcript/DESIGN.md); the sentinels sit at the live range's edges.
  const { start, liveStart, liveEnd, beforeHeight, afterHeight, sentinelRef, endSentinelRef } = history
  // The notice after a stop says how the latest reply ended, so that reply's own note steps aside meanwhile.
  const interruptedNoticeShown = !isGenerating && !!error && errorType === 'interrupted'
  const rows = useMemo(() => {
    const out: ReactNode[] = []
    const latestReply = displayMessages.findLastIndex(message => message.role === 'assistant')
    if (start < liveStart) out.push(<div key="history-before" data-transcript-index={start} aria-hidden="true" className="pointer-events-none" style={{ height: beforeHeight }} />)
    out.push(<div key="history-start" ref={sentinelRef} aria-hidden="true" />)
    for (let index = liveStart; index < liveEnd; index++) {
      const message = displayMessages[index]
      const key = rowKeys[index]
      if (index > liveStart && continuesReceivedRun(displayMessages, index)) {
        out.push(<div key={key} data-transcript-index={index} />)
        continue
      }
      // A reminder coming due opens its turn in the person's place; only the reply it drew is shown.
      if (message.source === 'reminder') {
        out.push(<div key={key} data-transcript-index={index} />)
        continue
      }
      const rowOpeners = receivedRunFrom(displayMessages, index) ?? openers.get(message.id)
      out.push(
        <div key={key} data-transcript-index={index} className={transcriptRowClass(message)}>
          {showsTimeLabel(message, previousDrawn(displayMessages, index)) && <TranscriptTimeLabel timestamp={message.timestamp} className={contentWidthClass} />}
          <MessageRow
            message={message}
            usageConversationId={conversationId}
            previousCost={previousCosts[index]}
            defaultThoughtsExpanded={defaultThoughtsExpanded}
            showOperations={showOperations}
            onLoadThoughts={hasThoughtsLoader ? handleLoadThoughts : undefined}
            streamedThoughts={message.id === latestReplyId ? streamedThoughts : undefined}
            hideBrowserLiveView={hideBrowserLiveView}
            hideTerminalOpen={hideTerminalOpen}
            allowViewChanges={allowViewChanges}
            injectionMessages={injections.get(message.id)}
            arrivals={arrivals.get(message.id)}
            openers={rowOpeners}
            openerReveal={openerReveal && rowOpeners?.some(m => m.id === openerReveal.messageId) ? openerReveal : undefined}
            actionsOnHover={index !== latestReply}
            className={contentWidthClass}
            senderName={message.role === 'assistant' || receivedLineKey(message) !== null ? senderName : undefined}
            endingShownBelow={interruptedNoticeShown && index === latestReply}
            reminderRun={message.role === 'assistant' && displayMessages[index - 1]?.source === 'reminder' && displayMessages[index - 1].metadata?.inputMode === 'turn'}
          />
        </div>
      )
    }
    if (liveEnd < displayMessages.length) {
      out.push(<div key="history-end" ref={endSentinelRef} aria-hidden="true" />)
      out.push(<div key="history-after" data-transcript-index={liveEnd} aria-hidden="true" className="pointer-events-none" style={{ height: afterHeight }} />)
    }
    return out
  }, [displayMessages, start, liveStart, liveEnd, beforeHeight, afterHeight, sentinelRef, endSentinelRef, previousCosts, defaultThoughtsExpanded, showOperations, hasThoughtsLoader, handleLoadThoughts, latestReplyId, streamedThoughts, hideBrowserLiveView, hideTerminalOpen, allowViewChanges, rowKeys, injections, arrivals, openers, openerReveal, contentWidthClass, senderName, interruptedNoticeShown, conversationId])

  // Keep the footer mounted for an active question independently of isGenerating:
  // a recovered question can be paused on the answer with isGenerating false, and
  // gating on it alone would drop the card and deadlock the conversation.
  const hasActiveQuestion = pendingQuestion?.status === 'active'

  return (
    <>
    <div
      ref={follower.scrollerRef}
      data-testid="transcript-scroller"
      tabIndex={-1}
      className="h-full overflow-y-auto overflow-x-hidden focus:outline-none"
    >
      <div ref={follower.contentRef} className={`pt-6 pb-6 ${sidePadClass} ${navigable ? 'sm:pr-8' : ''}`}>
        <WorkViewMemoryProvider memory={workView}>
        {rows}

        <div className={contentWidthClass}>
          {(isGenerating || hasActiveQuestion) && (
            <StreamingFooter
              conversationId={conversationId}
              streamingContent={streamingContent}
              isStreaming={isStreaming}
              thoughts={thoughts}
              isThinking={isThinking}
              textBlockVersion={textBlockVersion}
              browserToolCalls={streamingBrowserToolCalls}
              terminalToolCalls={streamingTerminalToolCalls}
              showBrowserViewButton={!hideBrowserLiveView}
              showTerminalOpenButton={!hideTerminalOpen}
              pendingQuestion={pendingQuestion}
              onAnswerQuestion={onAnswerQuestion}
              onStop={onStop}
              senderName={senderName}
              arrivals={activeArrivals}
              openers={liveOpeners}
              openerReveal={openerReveal && liveOpeners.some(m => m.id === openerReveal.messageId) ? openerReveal : undefined}
            />
          )}

          {/* Interrupted errors get special friendly UI, other errors show standard error bubble */}
          {!isGenerating && error && errorType === 'interrupted' && (
            <div className="pb-4">
              <InterruptedBubble error={error} onContinue={onContinue} />
            </div>
          )}
          {!isGenerating && error && errorType === 'working_dir_unavailable' && workDirIssue && (
            <div className="flex justify-start animate-fade-in pb-4">
              <div className="w-[85%]">
                <WorkingDirUnavailableNotice issue={workDirIssue} />
              </div>
            </div>
          )}
          {!isGenerating && error && errorType !== 'interrupted' && !(errorType === 'working_dir_unavailable' && workDirIssue) && (
            <div className="flex justify-start animate-fade-in pb-4">
              <div className="w-[85%]">
                <TurnErrorBubble error={error}>
                  {errorType === 'engine_unavailable' && engineNoticeShown && (
                    <p className="mt-1 text-sm text-destructive/80">{t('The note below says what to do.')}</p>
                  )}
                </TurnErrorBubble>
              </div>
            </div>
          )}

          {/* Compact notice - shown when context was compressed (runtime notification) */}
          {compactInfo && (
            <div className="pb-4">
              <CompactNotice trigger={compactInfo.trigger} preTokens={compactInfo.preTokens} />
            </div>
          )}

          {/* Surface-specific footer slot (Continue / live indicator / clear / ...) */}
          {footerExtra}
        </div>
        </WorkViewMemoryProvider>
      </div>
    </div>
    {navigable && scroller && (
      <PromptNavigation key={rowKeys[0]} scroller={scroller} rows={transcript} slot={promptSlot} hasEarlier={!!onLoadEarlier} onJump={jumpToPrompt} />
    )}
    </>
  )
})
