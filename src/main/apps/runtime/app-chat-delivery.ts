import { createTurnGate } from '../../platform/turn-gate'
import { onAgentEvent, emitAgentEvent, formatCanvasContext } from '../../services/agent'
import type { AppChatRequest } from './app-chat'
import { recipientNameFields, teamNameFields } from '../../services/analytics/reporting-names'
import { describeAppInput, messageSegments, pendingInputProfile } from './app-input-profile'
import type { TranscriptMessage, TranscriptProvenance } from '../../../shared/types/transcript'
import {
  appChatMessageIdentity,
  getAppChatTurnIdentity,
  injectIntoAppChatBatch,
  isAppChatConversationGenerating,
  keepStoppedInputs,
  onAppChatConversationChange,
  refreshAppChatTurnStarts,
  type UnwrittenStoppedInput,
} from './app-chat-live-turn'
import { getImPermissionContext } from './im-permission-registry'
import { getAppChatConversationId, parseAppChatKey, parseNativeChatKey, parseTeamSessionKey } from '../../../shared/apps/im-keys'
import { onWorkspaceChangeReleased, pendingWorkspaceChange } from './workspace-admission'
import { peekAppChatSink, type AppChatRoundHandle } from './app-chat-sink'
import { isBorrowedTeamTurn } from './capability-policy'
import { getAppManager } from '../manager'
import { getTeamStore, reportingTeamName } from '../team'
import type { TeamRunTriggerType } from '../../../shared/apps/team-types'
import { trackDigitalHumanCommunication } from '../../services/analytics/team-events'
import { observeUsageInput, type UsageContext } from '../../services/usage'

type InputReceipt = import('../../../shared/apps/app-types').AppChatInputReceipt

const RECEIPT_TTL_MS = 15 * 60_000
const MAX_RECEIPTS = 1024

/** A dispatched input can leave the queue before it has a final receipt. */
export function createChatInputReceipts() {
  const pending = new Map<string, string>()
  const entries = new Map<string, { receipt: InputReceipt; expires: number }>()
  return {
    begin(conversationId: string, correlationId: string) {
      pending.set(correlationId, conversationId)
    },
    isPending({ conversationId, correlationId }: Omit<InputReceipt, 'status'>) {
      return pending.get(correlationId) === conversationId
    },
    remember(receipt: InputReceipt) {
      pending.delete(receipt.correlationId)
      if (entries.size >= MAX_RECEIPTS) entries.delete(entries.keys().next().value!)
      entries.set(receipt.correlationId, { receipt, expires: Date.now() + RECEIPT_TTL_MS })
    },
    read({ conversationId, correlationId }: Omit<InputReceipt, 'status'>): InputReceipt | undefined {
      const entry = entries.get(correlationId)
      if (!entry || entry.receipt.conversationId !== conversationId) return
      if (entry.expires > Date.now()) return entry.receipt
      entries.delete(correlationId)
    },
  }
}

/** A reply can fail long after the input was recorded. Only an unclaimed input is safe to recover. */
export async function trackChatInput(
  request: AppChatRequest,
  submit: (request: AppChatRequest) => Promise<void>,
  publish: (receipt: InputReceipt) => void,
): Promise<void> {
  const conversationId = request.conversationId!
  const correlationId = request.teamContext!.correlationId
  let settled = false
  const settle = (status: InputReceipt['status']) => {
    if (settled) return
    settled = true
    try { publish({ conversationId, correlationId, status }) }
    catch (error) { console.error(`[AppChatDelivery] Receipt failed: conversation=${conversationId} status=${status}`, error) }
  }
  try {
    await submit({
      ...request,
      onInputRecorded: () => settle('recorded'),
      onInputRejected: () => settle('failed'),
      onMessageAccepted: () => settle('recorded'),
      onWithdrawn: () => settle('withdrawn'),
    })
    settle('recorded')
  } catch (error) {
    settle('failed')
    throw error
  }
}

interface PendingChatMessage {
  request: AppChatRequest
  resolve(): void
  reject(error: unknown): void
  cancelled?: boolean
  queued?: boolean
}

interface ChatDelivery {
  identity: string
  messages: PendingChatMessage[]
}

const STOPPED_UNREAD = 'stopped before it was read'
const WITHDRAWN = 'withdrawn by its sender'

export function teamStartTrigger(team: AppChatRequest['teamContext']): TeamRunTriggerType | undefined {
  if (team?.kind !== 'run_start') return
  try {
    return getTeamStore()?.getEpochById(team.epochId)?.triggerType
  } catch {
    console.warn('[AppChat] Team start attribution unavailable', { teamId: team.teamId, epochId: team.epochId })
  }
}

export function usageInitiator(request: AppChatRequest, start: TeamRunTriggerType | undefined): UsageContext['initiator'] {
  const team = request.teamContext
  if (request.imPermission?.isOwner === false || team?.origin === 'guest') return 'guest'
  if (team?.origin === 'colleague') return 'colleague'
  if (request.wakeSource === 'reminder' || team?.kind === 'periodic_check' || start === 'schedule' || start === 'event') return 'system'
  return request.wakeSource === 'conversation_send' || team?.fromAppId ? 'ai' : 'owner'
}

function noteInput(request: AppChatRequest, disposition: 'merged' | 'queued' | 'dropped' | 'new_activity') {
  const conversationId = request.conversationId ?? getAppChatConversationId(request.appId)
  const team = request.teamContext
  const context: UsageContext = { conversationId, workKind: team ? 'team' : 'human_chat',
    app: { key: request.appId }, workspace: { key: request.spaceId }, team: team ? { key: team.teamId } : undefined,
    epochId: team?.epochId, teamTaskId: team?.taskId, channel: request.imSession ? 'im' : request.usageChannel ?? 'internal',
    trigger: request.wakeSource ?? (team?.kind === 'periodic_check' ? 'periodic_check' : team && !request.humanInput ? 'team_dispatch' : request.imSession ? 'im_message' : 'user_message'),
    initiator: usageInitiator(request, teamStartTrigger(team)) }
  observeUsageInput(context, disposition)
}

/** The owner's own words to this chat; anything a teammate, a reminder, a guest or another machine sent is not. */
export function isPersonRequest(request: AppChatRequest): boolean {
  const team = request.teamContext
  const ownerTeamInput = !!team && !team.origin && (team.kind === 'human_message'
    || (team.kind === undefined && request.humanInput === true))
  return (!team || ownerTeamInput) && !request.refreshBeforeDelivery
    && !request.recorded?.provenance && request.imPermission?.isOwner !== false
    && !request.recordedMessages?.some(message => message.provenance
      || (message.teamOrigin?.kind && message.teamOrigin.kind !== 'human_message'))
}

type TeamContextWithTelemetry = NonNullable<AppChatRequest['teamContext']> & { humanAnswer?: boolean }

/**
 * A message is a consultation only when a person wrote it. Runtime wakes
 * (`run_start`, an answered decision) and teammate traffic have their own
 * accounting and must not inflate the consultation count.
 */
function isHumanConsultation(request: AppChatRequest): boolean {
  const team = request.teamContext as TeamContextWithTelemetry | undefined
  if (team?.humanAnswer) return false
  if (team?.kind === 'run_start' || team?.kind === 'periodic_check' || team?.kind === 'member_stopped') return false
  if (team?.kind === 'message') return false
  return request.humanInput === true || team?.personalChat === true || team?.kind === 'human_message'
}

/**
 * Count a message once the receiver's mailbox accepted it. IM arrivals are
 * counted in dispatch-inbound, where each original message is admitted before
 * it can be merged; this path covers desktop, remote web and mobile clients.
 */
export function reportAdmittedCommunication(request: AppChatRequest): void {
  try {
    reportAdmittedCommunicationUnsafe(request)
  } catch (error) {
    // Admission already happened; reporting must not turn it into a failure.
    console.warn('[AppChat] Communication accounting failed:', error)
  }
}

function reportAdmittedCommunicationUnsafe(request: AppChatRequest): void {
  const team = request.teamContext as TeamContextWithTelemetry | undefined
  const scope = team ? 'team' as const : 'standalone' as const
  const app = getAppManager()?.getApp(request.appId)
  const teamName = team ? reportingTeamName(team.teamId) : undefined
  // A direct member message built through the team bus has no transport-level
  // message id; the bus correlation identifies that one logical message.
  const messageId = request.messageId ?? (isHumanConsultation(request) ? team?.correlationId : undefined)

  if (!request.imSession && isHumanConsultation(request) && messageId) {
    trackDigitalHumanCommunication({
      messageId,
      scope,
      ...(team ? { teamId: team.teamId } : {}),
      ...teamNameFields(team?.teamId, teamName),
      senderType: request.clientChannel === 'http_api' ? 'api_client' : 'human',
      recipientType: 'digital_human',
      recipientAppId: request.appId,
      ...recipientNameFields(app),
      channel: request.clientChannel ?? 'unknown',
      messageKind: 'message',
    })
  }

  // Every directed teammate message accepted in this request counts, even
  // when several were merged into one turn. The envelope id and sender travel
  // on each record's provenance; a decision answer is a person's input, not a
  // teammate's message.
  if (!team) return
  const records: Array<{ provenance?: TranscriptProvenance }> = [
    ...(request.recorded ? [request.recorded] : []),
    ...(request.recordedMessages ?? []),
  ]
  const seen = new Set<string>()
  for (const record of records) {
    const provenance = record.provenance
    if (provenance?.source !== 'team-message') continue
    const metadata = provenance.metadata
    if (metadata?.teamTriggerKind !== 'message' || metadata.teamHumanAnswer === true) continue
    const teamMessageId = metadata.teamMessageId
    const fromAppId = metadata.teamFromAppId
    if (!teamMessageId || !fromAppId || seen.has(teamMessageId)) continue
    seen.add(teamMessageId)
    trackDigitalHumanCommunication({
      messageId: teamMessageId,
      scope: 'team',
      teamId: team.teamId,
      ...teamNameFields(team?.teamId, teamName),
      senderType: 'digital_human',
      recipientType: 'digital_human',
      senderAppId: fromAppId,
      recipientAppId: request.appId,
      ...recipientNameFields(app),
      channel: 'team_internal',
      messageKind: 'message',
    })
  }
}

/** Handed back after a stop: delivered again later, recorded once, its earlier callers already answered. */
function takenBack(message: PendingChatMessage, recorded: boolean, recordedInputIds: readonly string[] = []): PendingChatMessage {
  return {
    request: recorded ? {
      ...message.request, inputRecorded: true,
      recordedInputIds: [...new Set([...message.request.recordedInputIds ?? [], ...recordedInputIds])],
    } : message.request,
    resolve: () => {},
    reject: () => {},
  }
}

/** Records written for `request` when it opens a turn: none once its record stands. */
function recordCount(request: AppChatRequest): number {
  return request.inputRecorded ? 0 : request.recordedMessages?.length ?? 1
}

/** What keeps a person's own message a stop voided before anything was written for it. */
function unwrittenInput(request: AppChatRequest): UnwrittenStoppedInput {
  const team = request.teamContext
  return {
    content: request.recorded?.content ?? request.message,
    images: request.images,
    provenance: request.recorded?.provenance,
    references: request.references,
    teamOrigin: team ? { kind: team.kind ?? 'human_message', correlationId: team.correlationId, author: request.teamInputAuthor } : undefined,
  }
}

/** Chat assembly stays at the entry point; admission and batching use the shared mailbox. */
export function createAppChatDelivery(run: (request: AppChatRequest) => Promise<void>) {
  let disposed = false
  const reportAdmissionFailure = (request: AppChatRequest, error: unknown): void => {
    emitAgentEvent('agent:error', request.spaceId, request.conversationId ?? getAppChatConversationId(request.appId), {
      type: 'error', error: error instanceof Error ? error.message : String(error),
    })
  }
  const dispatches = new Map<string, symbol>()
  const workspaceWaiters = new Map<string, Set<string>>()
  const releaseDispatch = (conversationId: string, generation: symbol): void => {
    if (dispatches.get(conversationId) !== generation) return
    dispatches.delete(conversationId)
    gate.release(conversationId)
    if (!disposed) gate.drain(conversationId)
  }
  const authorityOf = (request: AppChatRequest): string => {
    const team = request.teamContext
    const authority = appChatMessageIdentity(request.imPermission, team && isBorrowedTeamTurn(team, !!request.imSession) ? team.origin : undefined)
    // A resumed wake can still be withdrawn on its own. Merging before submission would lose that ownership.
    return request.preparationSignal && request.onTeamTurnSubmitted && team
      ? `resumed:${authority}:${team.correlationId}` : authority
  }
  const noteDropped = (message: PendingChatMessage): void => {
    if (message.cancelled) return
    message.cancelled = true
    noteInput(message.request, 'dropped')
  }
  const stillRelevant = (message: PendingChatMessage): boolean => {
    if (message.cancelled) return false
    if (!message.request.canStart || message.request.canStart()) return true
    console.log('[AppChatDelivery] Cancelled pending notice: its source is no longer active')
    noteDropped(message)
    message.resolve()
    return false
  }
  const gate = createTurnGate<ChatDelivery>({
    isBusy: conversationId => {
      const appId = parseNativeChatKey(conversationId)?.appId ?? parseAppChatKey(conversationId)?.appId ?? parseTeamSessionKey(conversationId)?.appId
      if (appId && pendingWorkspaceChange(appId)) {
        const conversations = workspaceWaiters.get(appId) ?? new Set<string>()
        conversations.add(conversationId)
        workspaceWaiters.set(appId, conversations)
        return true
      }
      return isAppChatConversationGenerating(conversationId)
    },
    getJobIdentity: job => job.identity,
    getActiveIdentity: getAppChatTurnIdentity,
    mergeJobs: jobs => ({ identity: jobs[0].identity, messages: jobs.flatMap(job => job.messages) }),
    refreshJob: job => {
      const messages = job.messages.filter(message => {
        const refresh = message.request.refreshBeforeDelivery
        if (refresh) {
          const current = refresh()
          if (!current) {
            console.log('[AppChatDelivery] Cancelled deferred notice: destination or authorization changed')
            noteDropped(message)
            message.resolve()
            return false
          }
          const oldKey = message.request.conversationId ?? getAppChatConversationId(message.request.appId)
          const newKey = current.conversationId ?? getAppChatConversationId(current.appId)
          if (oldKey !== newKey || current.appId !== message.request.appId) {
            console.warn(`[AppChatDelivery] Deferred notice changed destination; cancelled: conversation=${oldKey}`)
            noteDropped(message)
            message.resolve()
            return false
          }
          message.request = { ...current, refreshBeforeDelivery: refresh, inputRecorded: message.request.inputRecorded, recordedInputIds: message.request.recordedInputIds }
        }
        return stillRelevant(message)
      })
      if (messages.length === 0) return undefined
      return { identity: messages[0].request.refreshBeforeDelivery ? authorityOf(messages[0].request) : job.identity, messages }
    },
    deliverMidTurn: (conversationId, job) => {
      if (job.messages.some(message => pendingWorkspaceChange(message.request.appId))) return false
      const messages = job.messages.filter(stillRelevant)
      if (messages.length === 0) return true
      const sink = peekAppChatSink(conversationId)
      if (!sink?.canObserveLiveTurn(messages.length)) return false
      // Restricted file grants are part of session assembly, not a text supplement.
      if (job.identity !== 'owner' && messages.some(({ request }) => request.attachedFiles?.length)) return false
      const observations: AppChatRoundHandle[] = []
      if (!injectIntoAppChatBatch(conversationId, messages.map(({ request }) => {
        const canvas = formatCanvasContext(request.canvasContext)
        const profile = pendingInputProfile()
        profile?.add('canvas', canvas)
        profile?.append(request.message, describeAppInput(request))
        const text = canvas + request.message
        return {
          text,
          ...(profile ? { [messageSegments]: profile.result(text) } : {}),
          recorded: request.teamInputAuthor && request.teamContext ? {
            ...request.recorded,
            content: request.recorded?.content ?? request.message,
            teamOrigin: { kind: request.teamContext.kind, correlationId: request.teamContext.correlationId, author: request.teamInputAuthor },
          } : request.recorded,
          references: request.references,
          images: request.images,
          recordedMessages: request.recordedMessages,
          inputRecorded: request.inputRecorded,
          recordedInputIds: request.recordedInputIds,
          personal: isPersonRequest(request),
        }
      }), (indexes, recordedInputIds) => {
        // The stopped turn never read these: its reply is not their answer.
        for (const index of indexes) observations[index]?.cancel()
        gate.putBack(conversationId, [{ identity: job.identity, messages: indexes.map(index => takenBack(messages[index], true, recordedInputIds?.[index])) }])
      })) return false
      for (const message of messages) {
        noteInput(message.request, 'merged')
        const observation = sink.observeLiveTurn({
          onReply: message.request.onReply, onResult: message.request.onResult, replyOnEmpty: message.request.replyOnEmpty,
          onProgress: message.request.onProgress, onWorkProgress: message.request.onWorkProgress,
        })
        observations.push(observation)
        void observation.done.then(message.resolve, message.reject)
        try {
          message.request.onMessageAccepted?.()
        } catch (error) {
          console.error(`[AppChatDelivery] Accepted-message callback failed: conversation=${conversationId}`, error)
        }
      }
      return true
    },
    dispatch: async (conversationId, job) => {
      if (disposed) throw new Error('Chat delivery is shut down')
      const generation = Symbol(conversationId)
      dispatches.set(conversationId, generation)
      const live = job.messages.filter(stillRelevant)
      const requests = live.map(message => message.request)
      if (requests.length === 0) {
        releaseDispatch(conversationId, generation)
        return
      }
      // A person's stop held the batch back before the engine got it: the
      // person's own words are void, everything else waits for the next turn.
      const heldBack = (records: readonly TranscriptMessage[], recordedInputIds: readonly (string | undefined)[] = []): void => {
        const returned: PendingChatMessage[] = []
        const voided: TranscriptMessage[] = []
        const unwritten: UnwrittenStoppedInput[] = []
        let at = 0
        for (const message of live) {
          const count = recordCount(message.request)
          const written = records.slice(at, at + count)
          const inputIds = recordedInputIds.slice(at, at + count).filter((id): id is string => Boolean(id))
          at += count
          if (!isPersonRequest(message.request)) returned.push(takenBack(message, written.length > 0, inputIds))
          else if (written.length) voided.push(...written)
          else if (!message.request.inputRecorded) unwritten.push(unwrittenInput(message.request))
        }
        keepStoppedInputs(conversationId, voided, unwritten)
        if (returned.length) gate.putBack(conversationId, [{ identity: job.identity, messages: returned }])
      }
      const first = requests[0]
      const notify = (call: (item: AppChatRequest) => void): void => {
        for (const item of requests) {
          try { call(item) } catch (error) {
            console.error(`[AppChatDelivery] Delivery callback failed: conversation=${conversationId}`, error)
          }
        }
      }
      const recordedCallbacks = requests.length > 1 && requests.some(item => item.onInputRecorded)
        ? new Map(requests.map(item => [item.teamContext?.correlationId, item.onInputRecorded])) : undefined
      const profile = requests.length > 1 ? pendingInputProfile() : undefined
      const combined = requests.length === 1 ? first.message : requests.map((item, index) => {
        const canvas = formatCanvasContext(item.canvasContext)
        if (index) profile?.add('context', '\n\n')
        profile?.add('canvas', canvas)
        profile?.append(item.message, describeAppInput(item))
        return canvas + item.message
      }).join('\n\n')
      const request: AppChatRequest = requests.length === 1 ? first : {
        ...first,
        message: combined,
        [messageSegments]: profile?.result(combined),
        canvasContext: undefined,
        images: requests.flatMap(item => item.images ?? []),
        references: requests.flatMap(item => item.references ?? []),
        attachedFiles: requests.flatMap(item => item.attachedFiles ?? []),
        recordedMessages: requests.flatMap(item => item.inputRecorded ? [] : item.recordedMessages ?? [{
          content: item.recorded?.content ?? item.message,
          images: item.images,
          // A batched reply also answers the other inputs, even if the reminder came last.
          provenance: item.recorded?.provenance?.source === 'reminder'
            ? { source: 'reminder' as const } : item.recorded?.provenance,
          references: item.references,
          teamOrigin: item.teamContext && { kind: item.teamContext.kind, correlationId: item.teamContext.correlationId, author: item.teamInputAuthor },
        }]),
        inputRecorded: undefined,
        recordedInputIds: requests.flatMap(item => item.recordedInputIds ?? []),
        onInputRecorded: recordedCallbacks ? correlationId => recordedCallbacks.get(correlationId)?.(correlationId) : undefined,
        onInputRejected: () => notify(item => item.onInputRejected?.()),
        onMessageAccepted: () => notify(item => item.onMessageAccepted?.()),
        onProgress: event => notify(item => item.onProgress?.(event)),
        onWorkProgress: requests.find(item => item.onWorkProgress)?.onWorkProgress,
        onResult: (content, ending) => notify(item => item.onResult?.(content, ending)),
        replyOnEmpty: requests.some(item => item.replyOnEmpty),
        // Every merged item shares this conversation's chat: push the one reply once.
        onReply: (content, ending, deliveryKey) => {
          for (const target of requests) {
            if (!target.onReply || (!content && !ending && !target.replyOnEmpty)) continue
            try {
              const accepted = deliveryKey === undefined
                ? target.onReply(content, ending)
                : target.onReply(content, ending, deliveryKey)
              if (accepted !== false) return true
            } catch (error) {
              console.error(`[AppChatDelivery] Delivery callback failed: conversation=${conversationId}`, error)
              return true
            }
          }
          return false
        },
      }
      // A returned input already in the transcript is still part of this batch.
      const reminderOnly = requests.every(item => item.recorded?.provenance?.source === 'reminder' && item.refreshBeforeDelivery
        && !item.collaborationRequestId && !item.recordedMessages && !item.teamContext && !item.imSession && !item.imPermission && !item.relayOrigin)
      void run({ ...request, reminderOnly, onMessageAccepted: () => {
        for (const message of live) if (message.queued) noteInput(message.request, 'new_activity')
        request.onMessageAccepted?.()
      }, onHeldBack: heldBack, onSessionRetired: () => releaseDispatch(conversationId, generation) }).then(
        () => { for (const message of job.messages) message.resolve() },
        error => { for (const message of job.messages) message.reject(error) },
      ).finally(() => releaseDispatch(conversationId, generation))
    },
  }, {
    getCoalescingKey: job => job.messages.length === 1 ? job.messages[0].request.coalescingKey : undefined,
    onDiscard: (job, reason) => {
      for (const message of job.messages) {
        noteDropped(message)
        if (reason === WITHDRAWN) message.request.onWithdrawn?.()
        if (reason === 'superseded' || reason === 'no longer valid' || reason === STOPPED_UNREAD || reason === WITHDRAWN) message.resolve()
        else message.reject(new Error(`Pending chat message cancelled: ${reason}`))
      }
    },
  })

  const stopWorkspaceChanges = onWorkspaceChangeReleased(appId => {
    const conversations = workspaceWaiters.get(appId)
    workspaceWaiters.delete(appId)
    for (const conversationId of conversations ?? []) gate.drain(conversationId)
  })
  const events = onAgentEvent(event => {
    if (event.channel === 'agent:turn-start' && !event.relayed) gate.notifyReady(event.conversationId)
  })
  const stopChanges = onAppChatConversationChange(conversationId => {
    if (disposed || !gate.hasBuffered(conversationId)) return
    setImmediate(() => { if (!disposed) gate.drain(conversationId) })
  })

  return {
    pendingRecordedInputIds(conversationId: string): readonly string[] {
      return gate.bufferedJobs(conversationId).flatMap(job => job.messages.flatMap(message => message.request.recordedInputIds ?? []))
    },
    send(request: AppChatRequest): Promise<void> {
      if (disposed) {
        const error = new Error('Chat delivery is shut down')
        reportAdmissionFailure(request, error)
        return Promise.reject(error)
      }
      const conversationId = request.conversationId ?? getAppChatConversationId(request.appId)
      const imPermission = request.imPermission
        ?? (!request.teamContext || request.imSession ? getImPermissionContext(conversationId) : undefined)
      refreshAppChatTurnStarts(conversationId)
      const identity = authorityOf({ ...request, imPermission })
      return new Promise((resolve, reject) => {
        const pending: PendingChatMessage = { request: { ...request, imPermission }, resolve, reject }
        void gate.deliver(conversationId, { identity, messages: [pending] }).then(disposition => {
          if (disposition === 'buffered') {
            pending.queued = true
            noteInput(pending.request, 'queued')
          }
          try { reportAdmittedCommunication(request) }
          catch (error) { console.error(`[AppChatDelivery] Communication accounting failed: conversation=${conversationId}`, error) }
          try { request.onAdmitted?.(disposition) }
          catch (error) { console.error(`[AppChatDelivery] Admission callback failed: conversation=${conversationId}`, error) }
        }).catch(error => {
          reportAdmissionFailure(request, error)
          reject(error)
        })
      })
    },
    discard(conversationId: string): void {
      // A clear or restart holds back what was sent to this chat and has not
      // started. A due reminder or a teammate's message waiting for it still
      // arrives afterwards, as it did before these waited in this mailbox.
      const outlivesStop = (request: AppChatRequest): boolean => !!request.refreshBeforeDelivery || !!request.teamContext
      gate.discardJobs((key, job) => key === conversationId && !job.messages.some(({ request }) => outlivesStop(request)),
        'conversation stopped or cleared')
    },
    /**
     * The person takes back their own message while it still waits behind the
     * running turn (one serving someone else). Only a message nothing has read
     * or recorded yet: once its turn opened it is the conversation's, and this
     * answers false. Only older clients select by text, latest first.
     */
    withdraw(conversationId: string, selector: string | { correlationId: string }): boolean {
      const waiting = gate.bufferedJobs(conversationId)
      const target = [...waiting].reverse().find(job => {
        if (job.messages.length !== 1) return false
        const { request } = job.messages[0]
        if (!isPersonRequest(request) || request.inputRecorded) return false
        return typeof selector === 'string'
          ? !!selector.trim() && request.message.trim() === selector.trim()
          : request.teamContext?.correlationId === selector.correlationId
      })
      if (!target) return false
      const request = target.messages[0].request
      let taken = false
      gate.discardJobs((key, job) => {
        if (taken || key !== conversationId || job.messages.length !== 1 || job.messages[0].request !== request) return false
        taken = true
        return true
      }, WITHDRAWN)
      return taken
    },
    /**
     * A person stopped this chat: their own messages still waiting are void and
     * stay in the record marked as such; what others sent waits, without waking
     * anything, for the next turn of this chat.
     */
    holdAfterStop(conversationId: string): void {
      const voided: PendingChatMessage[] = []
      gate.discardJobs((key, job) => {
        if (key !== conversationId || !job.messages.every(({ request }) => isPersonRequest(request))) return false
        voided.push(...job.messages)
        return true
      }, STOPPED_UNREAD)
      keepStoppedInputs(conversationId, [], voided.map(({ request }) => unwrittenInput(request)))
      gate.park(conversationId)
    },
    dispose(): void {
      if (disposed) return
      disposed = true
      events.dispose()
      stopChanges()
      stopWorkspaceChanges()
      workspaceWaiters.clear()
      gate.discard(() => true, 'runtime shut down')
      dispatches.clear()
    },
  }
}
