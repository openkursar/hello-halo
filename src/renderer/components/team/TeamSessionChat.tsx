import { invalidateTeamSessionHistory, loadTeamSessionHistory, matchesTeamHistory, mergeTeamSessionHistory, peekTeamSessionHistory, retainTeamSessionHistory } from './session-history'
/**
 * TeamSessionChat — the ONE team session surface, shared by the member panel and
 * the Conversation tab (spec §6.2: "must share one set of session components,
 * never a second UI"). It renders a team-channel session
 * (`app-chat:{appId}:team:{teamId}:{epochId}`) exactly like the digital-human
 * chat: persisted history + live streaming (thoughts, tool calls, output) + an
 * input box, with the send routed locally (owner) or over the office link
 * (remote owner). Callers supply only the framing (header, chips, banners); the
 * chat engine lives here once.
 */

import { useState, useEffect, useLayoutEffect, useRef, useCallback, useMemo } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { Loader2, MessageSquareMore } from 'lucide-react'
import { LockedComposer } from './LockedComposer'
import { AutomationAvatar } from '../apps/AutomationAvatar'
import { ChangesScopeContext, type ChangesScope } from '../chat/changes-scope'
import { api } from '../../api'
import { injectTeamSessionMessage } from './session-input'
import { exceedsWaitingBudget } from './waiting-messages'
import { useWaitingAfterTurn, WaitingAfterTurnPanel } from './WaitingAfterTurn'
import { mergeArrivingMessages, withoutLiveInputs, withStoppedInputs } from '../../utils/live-inputs'
import { usePeopleViewStore } from '../../stores/people-view.store'
import { useNotificationStore } from '../../stores/notification.store'
import { useChatStore } from '../../stores/chat.store'
import { useAppsStore } from '../../stores/apps.store'
import { useSelectionAcceptsImages } from '../../hooks/useSelectionAcceptsImages'
import { MessageRow } from '../chat/MessageRow'
import { TranscriptTimeLabel } from '../chat/TranscriptTimeLabel'
import { useStickToBottom, transcriptRowClass, showsTimeLabel, previousDrawn, captureTranscriptPosition, restoreTranscriptPosition } from '../chat/transcript'
import { CompactNotice } from '../chat/CompactNotice'
import { StreamingSection } from '../chat/StreamingSection'
import { WorkViewMemoryProvider, useTranscriptWorkView } from '../chat/work-history/view-memory'
import { useBrowserToolCalls } from '../chat/useBrowserToolCalls'
import { InterruptedBubble } from '../chat/InterruptedBubble'
import { TurnErrorBubble } from '../chat/TurnErrorBubble'
import { isUnfinishedReply } from '../chat/TeamTurnNotice'
import { InputArea, restoreUnsentInput } from '../chat/InputArea'
import { useConversationReferenceScope } from '../references'
import { useConversationDetail } from '../../hooks/useConversationDetail'
import { useTranslation } from '../../i18n'
import type { Message, Thought, ImageAttachment } from '../../types'
import type { ContentReference } from '../../../shared/types/content-reference'
import { messageSummaryText } from '../../../shared/content-reference'
import { shouldShowRelayedTranscript } from '../../../shared/apps/team-types'
import { buildTeamSessionKey } from '../../../shared/apps/im-keys'
import { MAX_IMAGE_SIZE } from '../../../shared/constants/chat-attachments'

// Use the live input budget to leave room for the rest of the model request and history record.
function exceedsImageBatchLimit(images: readonly ImageAttachment[]): boolean {
  let remaining = MAX_IMAGE_SIZE
  for (const { data } of images) {
    const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0
    remaining -= data.length / 4 * 3 - padding
    if (remaining < 0) return true
  }
  return false
}

export interface TeamSessionChatProps {
  /** The member (or lead) whose team-channel session is shown. */
  appId: string
  spaceId: string
  teamId: string
  /** The epoch (run or conversation) identifying which transcript to load. */
  epochId: string | null
  /** True when the owner runs on another machine (routes send over the office link). */
  isRemote: boolean
  /** Owner's name for honest remote-failure copy. */
  ownerName?: string | null
  /** Owner reachability: 'offline' replaces the input with a calm notice. */
  reachability?: 'online' | 'away' | 'offline'
  /**
   * Read-only surface (e.g. an IM chat answered elsewhere): no input. Saying WHY
   * it is read-only is the caller's job — that reason lives in the caller's
   * framing, not in the chat engine.
   */
  readonly?: boolean
  /** Replaces the usual stop controls for read-only conversations with a scoped one, or none. */
  renderReadonlyStop?: (turnId: number) => React.ReactNode
  /** Persistent explanation shown where the composer would normally be. */
  readonlyMessage?: string
  /** Where the reader can go instead, inside the locked composer. */
  readonlyAction?: React.ReactNode
  placeholder?: string
  emptyTitle?: string
  emptyContent?: React.ReactNode
  emptyHint?: string
  /** Center the empty state in the message area instead of near the top — for a bare prompt that leads to the composer. */
  emptyCentered?: boolean
  /** Rendered above the messages (offline banner, IM notice, etc). */
  topSlot?: React.ReactNode
  /** Rendered directly above the input (e.g. an "away" hint or active-door card). */
  aboveInput?: React.ReactNode
  /** Navigation beside the composer, including read-only and offline surfaces. */
  composerAdjacentSlot?: React.ReactNode
  /** Label above each reply, naming the digital human that wrote it. */
  senderName?: string
  /** Plain inputs in a remote transcript are not the viewer's own. */
  remoteInputs?: boolean
  /**
   * Draft mode: when `epochId` is null, this lazily creates the conversation on
   * the FIRST send and returns its epoch id — so the user lands on a ready input
   * (parity with the space chat) and no empty epoch is created until they speak.
   * Returns null on failure (the send is then surfaced as an error).
   */
  ensureEpochId?: (firstMessage: string) => Promise<string | null>
  toolbarSlot?: React.ReactNode
  renderAfterStreaming?: (thoughts: Thought[]) => React.ReactNode
  /** `endingShownBelow`: the reply whose ending the interruption notice below already states. */
  renderMessages?: (messages: Message[], liveThoughts: Thought[], endingShownBelow?: string) => React.ReactNode
  isBackgroundTurn?: (messages: Message[]) => boolean
  draftKey?: string
  createdDraft?: (epochId: string) => { key: string; referenceKey: string }
}

type LoadState = 'loading' | 'loaded' | 'error' | 'empty'

export function TeamSessionChat({
  appId, spaceId, teamId, epochId, isRemote, ownerName, reachability = 'online',
  readonly = false, renderReadonlyStop, readonlyMessage, readonlyAction, placeholder, emptyTitle, emptyHint, emptyContent, emptyCentered = false, topSlot, aboveInput, composerAdjacentSlot, senderName, remoteInputs, ensureEpochId, toolbarSlot, renderMessages, renderAfterStreaming, isBackgroundTurn, draftKey, createdDraft,
}: TeamSessionChatProps) {
  const { t } = useTranslation()
  // Named outside the sentences it fills, so the string extractor finds it.
  const thisTeammate = t('This teammate')
  const conversationId = buildTeamSessionKey(appId, teamId, epochId ?? 'none')
  const changesScope = useMemo<ChangesScope | null>(
    () => (!isRemote && spaceId && epochId ? { spaceId, conversationId } : null),
    [isRemote, spaceId, epochId, conversationId]
  )

  useConversationDetail(conversationId)

  // Null when this machine does not know the teammate's model: it runs on
  // another machine, or has no app record here.
  const memberModel = useAppsStore(useShallow(s => {
    const app = isRemote ? undefined : s.apps.find(item => item.id === appId)
    return app ? { modelSourceId: app.userOverrides.modelSourceId, modelId: app.userOverrides.modelId } : null
  }))
  const acceptsImages = useSelectionAcceptsImages(memberModel)

  // Seeded from the transcript this session last showed (the member panel is
  // remounted per member, so a switch would otherwise always start from blank).
  const [messages, setMessages] = useState<Message[]>(
    () => peekTeamSessionHistory(appId, spaceId, teamId, epochId ?? '') ?? []
  )
  const [loadState, setLoadState] = useState<LoadState>(
    () => (peekTeamSessionHistory(appId, spaceId, teamId, epochId ?? '')?.length ? 'loaded' : 'loading')
  )
  const [isStale, setIsStale] = useState(false)
  /** The owner's computer is offline and this one holds no copy of the transcript. */
  const [ownerUnreachable, setOwnerUnreachable] = useState(false)
  /**
   * A send that arrived but started no turn, so no reply is coming on this
   * screen. Deliberately not routed through `setSessionError`: that is the error
   * channel, and `errorType` / `InterruptedBubble` / the failure branches below
   * all key off it — a success told through it reads as a failure everywhere
   * that asks. Cleared as soon as anything actually happens here.
   */
  const [deliveredNoReply, setDeliveredNoReply] = useState<string | null>(null)
  const restoredScroll = useRef(false)
  const savedPosition = useRef(usePeopleViewStore.getState().transcriptPositions[conversationId])

  const session = useChatStore(s => s.getSession(conversationId))
  const resetSession = useChatStore(s => s.resetSession)
  const answerQuestion = useChatStore(s => s.answerQuestion)
  const {
    isGenerating, streamingContent, isStreaming, thoughts, isThinking, compactInfo,
    pendingQuestion, error, errorType, textBlockVersion, apiRetry, liveInputs,
  } = session

  const quietMessages = useMemo(() => isGenerating && liveInputs?.length ? withoutLiveInputs(messages, liveInputs) : messages,
    [isGenerating, messages, liveInputs])
  const backgroundTurn = isBackgroundTurn?.(quietMessages) ?? false
  // A turn this view does not stream shows only what the owner added to it.
  const ownAdditions = useMemo(() => (liveInputs ?? [])
    .filter(({ message }) => message.source === 'injection')
    .map(({ message }) => ({ message, textBlockVersion: 0, textOffset: 0 })), [liveInputs])
  const visibleMessages = useMemo(() => backgroundTurn && isGenerating ? withoutLiveInputs(messages, ownAdditions) : quietMessages,
    [backgroundTurn, isGenerating, messages, ownAdditions, quietMessages])
  const latestReply = visibleMessages.findLastIndex(message => message.role === 'assistant')
  const lastAssistant = latestReply >= 0 ? visibleMessages[latestReply] : undefined
  const unfinished = isUnfinishedReply(error)
  const savedInterruption = unfinished && lastAssistant &&
    (isUnfinishedReply(lastAssistant.error) || !!lastAssistant.metadata?.teamTurnTimeoutMs) &&
    session.turnStartedAt !== undefined && Date.parse(lastAssistant.timestamp) >= session.turnStartedAt
  // The notice after a stop says how the latest reply ended, so that reply's own note steps aside meanwhile.
  const interruptedNoticeShown = !isGenerating && !!error && !unfinished && errorType === 'interrupted'
  const endedReply = interruptedNoticeShown ? lastAssistant : undefined
  const hasLiveInputs = isGenerating && (backgroundTurn ? ownAdditions : liveInputs ?? []).length > 0
  const follower = useStickToBottom({ live: isGenerating && !backgroundTurn })
  // What the person opened in each reply's work, kept as the running reply is replaced by its saved one.
  const latestReplyId = lastAssistant?.id
  const workView = useTranscriptWorkView(isGenerating, latestReplyId)
  // The steps just streamed stand in for the finished reply's while they load, if its work was left open.
  const streamedThoughts = !isGenerating && latestReplyId && workView.carriedOpen(latestReplyId) && thoughts.length > 0 ? thoughts : undefined
  const { scroller, scrollToBottom, detach, isFollowing } = follower
  const referenceScope = useConversationReferenceScope()

  // A reveal scrolls up to one of these messages; following would pull it back down.
  const messagesRef = useRef(messages)
  messagesRef.current = messages
  useEffect(() => {
    const onNavigate = (event: Event) => {
      const { messageId } = (event as CustomEvent<{ messageId: string }>).detail
      if (messagesRef.current.some(message => message.id === messageId)) detach()
    }
    window.addEventListener('search:navigate-to-message', onNavigate)
    return () => window.removeEventListener('search:navigate-to-message', onNavigate)
  }, [detach])

  const streamingBrowserToolCalls = useBrowserToolCalls(thoughts)

  useLayoutEffect(() => {
    if (restoredScroll.current || (loadState !== 'loaded' && loadState !== 'empty') || !scroller) return
    restoredScroll.current = true
    const saved = savedPosition.current
    if (!saved) return
    detach()
    if (!restoreTranscriptPosition(scroller, saved)) scrollToBottom()
  }, [loadState, messages, scroller, detach, scrollToBottom])

  // Remember where the reader was, as a message-relative position (a scrollTop
  // would not survive contained rows falling back to estimated heights on
  // remount). Taken once scrolling settles, and once more on the way out.
  const saveTimer = useRef<ReturnType<typeof setTimeout>>()
  const savePosition = useCallback(() => {
    clearTimeout(saveTimer.current)
    if (!scroller?.isConnected || !restoredScroll.current) return
    usePeopleViewStore.getState().saveTranscriptPosition(conversationId, captureTranscriptPosition(scroller, isFollowing()))
  }, [scroller, conversationId, isFollowing])
  const handleScroll = useCallback(() => {
    clearTimeout(saveTimer.current)
    saveTimer.current = setTimeout(savePosition, 150)
  }, [savePosition])
  useLayoutEffect(() => savePosition, [savePosition])

  const inputIdentity = useRef({ appId, epochId, key: draftKey ?? conversationId })
  if (inputIdentity.current.appId !== appId || inputIdentity.current.epochId !== epochId) {
    const committedDraft = inputIdentity.current.appId === appId && inputIdentity.current.epochId === null && epochId !== null
    inputIdentity.current = { appId, epochId, key: committedDraft ? inputIdentity.current.key : draftKey ?? conversationId }
  }

  const historyGeneration = useRef(0)
  const seqCursorRef = useRef(0)
  // A draft conversation (epochId null) becomes real on first send. That one
  // transition must NOT show a loading spinner or wipe the just-sent optimistic
  // message + live stream — the epoch has no persisted rows yet.
  const prevEpochRef = useRef(epochId)
  const draftCommitRef = useRef(false)
  // True while a turn started from THIS surface is in flight: its user bubble is
  // already on screen optimistically, so it must not trigger the pull below.
  const ownTurnRef = useRef(false)
  useEffect(() => {
    draftCommitRef.current = prevEpochRef.current === null && epochId !== null
    prevEpochRef.current = epochId
    seqCursorRef.current = 0
    ownTurnRef.current = false
    setIsStale(false)
    setOwnerUnreachable(false)
    setDeliveredNoReply(null)
  }, [appId, epochId])

  useEffect(() => retainTeamSessionHistory(appId, spaceId, teamId, epochId ?? ''), [appId, spaceId, teamId, epochId])

  /** What this session last showed, still held by the shared source. */
  const cachedHistory = useCallback(
    () => peekTeamSessionHistory(appId, spaceId, teamId, epochId ?? '') ?? [],
    [appId, spaceId, teamId, epochId]
  )

  /**
   * A refresh that failed. With nothing on screen this is the error state and its
   * retry; once a transcript is already painted, replacing it with an error page
   * would throw away good messages — say they may be out of date instead.
   */
  const failedRefresh = useCallback(() => {
    if (cachedHistory().length > 0) {
      setLoadState('loaded')
      setIsStale(true)
    } else {
      setLoadState('error')
    }
  }, [cachedHistory])

  const loadMessages = useCallback(async (silent = false) => {
    if (silent) invalidateTeamSessionHistory(appId, spaceId, teamId, epochId ?? '')
    const generation = historyGeneration.current
    const draftCommit = draftCommitRef.current
    if (!silent && !draftCommit) {
      // Paint what this session last showed and refresh underneath it. A blank
      // spinner here costs the full read every time — and mid-run, when a remote
      // member's copy is coldest, that read is the slowest it ever gets.
      const cached = cachedHistory()
      if (cached.length > 0) {
        setMessages(cached)
        setLoadState('loaded')
      } else {
        setLoadState('loading')
      }
    }
    try {
      const cursor = seqCursorRef.current
      const incremental = silent && cursor > 0
      const res = await loadTeamSessionHistory(
        appId, spaceId, teamId, epochId ?? '',
        incremental && cursor > 1 ? cursor - 1 : undefined
      )
      if (generation !== historyGeneration.current) return
      if (res.success && res.data) {
        setIsStale(res.stale === true)
        setOwnerUnreachable(false)
        const batch = (res.data as Message[]) ?? []
        const seqOf = (m: Message): number | undefined => (m as { seq?: number }).seq
        const maxSeq = batch.reduce((hi, m) => Math.max(hi, seqOf(m) ?? 0), 0)
        if (incremental) {
          setMessages(prev => mergeTeamSessionHistory(prev, batch))
          seqCursorRef.current = maxSeq
          setLoadState('loaded')
        } else if (draftCommit && batch.length === 0) {
          // Freshly-created draft epoch not yet persisted: keep the optimistic
          // first message + live stream; a later reload (turn-complete / history
          // event) will adopt the real transcript.
          draftCommitRef.current = false
          setLoadState('loaded')
        } else {
          setMessages(batch)
          seqCursorRef.current = maxSeq
          draftCommitRef.current = false
          setLoadState(batch.length > 0 ? 'loaded' : 'empty')
        }
      } else {
        console.warn('[TeamSessionChat] History rejected', { teamId, appId, epochId, error: res.error })
        if (res.error === 'history-owner-unreachable') setOwnerUnreachable(true)
        if (!silent) failedRefresh()
      }
    } catch (err) {
      console.error('[TeamSessionChat] load error:', err)
      if (generation !== historyGeneration.current) return
      if (!silent) failedRefresh()
    }
  }, [appId, spaceId, teamId, epochId, cachedHistory, failedRefresh])

  useEffect(() => {
    historyGeneration.current++
    void loadMessages()
    return () => { historyGeneration.current++ }
  }, [loadMessages])

  const prevReachability = useRef(reachability)
  useEffect(() => {
    const back = prevReachability.current !== reachability && reachability !== 'offline'
    prevReachability.current = reachability
    if (back && (ownerUnreachable || isStale)) void loadMessages()
  }, [reachability, ownerUnreachable, isStale, loadMessages])

  const prevGen = useRef(isGenerating)
  useEffect(() => {
    const started = !prevGen.current && isGenerating
    const ended = prevGen.current && !isGenerating
    prevGen.current = isGenerating
    // A turn set off elsewhere — an answered decision, a teammate's message —
    // persisted its trigger before streaming. Pull it in now, or the reply shows
    // up without the words it answers until the whole turn is over.
    if (started && !ownTurnRef.current) void loadMessages(true)
    if (ended) {
      ownTurnRef.current = false
      void loadMessages(true)
    }
  }, [isGenerating, loadMessages])

  useEffect(() => {
    return api.onTeamMemberHistory((data) => {
      const d = data as { teamId?: string; epochId?: string; appId?: string }
      if (epochId && matchesTeamHistory(d, teamId, epochId, appId)) void loadMessages(true)
    })
  }, [teamId, appId, loadMessages])

  useEffect(() => api.onAgentInputArrived(event => {
    if (event.conversationId !== conversationId) return
    setMessages(prior => mergeArrivingMessages(prior, event.messages))
    setLoadState('loaded')
  }), [conversationId])

  useEffect(() => api.onAgentInputStopped(event => {
    if (event.conversationId === conversationId) setMessages(prior => withStoppedInputs(prior, event.messages))
  }), [conversationId])

  const waitingAfter = useWaitingAfterTurn({ appId, conversationId, messages, isGenerating, turnStartedAt: session.turnStartedAt, enabled: !isRemote && !readonly && !!epochId })
  useLayoutEffect(() => {
    // Once the panel owns an input, a withdrawal must not uncover its old bubble.
    const replaced = new Set(waitingAfter.waiting.flatMap(item => item.optimisticId ? [item.optimisticId] : []))
    if (!replaced.size || !messagesRef.current.some(message => replaced.has(message.id))) return
    ownTurnRef.current = false
    setMessages(prior => prior.filter(message => !replaced.has(message.id)))
  }, [waitingAfter.waiting])

  const markSendFailed = useCallback((messageId: string, reason: string) => {
    // The turn never started: release the latch, or the next turn started
    // elsewhere is mistaken for ours and its trigger goes unread.
    ownTurnRef.current = false
    setMessages(prev => prev.map(m => (m.id === messageId ? { ...m, error: reason } : m)))
  }, [])

  const handleSend = useCallback(async (
    content: string,
    images?: ImageAttachment[],
    thinkingEnabled?: boolean,
    options?: { references?: ContentReference[] }
  ) => {
    const references = options?.references?.length ? options.references : undefined
    // Attached files and folders are paths on this computer; a teammate on
    // another one could not open them. Other references carry their excerpt
    // and travel written into the message.
    if (isRemote && references?.some(ref => ref.source.kind === 'path')) {
      useChatStore.getState().setSessionError(
        conversationId,
        t('Attached files and folders stay on this computer, so {{owner}} can\u2019t open them. Remove them and send again.', { owner: ownerName || t('this teammate') })
      )
      return false
    }
    if (!isRemote && ((images && exceedsImageBatchLimit(images)) || exceedsWaitingBudget({ content, images, references }))) {
      console.warn('[TeamSessionChat] Draft exceeds the single input limit', { conversationId })
      useNotificationStore.getState().show({
        title: t('Request is too large. Reduce the attachment size or shorten the text.'), variant: 'warning', duration: 8000, placement: 'top',
      })
      return false
    }
    // Draft mode: create the conversation on the first send, then use its epoch
    // for the whole turn (session key + teamContext). No pre-click gate.
    let eid = epochId
    if (!eid && ensureEpochId) {
      eid = await ensureEpochId(content.trim() ? content : messageSummaryText(content, references))
      if (!eid) {
        useChatStore.getState().setSessionError(conversationId, t('Couldn\u2019t start the conversation. Please try again.'))
        return false
      }
    }
    if (!eid) {
      console.warn('[TeamSessionChat] Send rejected: missing task', { teamId, appId })
      return false
    }
    const convId = buildTeamSessionKey(appId, teamId, eid)

    // An owner message may wait behind an external turn; retain that turn's live stream.
    if (!useChatStore.getState().getSession(convId).isGenerating) {
      resetSession(convId)
      ownTurnRef.current = true
    }
    // A new send answers the previous one's notice, whatever it said.
    setDeliveredNoReply(null)
    const userMsg: Message = {
      id: `pending-user-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      role: 'user',
      content,
      timestamp: new Date().toISOString(),
      ...(images && images.length > 0 ? { images } : {}),
      ...(references ? { metadata: { references } } : {}),
    }
    setMessages(prev => [...prev, userMsg])
    setLoadState('loaded')

    const handleFailure = (reason: string) => {
      useChatStore.getState().setSessionError(convId, reason)
      if (isUnfinishedReply(reason)) {
        // The member had the message; it was the reply that did not finish.
        ownTurnRef.current = false
        return true
      }
      markSendFailed(userMsg.id, reason)
      return false
    }
    if (!isRemote) {
      const created = !epochId ? createdDraft?.(eid) : undefined
      const key = created?.key ?? draftKey ?? inputIdentity.current.key
      const item = { content, images, references, at: Date.now(), optimisticId: userMsg.id }
      const tracked = waitingAfter.send(convId, item, async isCurrent => {
        const res = await api.appChatSend({ appId, spaceId, message: content, images, thinkingEnabled, conversationId: convId, references, trackInput: true }).catch(() => {
          console.warn('[TeamSessionChat] Could not confirm submission', { conversationId: convId })
          return { success: false as const, code: 'RESPONSE_UNCONFIRMED' as const, error: undefined }
        })
        if (!res.success) {
          if (res.code === 'RESPONSE_UNCONFIRMED') return { unconfirmed: true }
          if (isCurrent()) {
            ownTurnRef.current = false
            setMessages(prior => prior.filter(message => message.id !== userMsg.id))
            useChatStore.getState().setSessionError(convId, res.error || t('Failed to send message'))
          }
          return false
        }
        if (isCurrent()) requestAnimationFrame(() => scrollToBottom('auto'))
        return res.data?.correlationId ? res.data : true
      }, () => restoreUnsentInput(key, created?.referenceKey ?? referenceScope?.conversationId ?? key, item))
      if (!tracked) return handleFailure(t('Too many messages are waiting. Try again after some have been handled.'))
      return tracked
    }

    try {
      const res = await api.teamSendToMember({ teamId, appId, epochId: eid, message: content, images, thinkingEnabled, ...(references ? { spaceId, references } : {}) })

      const remoteResult = res.success
        ? (res.data as { ok?: boolean; reason?: string; delivery?: 'queued' | 'mid_turn' } | undefined)
        : undefined
      // Accepted, but no turn starts from this surface now — the message is
      // either waiting behind the teammate's current turn or was folded into
      // it. Two consequences, and both are needed.
      //
      // The latch must come off, otherwise the turn this message eventually
      // influences is mistaken for ours and the words it answers are never
      // pulled into view.
      //
      // And it must be SAID. This screen otherwise shows a sent bubble and then
      // nothing at all, for as long as the teammate stays busy — indistinguishable
      // from a message that vanished. The two cases are told apart on purpose:
      // "queued" means they have not read it yet, "mid_turn" means they already
      // have and any answer arrives as its own message, so telling someone to
      // wait here would be wrong.
      const owner = ownerName || t('this teammate')
      if (remoteResult?.delivery === 'queued') {
        ownTurnRef.current = false
        // "Queued", not "Delivered": on the bus this means the mailbox took it
        // and the target's session has not. Saying delivered would be the one
        // thing this notice exists to prevent. And the turn it waits behind runs
        // in THIS conversation — same app, same team, same epoch, so the same
        // session key — which is why it is named as the turn above rather than
        // as other work somewhere else.
        setDeliveredNoReply(
          t('Queued. {{owner}} is still finishing the turn above — yours is next in line.', { owner })
        )
      } else if (remoteResult?.delivery === 'mid_turn') {
        ownTurnRef.current = false
        setDeliveredNoReply(
          t('Delivered. {{owner}} picked it up inside the work in progress; a reply will arrive as a separate message.', { owner })
        )
      }
      if (!res.success || remoteResult?.ok === false) {
        const remoteReason = (): string => {
          switch (remoteResult?.reason) {
            case 'TIMEOUT': return t('No reply from {{owner}} in time — they may be busy. Try again shortly.', { owner })
            case 'UNDELIVERED': return t('Couldn\u2019t reach {{owner}} — your message was not delivered. Try again when they\u2019re back online.', { owner })
            case 'MEMBER_NOT_FOUND': return t('{{owner}} is no longer in this team.', { owner })
            case 'CONVERSATION_NOT_FOUND': return t('This conversation no longer exists in the team.')
            default: return t('Couldn\u2019t send your message just now. Please try again.')
          }
        }
        const reason = res.code === 'PAYLOAD_TOO_LARGE'
          ? res.error || t('Failed to send message')
          : remoteReason()
        return handleFailure(reason)
      }
      requestAnimationFrame(() => scrollToBottom('auto'))
      return true
    } catch {
      return handleFailure(t('Couldn\u2019t reach {{owner}} just now — your message was not delivered. Try again when they\u2019re back online.', { owner: ownerName || t('this teammate') }))
    }
  }, [appId, spaceId, teamId, conversationId, epochId, ensureEpochId, isRemote, ownerName, resetSession, scrollToBottom, markSendFailed, draftKey, createdDraft, referenceScope?.conversationId, waitingAfter.send, t])

  const handleInject = useCallback((content: string, references?: ContentReference[], images?: ImageAttachment[]) => {
    if (isRemote || readonly || !epochId) return false as const
    const key = draftKey ?? inputIdentity.current.key
    const item = { content, images, references, at: Date.now() }
    const warn = (body?: string) => {
      const title = t('Failed to add message')
      useNotificationStore.getState().show({ title, body: body === title ? undefined : body, variant: 'warning', duration: 8000 })
    }
    const submit = async (servesOther?: 'guest' | 'colleague') => {
      const res = await api.appChatSend({ appId, spaceId, message: content, images, conversationId, references, trackInput: true })
      if (!res.success && res.code === 'RESPONSE_UNCONFIRMED') return { unconfirmed: true }
      if (!res.success) throw new Error(res.error || t('Failed to send message'))
      return { ...res.data, servesOther }
    }
    const result = waitingAfter.send(conversationId, item, isCurrent => injectTeamSessionMessage(
      { appId, conversationId, message: content, references, images },
      submit,
      submit,
      isCurrent,
    ).catch(error => {
      if (error?.code === 'RESPONSE_UNCONFIRMED') return { unconfirmed: true }
      console.warn('[TeamSessionChat] Addition rejected', { conversationId })
      if (isCurrent()) warn(error instanceof Error ? error.message : undefined)
      return false
    }), () => restoreUnsentInput(key, referenceScope?.conversationId ?? key, item))
    if (!result) warn(exceedsWaitingBudget(item)
      ? t('Request is too large. Reduce the attachment size or shorten the text.')
      : t('Too many messages are waiting. Try again after some have been handled.'))
    return result
  }, [appId, spaceId, conversationId, epochId, isRemote, readonly, waitingAfter.send, draftKey, referenceScope?.conversationId, t])

  const handleStop = useCallback(async () => {
    // Settle the UI first and unconditionally. The abort may be swallowed
    // downstream (a killed subprocess emits no completion) or answered only
    // after the drain timeout, and a stop button that stays spinning reads as a
    // dead button. `markSessionStopped`, not `resetSession`: the latter wipes the
    // messages and thoughts already on screen, which is not what stopping means.
    useChatStore.getState().markSessionStopped(conversationId)
    try {
      // A remote member's turn runs in ITS owner's process; the local app-chat
      // abort would find no session here and report success while the member
      // kept working. Same split as the send path above. A conversation not
      // created yet runs nothing to stop.
      if (isRemote) {
        if (epochId) await api.teamStopMember({ teamId, appId, epochId })
      } else {
        await api.appChatStop(appId, conversationId)
      }
    } catch (err) {
      console.error('[TeamSessionChat] stop error:', err)
    }
  }, [appId, teamId, epochId, conversationId, isRemote])

  const handleAnswerQuestion = useCallback((answers: Record<string, string>) => {
    answerQuestion(conversationId, answers)
  }, [conversationId, answerQuestion])

  const hasStreaming = isGenerating && (streamingContent || thoughts.length > 0 || isThinking)
  const showRelayedTranscript = shouldShowRelayedTranscript({
    isRemote,
    hasStreaming: !!hasStreaming,
    messageCount: messages.length,
    streamingContentLength: streamingContent.length,
    thoughtCount: thoughts.length,
  })

  const readonlyQuestion = readonly && pendingQuestion && pendingQuestion.status !== 'answered' ? <section className="mt-3 overflow-hidden rounded-xl border border-halo-warning/30 bg-halo-warning/5">
    <header className="flex items-center gap-2 border-b border-halo-warning/20 px-4 py-2.5 text-xs text-halo-warning">
      <MessageSquareMore size={15} />
      <span className="font-medium">{pendingQuestion.status === 'cancelled' ? t('Decision request closed') : ownerName ? t('Waiting for {{owner}}’s decision', { owner: ownerName }) : t('Waiting for the owner’s decision')}</span>
      <span className="ml-auto text-[11px] text-muted-foreground">{t('Read only')}</span>
    </header>
    <div className="space-y-4 px-4 py-3">{pendingQuestion.questions.map((question, index) => <div key={`${pendingQuestion.id}:${index}`} className="space-y-2">
      <span className="inline-block rounded-md bg-halo-warning/10 px-2 py-0.5 text-[10px] font-medium uppercase tracking-wider text-halo-warning">{question.header}</span>
      <p className="text-sm font-medium text-foreground">{question.question}</p>
      {question.options.length > 0 && <ul className="space-y-1.5">{question.options.map(option => <li key={option.label} className="rounded-lg border border-border bg-background/70 px-3 py-2">
        <p className="text-sm text-foreground/90">{option.label}</p>
        {option.description && <p className="mt-0.5 text-xs text-muted-foreground">{option.description}</p>}
      </li>)}</ul>}
    </div>)}</div>
  </section> : null

  const streamingSection = <StreamingSection
    streamingContent={streamingContent}
    liveInputs={liveInputs}
    isStreaming={isStreaming}
    thoughts={thoughts}
    isThinking={isThinking}
    textBlockVersion={textBlockVersion}
    browserToolCalls={streamingBrowserToolCalls}
    showBrowserViewButton={false}
    pendingQuestion={readonly ? undefined : pendingQuestion}
    onAnswerQuestion={readonly ? undefined : handleAnswerQuestion}
    apiRetry={apiRetry}
    onStop={renderReadonlyStop ? undefined : handleStop}
    senderName={senderName}
    remoteInputs={remoteInputs}
  />

  const showEmpty = loadState === 'empty' && !epochId && !hasStreaming && !showRelayedTranscript
  const centerEmpty = showEmpty && emptyCentered

  return (
    <ChangesScopeContext.Provider value={changesScope}>
      {loadState === 'loading' && topSlot && <div className="shrink-0 overflow-y-auto px-4 py-3">{topSlot}</div>}
      {loadState === 'loading' ? (
        <div className="flex flex-1 items-center justify-center text-muted-foreground">
          <Loader2 className="mr-2 h-4 w-4 animate-spin" />
          <span className="text-sm">{t('Loading chat...')}</span>
        </div>
      ) : (
        <div ref={epochId ? follower.scrollerRef : undefined} tabIndex={-1} className="flex-1 overflow-y-auto focus:outline-none" onScroll={handleScroll}>
          <div ref={epochId ? follower.contentRef : undefined} className={`mx-auto py-5 ${composerAdjacentSlot ? 'max-w-[calc(var(--chat-reading-width)+3rem)] animate-member-swap px-6' : 'max-w-3xl px-4'}${centerEmpty ? ' flex min-h-full flex-col' : ''}`}>
            <WorkViewMemoryProvider memory={workView}>
            {topSlot}

            {showEmpty && (
              // Centered sits a little above the middle: the member strip and composer weigh down the bottom.
              <div className={centerEmpty ? 'flex flex-1 flex-col justify-center pb-12' : 'py-10 sm:py-16'}>
                {emptyContent ?? <div className="flex flex-col items-center justify-center gap-1 text-center">
                <p className="text-sm text-muted-foreground">{emptyTitle ?? t('No work yet in this team.')}</p>
                {emptyHint && <p className="text-xs text-muted-foreground/60">{emptyHint}</p>}
                </div>}
              </div>
            )}

            {loadState === 'error' && ownerUnreachable && !hasStreaming && !showRelayedTranscript && (
              <div className={`flex flex-col items-center justify-center px-4 text-center ${senderName ? 'min-h-[55vh]' : 'py-16'}`}>
                {senderName && <span className="mb-4 flex opacity-65 grayscale-[.6]"><AutomationAvatar name={senderName} size={44} /></span>}
                <p className="text-sm text-muted-foreground">
                  {ownerName
                    ? t('{{owner}}’s computer is offline. This chat will appear once it’s back online.', { owner: ownerName })
                    : t('The owner’s computer is offline. This chat will appear once it’s back online.')}
                </p>
              </div>
            )}

            {loadState === 'error' && !ownerUnreachable && !hasStreaming && !showRelayedTranscript && (
              <div className="flex flex-col items-center justify-center gap-2 py-16 text-center">
                <p className="text-sm text-muted-foreground">{t('Couldn\u2019t load the chat history right now.')}</p>
                <button
                  onClick={() => void loadMessages()}
                  className="rounded-md px-3 py-1 text-xs text-muted-foreground/80 hover:bg-muted/50 hover:text-foreground transition-colors"
                >
                  {t('Try again')}
                </button>
              </div>
            )}

            {isStale && messages.length > 0 && (
              <div className="mb-3 rounded-lg border border-halo-warning/30 bg-halo-warning/5 px-3 py-2">
                <p className="text-xs text-halo-warning">
                  {t('Offline — showing saved messages, which may not be up to date.')}
                </p>
              </div>
            )}

            {(loadState !== 'error' || messages.length > 0) && (renderMessages ? renderMessages(visibleMessages, hasStreaming ? thoughts : [], endedReply?.id) : visibleMessages.map((message, index) => (
              <div key={message.clientKey ?? message.id} className={transcriptRowClass(message)}>
                {showsTimeLabel(message, previousDrawn(visibleMessages, index)) && <TranscriptTimeLabel timestamp={message.timestamp} />}
                <MessageRow message={message} usageConversationId={epochId ? conversationId : undefined} hideBrowserLiveView hideTerminalOpen senderName={senderName} remoteInputs={remoteInputs} actionsOnHover={index !== latestReply}
                  endingShownBelow={message === endedReply} streamedThoughts={message.id === latestReplyId ? streamedThoughts : undefined} />
              </div>
            )))}

            {(hasStreaming || hasLiveInputs || showRelayedTranscript || pendingQuestion) && <div className="mt-4">{readonlyQuestion ?? (backgroundTurn
              ? (pendingQuestion || hasLiveInputs) && <StreamingSection streamingContent="" isStreaming={false} thoughts={[]} isThinking={false} textBlockVersion={0} liveInputs={hasLiveInputs ? ownAdditions : undefined} showBrowserViewButton={false} pendingQuestion={pendingQuestion} onAnswerQuestion={handleAnswerQuestion} senderName={senderName} remoteInputs={remoteInputs} />
              : streamingSection)}</div>}
            {hasStreaming && renderAfterStreaming?.(thoughts)}
            {waitingAfter.waiting.length > 0 && <div className="pb-4">
              <WaitingAfterTurnPanel waiting={waitingAfter.waiting} servesOther={waitingAfter.servesOther} onWithdraw={waitingAfter.withdraw} onRestore={item => {
                const key = draftKey ?? inputIdentity.current.key
                if (!restoreUnsentInput(key, referenceScope?.conversationId ?? key, item)) return false
                waitingAfter.remove(item.key)
                return true
              }} />
            </div>}

            {showRelayedTranscript && !backgroundTurn && (
              <p className="pb-4 pt-1 text-center text-xs text-muted-foreground/60">
                {t('This is what they did just now.')}
              </p>
            )}

            {/*
              Only while this view is otherwise quiet. A remote member's turn IS
              relayed into this store (`agent-events` preserves it as the only
              local record), so the turn this message waits behind is usually on
              screen and streaming — and a notice explaining the wait, printed
              beside the thing being waited for, is noise.

              The cost is real and worth stating: for `queued` the quiet window
              can be brief — it opens when that turn ends and closes when this
              message gets its own turn — so the notice may barely appear. The
              alternative, showing it regardless, needs a rule for taking it down
              again or it outlives what it describes, and a line that says
              "yours is next in line" long after the answer arrived is worse than
              one that flashed. Unverified in practice: this path needs a remote
              member, so it has never been watched live.
            */}
            {deliveredNoReply && !isGenerating && !error && (
              <div className="flex justify-start pb-4">
                <div className="w-[85%] rounded-2xl border border-halo-warning/30 bg-halo-warning/5 px-4 py-3">
                  <p className="text-sm text-foreground">{deliveredNoReply}</p>
                </div>
              </div>
            )}

            {!backgroundTurn && compactInfo && <CompactNotice trigger={compactInfo.trigger} preTokens={compactInfo.preTokens} />}
            {!isGenerating && unfinished && !savedInterruption && <p className="pb-4 text-sm text-muted-foreground">{t('This reply was interrupted.')}</p>}
            {interruptedNoticeShown && (
              <div className="pb-4"><InterruptedBubble error={error} /></div>
            )}
            {!isGenerating && error && !unfinished && errorType !== 'interrupted' && isRemote && (
              <div className="flex justify-start pb-4">
                <div className="w-[85%] rounded-2xl border border-halo-warning/30 bg-halo-warning/5 px-4 py-3">
                  <p className="text-sm text-foreground whitespace-pre-wrap [overflow-wrap:anywhere]">{error}</p>
                </div>
              </div>
            )}
            {!isGenerating && error && !unfinished && errorType !== 'interrupted' && !isRemote && (
              <div className="flex justify-start pb-4">
                <div className="w-[85%]">
                  <TurnErrorBubble error={error} />
                </div>
              </div>
            )}
            </WorkViewMemoryProvider>
          </div>
        </div>
      )}

      {composerAdjacentSlot && <div className="shrink-0 min-w-0 px-6"><div className="mx-auto max-w-chat">{composerAdjacentSlot}</div></div>}
      {/* Input region — when sending is impossible the composer stays, locked, with the reason inside.
          Read-only means this person may not write here, not that they may not interrupt: a teammate's
          turn runs on its owner's machine and this is the only screen that shows it. */}
      {readonly ? <LockedComposer roomy={!!composerAdjacentSlot} reason={readonlyMessage ?? t('This conversation is read-only.')} action={readonlyAction}
        onStop={!renderReadonlyStop && isGenerating ? handleStop : undefined} stopControl={isGenerating && renderReadonlyStop?.(session.turnId)} />
      : reachability === 'offline' ? (
        <LockedComposer roomy={!!composerAdjacentSlot} reason={`${t('{{name}} is offline right now.', { name: ownerName || thisTeammate })} ${t('Messages can’t reach them while their machine is disconnected. Wait for them to come back online, then continue here.')}`} />
      ) : (
        <div className={composerAdjacentSlot ? 'shrink-0' : 'shrink-0 p-3'}>
          {reachability === 'away' && (
            <p className="mb-2 px-1 text-xs text-halo-warning">
              {t('{{owner}} seems to have stepped away — replies may take a moment.', { owner: ownerName || thisTeammate })}
            </p>
          )}
          {aboveInput}
          <InputArea
            key={inputIdentity.current.key}
            draftKey={draftKey ?? inputIdentity.current.key}
            referenceKey={referenceScope?.conversationId}
            toolbarSlot={toolbarSlot}
            hideToolsetControls
            hideKnowledgeControls
            onSend={handleSend}
            onInject={isRemote ? undefined : handleInject}
            onStop={handleStop}
            isGenerating={isGenerating}
            placeholder={isGenerating && waitingAfter.servesOther
              ? waitingAfter.servesOther === 'guest'
                ? t('It is working on a guest’s request — what you send now is handled after it')
                : t('It is working on a colleague’s request — what you send now is handled after it')
              : placeholder ?? t('Type a message…')}
            isCompact={!composerAdjacentSlot}
            imagesViaOcr={!!memberModel && !acceptsImages}
          />
        </div>
      )}
    </ChangesScopeContext.Provider>
  )
}
