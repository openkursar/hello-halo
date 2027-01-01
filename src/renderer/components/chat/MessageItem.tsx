/**
 * MessageItem - Single message display with enhanced streaming visualization
 * Includes collapsible thought process and file changes footer for assistant messages
 *
 * Working State Design:
 * - During generation: subtle breathing glow + "AI working" indicator
 * - The indicator is gentle, not intrusive, letting user focus on content
 * - When complete: indicator fades out smoothly
 */

import { useState, useMemo, useCallback, useRef, memo } from 'react'
import {
  Lightbulb,
  Wrench,
  CheckCircle2,
  XCircle,
  Info,
  FileText,
  ChevronRight,
  Sparkles,
  Copy,
  Check,
  Loader2,
} from 'lucide-react'
import { getToolIcon } from '../icons/ToolIcons'
import { BrowserTaskCard, isBrowserTool } from '../tool/BrowserTaskCard'
import { TerminalTaskCard, isTerminalTool } from '../tool/TerminalTaskCard'
import { MarkdownRenderer } from './MarkdownRenderer'
import { UserMessageText } from './UserMessageText'
import { FileChangesFooter } from '../diff'
import { normalizeFileChangesSummary } from '../../../shared/file-changes'
import { MessageImages } from './ImageAttachmentPreview'
import { TokenUsageIndicator } from './TokenUsageIndicator'
import { truncateText, getToolFriendlyFormat } from './thought-utils'
import type { Message, Thought, ThoughtsSummary } from '../../types'
import { TurnErrorBubble } from './TurnErrorBubble'
import { agentErrorText } from './agent-error-text'
import { TeamTurnNotice } from './TeamTurnNotice'
import { readTeamTurnTimeoutMs } from '../../../shared/reply-ending'
import { ReplyEndingNote } from './ReplyEndingNote'
import { InjectionAnnotation } from './InjectionAnnotation'
import { getCurrentLanguage, useTranslation } from '../../i18n'
import { useChatStore, selectActiveConversationId } from '../../stores/chat.store'
import { SourceChips } from './SourceChips'
import { GoalSetBadge } from '../goal'
import { messageReferences } from '../../../shared/content-reference'
import { useSpaceStore } from '../../stores/space.store'
import { useChangesScope } from './changes-scope'
import {
  MessageReferenceChips,
  MessageTaskCard,
  useConversationReferenceScope,
  useTextReferences,
} from '../references'

interface MessageItemProps {
  message: Message
  previousCost?: number  // Previous message's cumulative cost
  hideThoughts?: boolean
  isInContainer?: boolean
  isWorking?: boolean  // True when AI is still generating (not yet complete)
  isWaitingMore?: boolean  // True when content paused (e.g., during tool call), show "..." animation
  hideBrowserLiveView?: boolean  // Hide the "View live feed" button in BrowserTaskCard (no live browser view for this conversation)
  allowViewChanges?: boolean
  hideTerminalOpen?: boolean  // Hide the "Open" button in TerminalTaskCard (no canvas to open a terminal in)
  /** Show copy and token usage only while the reply (a `group/reply` ancestor) is hovered or focused. */
  actionsOnHover?: boolean
  /** A user message written by someone other than the reader: drawn on the left, the reader's own side being the right. */
  alignStart?: boolean
  /** The chat shows how this reply ended right below it, so its own note steps aside. */
  hideEnding?: boolean
  /** The owner's messages read while this reply ran ("Appended"), shown above the copy/token row. */
  additions?: Message[]
}

// Collapsible thought history component
// Supports both inline thoughts (Thought[]) and lazy-loaded thoughts (null + summary)
interface ThoughtHistoryProps {
  thoughts: Thought[] | null
  thoughtsSummary?: ThoughtsSummary
  onLoadThoughts?: () => Promise<Thought[]>
}

function ThoughtHistory({ thoughts, thoughtsSummary, onLoadThoughts }: ThoughtHistoryProps) {
  const [isExpanded, setIsExpanded] = useState(false)
  const [isLoading, setIsLoading] = useState(false)
  const [loadedThoughts, setLoadedThoughts] = useState<Thought[] | null>(null)
  const { t } = useTranslation()

  // Use loaded thoughts if available, otherwise inline thoughts
  const resolvedThoughts = loadedThoughts ?? thoughts

  // Filter out result type (final reply is in message bubble)
  const displayThoughts = resolvedThoughts
    ? resolvedThoughts.filter(t => t.type !== 'result')
    : null

  // For loaded thoughts, compute stats from actual data
  // For separated thoughts (null), use the summary
  const thinkingCount = displayThoughts
    ? displayThoughts.filter(t => t.type === 'thinking').length
    : (thoughtsSummary?.types.thinking || 0)
  const toolCount = displayThoughts
    ? displayThoughts.filter(t => t.type === 'tool_use').length
    : (thoughtsSummary?.types.tool_use || 0)
  const totalCount = displayThoughts
    ? displayThoughts.length
    : ((thoughtsSummary?.count || 0) - (thoughtsSummary?.types.result || 0))

  // Nothing to show
  if (totalCount === 0) return null

  const handleToggle = async () => {
    if (!isExpanded && thoughts === null && !loadedThoughts && onLoadThoughts) {
      // Lazy load thoughts from separated storage
      setIsLoading(true)
      try {
        const loaded = await onLoadThoughts()
        setLoadedThoughts(loaded)
      } catch (err) {
        console.error('[ThoughtHistory] Failed to load thoughts:', err)
      } finally {
        setIsLoading(false)
      }
    }
    setIsExpanded(!isExpanded)
  }

  return (
    <div className="mt-3 border-t border-border/30 pt-2">
      <button
        onClick={handleToggle}
        className="flex items-center gap-2 text-xs text-muted-foreground hover:text-foreground transition-colors w-full"
        disabled={isLoading}
      >
        {isLoading ? (
          <Loader2 size={12} className="animate-spin" />
        ) : (
          <ChevronRight
            size={12}
            className={`transition-transform ${isExpanded ? 'rotate-90' : ''}`}
          />
        )}
        <span>{t('View thought process')}</span>
        <span className="text-muted-foreground/50">
          ({thinkingCount > 0 && `${thinkingCount} ${t('thoughts')}`}
          {thinkingCount > 0 && toolCount > 0 && ', '}
          {toolCount > 0 && `${toolCount} ${t('tools')}`})
        </span>
      </button>

      {isExpanded && displayThoughts && (
        <div className="mt-2 space-y-2 animate-slide-down">
          {displayThoughts.map((thought, index) => (
            <ThoughtItem key={`${thought.id}-${index}`} thought={thought} />
          ))}
        </div>
      )}
    </div>
  )
}


// Format tool result output for display
function formatResultOutput(output: string, maxLen = 300) {
  if (!output) return ''
  try {
    const parsed = JSON.parse(output)
    const formatted = JSON.stringify(parsed, null, 2)
    return formatted.length > maxLen ? formatted.substring(0, maxLen) + '...' : formatted
  } catch {
    return output.length > maxLen ? output.substring(0, maxLen) + '...' : output
  }
}

// Single thought item
function ThoughtItem({ thought }: { thought: Thought }) {
  const [isExpanded, setIsExpanded] = useState(false)
  const [showResult, setShowResult] = useState(true)  // Default show result
  const { t } = useTranslation()

  // Check if tool has result (merged tool_result)
  const hasToolResult = thought.type === 'tool_use' && thought.toolResult

  const getTypeInfo = () => {
    switch (thought.type) {
      case 'thinking':
        return { label: t('Thinking'), color: 'text-blue-400', Icon: Lightbulb }
      case 'tool_use':
        return {
          label: `${t('Calling')} ${thought.toolName}`,
          color: 'text-amber-400',
          Icon: thought.toolName ? getToolIcon(thought.toolName) : Wrench
        }
      case 'tool_result':
        return {
          label: t('Tool result'),
          color: thought.isError ? 'text-red-400' : 'text-green-400',
          Icon: thought.isError ? XCircle : CheckCircle2
        }
      case 'system':
        return { label: t('System'), color: 'text-muted-foreground', Icon: Info }
      case 'error':
        return { label: t('Error'), color: 'text-red-400', Icon: XCircle }
      default:
        return { label: thought.type, color: 'text-muted-foreground', Icon: FileText }
    }
  }

  const info = getTypeInfo()
  // Use friendly format for tool_use
  const content = thought.type === 'tool_use'
    ? getToolFriendlyFormat(thought.toolName || '', thought.toolInput)
    : thought.type === 'tool_result'
      ? thought.toolOutput
      : thought.content

  const previewLength = 100
  const needsTruncate = content && content.length > previewLength

  return (
    <div className="flex gap-2 text-xs">
      <info.Icon size={14} className={info.color} />
      <div className="flex-1 min-w-0">
        <span className={`font-medium ${info.color}`}>{info.label}</span>
        {content && (
          <div className="mt-0.5 text-muted-foreground/70">
            <span className="whitespace-pre-wrap break-words">
              {isExpanded || !needsTruncate ? content : content.substring(0, previewLength) + '...'}
            </span>
            {needsTruncate && (
              <button
                onClick={() => setIsExpanded(!isExpanded)}
                className="ml-1 text-primary/60 hover:text-primary"
              >
                {isExpanded ? t('Collapse') : t('Expand')}
              </button>
            )}
          </div>
        )}
        {/* Show/Hide result button for tool_use with result */}
        {hasToolResult && thought.toolResult!.output && (
          <div className="mt-1">
            <button
              onClick={() => setShowResult(!showResult)}
              className="text-[10px] text-muted-foreground/50 hover:text-muted-foreground transition-colors"
            >
              {showResult ? t('Hide result') : t('Show result')}
            </button>
            {showResult && (
              <div className={`mt-1 p-1.5 rounded text-[10px] overflow-x-auto ${
                thought.toolResult!.isError
                  ? 'bg-destructive/10 text-destructive'
                  : 'bg-muted/30 text-muted-foreground'
              }`}>
                <pre className="whitespace-pre-wrap break-words">
                  {formatResultOutput(thought.toolResult!.output, isExpanded ? 10000 : 300)}
                </pre>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

export const MessageItem = memo(function MessageItem({ message, previousCost = 0, hideThoughts = false, isInContainer = false, isWorking = false, isWaitingMore = false, hideBrowserLiveView = false, hideTerminalOpen = false, allowViewChanges = false, actionsOnHover = false, alignStart = false, hideEnding = false, additions }: MessageItemProps) {
  const isUser = message.role === 'user'
  const alignEnd = isUser && !alignStart
  const isStreaming = (message as any).isStreaming
  const [copied, setCopied] = useState(false)
  const { t } = useTranslation()
  // One selector per value: an object selector is a new object on every store
  // update, which would re-render every row on every streamed token.
  const loadMessageThoughts = useChatStore(s => s.loadMessageThoughts)
  const currentSpaceId = useChatStore(s => s.currentSpaceId)
  const currentConversationId = useChatStore(selectActiveConversationId)
  const providedScope = useChangesScope()
  const changesScope = providedScope ?? (allowViewChanges && currentSpaceId && currentConversationId
    ? { spaceId: currentSpaceId, conversationId: currentConversationId }
    : null)

  // Whether thoughts are stored separately (null = separated, not yet loaded)
  const hasThoughts = Array.isArray(message.thoughts) && message.thoughts.length > 0
  const hasSeparatedThoughts = message.thoughts === null && !!message.thoughtsSummary

  // Normalize persisted fileChanges at the boundary. Older builds / partial
  // writes can produce shapes missing required arrays, which previously
  // crashed the entire chat view via FileChangesFooter's useMemo.
  const fileChangesSummary = useMemo(
    () => normalizeFileChangesSummary(message.metadata?.fileChanges),
    [message.metadata?.fileChanges]
  )

  // A user message's text and its references; a legacy `<attached_paths>` block comes back as file chips.
  const userParts = useMemo(
    () => (isUser ? messageReferences(message.content ?? '', message.metadata?.references) : null),
    [isUser, message.content, message.metadata?.references]
  )
  const task = isUser ? message.metadata?.task : undefined
  const userReferences = userParts?.references ?? []
  const userHasCards = !!task || userReferences.length > 0
  const stoppedUnhandled = isUser && message.metadata?.inputOutcome === 'stopped'
  const spaceRoot = useSpaceStore(s => (s.currentSpace ? s.currentSpace.workingDir || s.currentSpace.path : undefined))

  // A finished reply in the main chat can be pointed at, passage by passage.
  const referenceScope = useConversationReferenceScope()
  const contentRef = useRef<HTMLDivElement>(null)
  useTextReferences(contentRef, {
    source: !isUser && referenceScope && !isStreaming && !isWorking && !message.id.startsWith('pending-')
      ? { kind: 'message', conversationId: referenceScope.conversationId, messageId: message.id, conversationTitle: referenceScope.conversationTitle }
      : null,
  })

  // Handle copying message content to clipboard
  const handleCopyMessage = useCallback(async () => {
    if (!message.content) return
    try {
      await navigator.clipboard.writeText(message.content)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch (err) {
      console.error('Failed to copy message:', err)
    }
  }, [message.content])

  // Extract browser tools from thoughts (tool_use type with browser tool names)
  // Note: Tool calls are stored in thoughts, not in message.toolCalls
  // When thoughts are stored separately (null), browser tools won't show until thoughts are loaded
  const browserToolCalls = useMemo(() => {
    if (!Array.isArray(message.thoughts)) return []
    return message.thoughts
      .filter(t => t.type === 'tool_use' && t.toolName && isBrowserTool(t.toolName))
      .map(t => ({
        id: t.id,
        name: t.toolName!,
        status: 'success' as const,  // Thoughts are recorded after completion
        input: t.toolInput || {},
      }))
  }, [message.thoughts])

  // Check if there are running browser tools (based on isWorking state)
  const hasBrowserActivity = isWorking && browserToolCalls.length > 0

  // Extract terminal tool calls from thoughts (same pattern as browser tools)
  const terminalToolCalls = useMemo(() => {
    if (!Array.isArray(message.thoughts)) return []
    return message.thoughts
      .filter(t => t.type === 'tool_use' && t.toolName && isTerminalTool(t.toolName))
      .map(t => ({
        id: t.id,
        name: t.toolName!,
        status: 'success' as const,
        input: t.toolInput || {},
      }))
  }, [message.thoughts])

  // Error-only message (no content): render standalone error block without bubble wrapper.
  // Treat whitespace-only content as empty — the empty-response repair placeholder
  // (a single space) must not mask the error block behind a blank bubble.
  const timeoutMs = !isUser ? readTeamTurnTimeoutMs(message.metadata?.teamTurnTimeoutMs) : undefined
  const isErrorOnly = !isUser && !message.content?.trim() && (!!message.error || !!timeoutMs) && !isWorking

  // Message bubble content
  const bubble = isErrorOnly ? (
    <div className={`${!isInContainer ? 'w-[85%]' : 'w-full'}`}>
      {timeoutMs ? <TeamTurnNotice timeoutMs={timeoutMs} /> : <TurnErrorBubble error={message.error ?? ''} />}
      {!!additions?.length && <InjectionAnnotation messages={additions} />}
    </div>
  ) : (
    <div
      onPointerEnter={event => {
        if (event.pointerType !== 'mouse' || (!isUser && message.role !== 'assistant')) return
        const time = Date.parse(message.timestamp)
        if (Number.isFinite(time)) event.currentTarget.title = new Date(time).toLocaleString(getCurrentLanguage())
      }}
      onPointerLeave={event => event.currentTarget.removeAttribute('title')}
      className={`rounded-lg ${
        isUser ? 'message-user px-3.5 py-2.5' : 'message-assistant pb-3'
      } ${isStreaming ? 'streaming-message' : ''} ${isWorking ? 'message-working' : ''} ${
        // Assistant bubbles hold the column width so the layout does not shift when
        // the streaming bubble is replaced; user bubbles shrink to their content
        // (within the cards' column when the message carries cards).
        isInContainer ? 'w-full' : isUser ? (userHasCards || stoppedUnhandled ? 'max-w-full' : 'max-w-[85%]') : 'w-[85%]'
      }`}
    >
      {/* Working indicator - shows when AI is working */}
      {isWorking && !isUser && (
        <div className="flex items-center gap-1.5 mb-2 pb-2 border-b border-border/30 working-indicator-fade">
          <Sparkles size={12} className="text-primary/60" />
          <span className="text-xs text-muted-foreground/70">{t('Halo is working')}</span>
        </div>
      )}

      {isUser && message.metadata?.goal && <GoalSetBadge />}

      {/* User message images (displayed before text) */}
      {isUser && message.images && message.images.length > 0 && (
        <MessageImages images={message.images} />
      )}

      {isUser ? (
        // User messages: whitespace-preserving text, a long one folded
        <UserMessageText messageId={message.id} text={message.content ? (userParts ? userParts.text.trimEnd() : message.content) : ''} />
      ) : (
        // Assistant messages: full markdown rendering, with streaming cursor
        <div ref={contentRef} className="break-words leading-relaxed" data-message-content>
          {message.content && <MarkdownRenderer content={message.content} />}
          {/* Streaming cursor when actively receiving tokens */}
          {isStreaming && (
            <span className="inline-block w-0.5 h-5 ml-0.5 bg-primary streaming-cursor align-middle" />
          )}
          {/* Waiting dots when content paused but still working (e.g., tool call in progress) */}
          {isWaitingMore && !isStreaming && (
            <span className="waiting-dots ml-1 text-muted-foreground/60" />
          )}
        </div>
      )}

      {/* Knowledge-base citations — documents the agent Read this turn, click to open in the canvas */}
      {!isUser && message.sources && message.sources.length > 0 && (
        <SourceChips sources={message.sources} />
      )}

      {!isUser && !timeoutMs && !hideEnding && message.metadata?.ending && (
        <ReplyEndingNote ending={message.metadata.ending} hasAnswer={!!message.content?.trim()} />
      )}

      {timeoutMs ? <TeamTurnNotice timeoutMs={timeoutMs} />
        : !isUser && message.error && <TurnErrorBubble error={message.error} inline />}

      {/* A user message that failed to send carries a compact red marker so a
          non-delivery is never mistaken for delivered — the bubble itself shows the
          truth, not just a transient banner (WeChat-style failed indicator). */}
      {isUser && message.error && (
        <div className="mt-1.5 flex items-start gap-1.5 text-destructive">
          <svg className="w-3.5 h-3.5 mt-0.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <circle cx="12" cy="12" r="10" />
            <line x1="12" y1="8" x2="12" y2="12" />
            <line x1="12" y1="16" x2="12.01" y2="16" />
          </svg>
          <span className="text-xs leading-snug">{agentErrorText(message.error, t)}</span>
        </div>
      )}

      {/* Browser task card - browser tools displayed separately */}
      {browserToolCalls.length > 0 && (
        <BrowserTaskCard
          browserToolCalls={browserToolCalls}
          isActive={isWorking || hasBrowserActivity}
          showViewButton={!hideBrowserLiveView}
        />
      )}

      {/* Terminal task card - terminal tools displayed separately */}
      {terminalToolCalls.length > 0 && (
        <TerminalTaskCard
          terminalToolCalls={terminalToolCalls}
          isActive={isWorking}
          showOpenButton={!hideTerminalOpen}
        />
      )}

      {/* Thought history - only for assistant messages with thoughts (when not hidden) */}
      {/* Supports both inline thoughts (v1/loaded) and separated thoughts (v2, lazy loaded on expand) */}
      {!hideThoughts && !isUser && (hasThoughts || hasSeparatedThoughts) && (
        <ThoughtHistory
          thoughts={message.thoughts ?? null}
          thoughtsSummary={message.thoughtsSummary}
          onLoadThoughts={
            hasSeparatedThoughts && currentSpaceId && currentConversationId
              ? () => loadMessageThoughts(currentSpaceId, currentConversationId, message.id)
              : undefined
          }
        />
      )}

      {/* File changes footer - counts from metadata or loaded thoughts; opens the reply's edits in the canvas */}
      {!isUser && (fileChangesSummary || hasThoughts) && (
        <FileChangesFooter
          fileChangesSummary={fileChangesSummary}
          thoughts={message.thoughts}
          reply={changesScope
            ? { ...changesScope, messageId: message.id, timestamp: message.timestamp }
            : undefined}
        />
      )}

      {/* What the owner added while the reply ran belongs to the reply, so it sits above the reply's actions. */}
      {!isUser && !!additions?.length && <InjectionAnnotation messages={additions} />}

      {/* Copy button + token usage for a finished assistant reply. Each shows on its own:
          digital-human and team transcripts carry no per-reply tokenUsage.
          The icon sits on the reply's left edge, so the button is pulled left by its own
          padding; a hover fill would then hang outside that edge, hence colour only.
          Revealed on hover only where a pointer can hover: touch keeps it in view, and the
          hidden state takes no pointer so a tap on empty space cannot copy.
          An empty title keeps the bubble time out of the usage tooltip. */}
      {!isUser && !isWorking && !isStreaming && (!!message.content || message.tokenUsage) && (
        <div title="" className={`flex items-center mt-1 ${actionsOnHover ? 'opacity-0 pointer-events-none transition-opacity group-hover/reply:opacity-100 group-hover/reply:pointer-events-auto focus-within:opacity-100 focus-within:pointer-events-auto [@media(hover:none)]:opacity-100 [@media(hover:none)]:pointer-events-auto' : ''}`}>
          {!!message.content && (
            <button
              onClick={handleCopyMessage}
              className="flex items-center gap-1.5 -ml-1.5 h-6 px-2 text-xs text-faint-foreground
                hover:text-foreground transition-colors"
              title={t('Copy message')}
            >
              {copied ? (
                <>
                  <Check size={14} className="text-green-400" />
                  <span className="text-green-400">{t('Copied')}</span>
                </>
              ) : (
                <Copy size={14} />
              )}
            </button>
          )}

          {message.tokenUsage && <TokenUsageIndicator tokenUsage={message.tokenUsage} previousCost={previousCost} />}
        </div>
      )}
    </div>
  )

  // A user message's task card and reference chips sit above its bubble; a message of references alone shows no empty bubble.
  const userBubbleEmpty = isUser && !userParts?.text.trim() && !message.images?.length && !message.metadata?.goal && !message.error
  const stoppedNote = stoppedUnhandled && (
    <span className="text-[11px] leading-4 text-muted-foreground">{t('Stopped, not handled')}</span>
  )
  const content = userHasCards ? (
    <div className={`flex flex-col ${alignEnd ? 'items-end' : 'items-start'} gap-1.5 ${isInContainer ? 'w-full' : 'max-w-[85%]'}`}>
      {task && <MessageTaskCard task={task} />}
      <MessageReferenceChips references={userReferences} baseDir={spaceRoot} className={`max-w-full ${alignEnd ? 'justify-end' : 'justify-start'}`} />
      {!userBubbleEmpty && bubble}
      {stoppedNote}
    </div>
  ) : stoppedUnhandled ? (
    <div className={`flex flex-col ${alignEnd ? 'items-end' : 'items-start'} gap-1 ${isInContainer ? 'w-full' : 'max-w-[85%]'}`}>
      {bubble}
      {stoppedNote}
    </div>
  ) : bubble

  // When in container, just return the bubble without wrapper
  if (isInContainer) {
    // Even in container, we need data-message-id for search navigation
    return (
      <div data-message-id={message.id}>
        {content}
      </div>
    )
  }

  // Normal case: wrap with flex container
  return (
    <div
      className={`flex ${alignEnd ? 'justify-end' : 'justify-start'} animate-fade-in`}
      data-message-id={message.id}
    >
      {content}
    </div>
  )
})
