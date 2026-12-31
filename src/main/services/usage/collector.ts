import { createHash, randomUUID } from 'node:crypto'
import type { SdkFrameObserver, SdkUsageSession } from '../agent'
import type { UsageDispatchFact, UsageDispatchStart } from '../../openai-compat-router'
import { readWireUsage } from '../../openai-compat-router/usage'
import { runResultFailed, type RunUsageObservation, type RunUsageResult } from '../../../shared/apps/run-usage'
import { buildRunSenderKey } from '../../../shared/apps/im-keys'
import type { ActivityOutcome, UsageEndedBy } from '../../../shared/types/usage'
import { materializeFact, type UsageContext, type UsageFact, type UsageFactInput, type UsageFactKind } from './facts'
import { normalizeUsage, type UsageComponentKey } from './metrics'
import { InputSources } from './input-profile'

const MAX_PENDING = 10_000
const unattributed: UsageContext = { workKind: null, trigger: 'system', channel: 'internal', initiator: 'system' }
interface Activity { activityId: string; segmentId: string; executionId: string; context: UsageContext; commands: number; startedAt: number; endedAt?: number; linked?: boolean }
interface ToolStart { name: string; at: number }
interface Session extends SdkUsageSession {
  active?: Activity
  previous?: Activity
  autonomousContext?: UsageContext
  pendingInputs?: Set<{ attach: UsageAttach; at: number }>
  untrackedInputs?: { remaining: number }
  hostOwnsTurn?: boolean
  initialized?: boolean
  cleared?: 'pending' | 'before_init' | 'turn' | 'execution'
  attachedAt?: number
  pendingDispatches?: Array<() => void>
  runExecution?: { activityId: string; executionId: string; context: UsageContext; stopReason?: UsageAttach['runStopReason'] }
  tools: Map<string, ToolStart>
  retry?: { attempt: number; delay: number; at: number }
  nativeRequest?: { id: string; model: string; at: number; raw: NativeUsage; outcome: 'succeeded' | 'unknown' }
  nativeRequests?: Set<string>
  toolOutcomes?: Set<string>
  mcpStatus?: Map<string, 'connected' | 'failed' | 'disconnected'>
  toolset?: Set<string>
  background?: Map<string, { active?: Activity; toolCallId?: string; terminal?: Record<string, any> }>
}

interface NativeUsage { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number; reasoning_tokens?: number }

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\u0000-\u001f\u007f]/.test(value) ? value : undefined
}
function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}
function callKey(id: string, requestId?: string, attempt?: number) {
  return requestId ? `${requestId}#${attempt ?? ''}:${id}` : `:${id}`
}
function object(value: unknown): Record<string, any> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : undefined
}

export function usageConversationKey(id: string): string {
  return id.startsWith('app-chat:') ? `chat:${createHash('sha256').update(id).digest('hex')}` : id
}

export interface UsageAttach {
  context: UsageContext
  executionId?: string
  runStopReason?: () => Extract<UsageEndedBy, 'user_stop' | 'controller_stop' | 'shutdown' | 'internal_stop'> | undefined
  queuedAt?: number
  preparingAt?: number
  provenance?: 'new' | 'resumed' | 'recovered'
}

export function createUsageCollector(enqueue: (fact: UsageFact, liveDispatch?: string) => void, now = Date.now, workspaceName?: (id: string) => string | undefined,
  sourceName?: (id: string) => string | undefined, appVersion?: string) {
  const environment = { appVersion, platform: process.platform, arch: process.arch }
  const sessions = new Map<string, Session>()
  let dictionaries: Map<string, InputSources> | undefined
  function inputSources(session: Session) {
    const recent = dictionaries ??= new Map<string, InputSources>()
    const sources = recent.get(session.key) ?? new InputSources()
    recent.delete(session.key)
    recent.set(session.key, sources)
    // A cold session can still attribute categories after losing its name bindings.
    if (recent.size > 128) recent.delete(recent.keys().next().value!)
    return sources
  }
  const liveTurns = new Map<string, Activity>()
  const latestEndedTurns = new Map<string, Activity>()
  let generation = 0
  let clearedAt = -Infinity
  const clearedThrough = new Map<string, number>()
  let activeCount = 0
  let toolCount = 0
  let lastGapAt = -Infinity

  function add<K extends UsageFactKind>(input: UsageFactInput<K>, liveDispatch?: string) {
    const ctx = input.context
    const conversationId = ctx?.conversationId
    const context = conversationId?.startsWith('app-chat:') && ctx ? { ...ctx, conversationId: usageConversationKey(conversationId) } : ctx
    enqueue(materializeFact({ ...input, context }, now()) as UsageFact, liveDispatch)
  }
  function gap(reason: string, active?: Activity) {
    const at = now()
    if (at - lastGapAt >= 60_000) {
      console.warn('[Usage] Incomplete execution attribution', { reason })
      lastGapAt = at
    }
    add({ ...active, kind: 'recording_gap', eventId: `gap:${randomUUID()}`, payload: { reason, from: at, to: at, knownLost: null } })
  }

  function labelWorkspace(context: UsageContext): UsageContext {
    const workspace = context.workspace
    if (!workspace || workspace.name) return context
    const name = workspaceName?.(workspace.key)
    return name ? { ...context, workspace: { ...workspace, name } } : context
  }

  function observeRun(event: RunUsageObservation) {
    const runId = 'runId' in event ? event.runId : undefined
    const live = event.conversationId ? liveTurns.get(event.conversationId) : undefined
    const activityId = event.conversationId ? live?.activityId : runId ? `run:${runId}` : undefined
    const trigger = event.trigger ?? 'system'
    const context = labelWorkspace({ workKind: event.workKind ?? 'automation', trigger,
      initiator: trigger === 'manual' || trigger === 'continue_followup' || trigger === 'escalation_followup' ? 'owner' : 'system',
      channel: trigger === 'http' || trigger === 'webhook' ? 'http' : 'internal', app: { key: event.appId, name: event.appName, localOnly: event.appNameLocalOnly },
      workspace: event.workspaceId ? { key: event.workspaceId } : undefined,
      team: event.teamId ? { key: event.teamId, name: event.teamName } : undefined, epochId: event.epochId, teamTaskId: event.teamTaskId,
      conversationId: event.conversationId ?? (runId ? buildRunSenderKey(event.appId, runId) : undefined),
      runId: event.workKind ? undefined : runId })
    const identity = { activityId, context: live?.context ?? context, occurredAt: event.at }
    switch (event.kind) {
      case 'trigger':
        add({ ...identity, activityId: event.decision === 'accepted' || event.decision === 'merged' ? activityId : undefined,
          kind: 'trigger', eventId: `trigger:${event.triggerId}:${event.decision}`,
          payload: { trigger, decision: event.decision, reasonCode: event.reasonCode } })
        break
      case 'app_state_changed':
        add({ ...identity, kind: 'app_state_changed', eventId: `app-state:${randomUUID()}`, payload: { from: event.from, to: event.to } })
        break
      case 'execution_admitted': {
        const { executionId, at: acceptedAt } = event
        if (event.resumed) add({ ...identity, kind: 'activity_resumed', eventId: `ar:${activityId}:${executionId}`, payload: { acceptedAt, executionId } })
        else add({ ...identity, kind: 'activity_started', eventId: `as:${activityId}`, payload: { ...environment, acceptedAt, executionId } })
        const admittedGeneration = generation
        let settled = false
        return ({ at, outcome, endedBy, reasonCode }: RunUsageResult) => {
          if (settled || admittedGeneration !== generation) return
          settled = true
          if (outcome !== 'awaiting') add({ ...identity, occurredAt: at, kind: 'activity_ended', eventId: `ae:${activityId}:${executionId}`,
            payload: { executionId, outcome, endedBy, reasonCode } })
        }
      }
      case 'decision_opened':
        add({ ...identity, kind: 'decision_opened', eventId: `do:${event.decisionId}`,
          payload: { decisionId: event.decisionId, questionCount: event.questionCount } })
        break
      case 'decision_closed':
        add({ ...identity, activityId: event.conversationId ? undefined : activityId, kind: 'decision_closed', eventId: `dc:${event.decisionId}`, payload: { decisionId: event.decisionId,
          closeReason: event.reason, firstAnsweredAt: event.reason === 'answered' ? event.at : undefined } })
        break
      case 'mid_turn_input':
        add({ ...identity, kind: 'mid_turn_input', eventId: `input:${randomUUID()}`, payload: { disposition: event.disposition } })
        break
    }
  }

  function rememberConversation(session: Session, context: UsageContext) {
    const { workKind, app, team, workspace, conversationId, epochId, ownerNodeId } = context
    if (conversationId && (workKind === 'space_chat' || workKind === 'human_chat' || workKind === 'team')) {
      session.autonomousContext = { workKind, app, team, workspace, conversationId, epochId, ownerNodeId,
        trigger: 'system', initiator: 'system', channel: 'internal' }
    }
  }

  function begin(session: Session): Activity {
    if (session.active) return session.active
    const pending = session.pendingInputs
    const input = pending?.values().next().value
    const attachedAt = session.attachedAt ?? input?.at
    const attach = input?.attach ?? session.context as UsageAttach | undefined
    if (input) pending!.delete(input)
    else if (session.untrackedInputs && --session.untrackedInputs.remaining === 0) session.untrackedInputs = undefined
    session.context = undefined
    session.attachedAt = pending?.values().next().value?.at
    const context = labelWorkspace(attach?.context ?? session.runExecution?.context ?? session.autonomousContext ?? unattributed)
    if (attach) rememberConversation(session, context)
    const at = now()
    const segmentId = attach?.executionId ?? randomUUID()
    if (context.workKind === 'automation' && context.runId && attach?.executionId) {
      session.runExecution = { activityId: `run:${context.runId}`, executionId: attach.executionId, context, stopReason: attach.runStopReason }
    }
    const memberRunId = context.workKind === 'team' ? context.runId : undefined
    const active = { activityId: session.runExecution?.activityId ?? memberRunId ?? randomUUID(), segmentId,
      executionId: session.runExecution?.executionId ?? segmentId, context, commands: 0, startedAt: Math.max(clearedAt, attachedAt ?? at) }
    session.active = active
    if (context.conversationId) liveTurns.set(context.conversationId, active)
    activeCount++
    const { activityId } = active
    const queuedAt = attach?.queuedAt === undefined ? undefined : Math.max(clearedAt, attach.queuedAt)
    const preparingAt = attach?.preparingAt === undefined ? undefined : Math.max(clearedAt, attach.preparingAt)
    const acceptedAt = queuedAt ?? preparingAt ?? at
    if (!session.runExecution) add({ activityId, context, kind: 'activity_started', eventId: `as:${activityId}`, occurredAt: acceptedAt,
      payload: { acceptedAt, ...environment } })
    add({ activityId, context, segmentId, kind: 'segment_started', eventId: `ss:${segmentId}`, occurredAt: at,
      payload: { executionId: active.executionId, engine: session.engine, provenance: attach?.provenance ?? 'new' } })
    const queueEnd = Math.min(at, preparingAt ?? at)
    if (queuedAt !== undefined && queueEnd > queuedAt) add({ activityId, context, segmentId, kind: 'interval',
      eventId: `interval:${segmentId}:queue`, payload: { intervalKind: 'queue', blocking: true, startedAt: queuedAt, endedAt: queueEnd } })
    if (preparingAt !== undefined && at > preparingAt) add({ activityId, context, segmentId, kind: 'interval',
      eventId: `interval:${segmentId}:setup`, payload: { intervalKind: 'session_setup', blocking: false, startedAt: preparingAt, endedAt: at } })
    if (!context.workKind) gap('missing_context', active)
    const dispatches = session.pendingDispatches
    session.pendingDispatches = undefined
    if (dispatches) for (const settle of dispatches) settle()
    return active
  }

  function end(session: Session, outcome: ActivityOutcome, endedBy: UsageEndedBy) {
    const active = session.active
    if (!active) return
    flushNativeRequest(session)
    session.nativeRequests?.clear()
    session.toolOutcomes?.clear()
    const { activityId, segmentId, executionId, context } = active
    for (const [toolCallId, tool] of session.tools) recordTool(session, active, toolCallId, tool.name, 'unknown', tool.at, null, now())
    toolCount -= session.tools.size
    session.tools.clear()
    active.endedAt = now()
    session.previous = active
    session.active = undefined
    session.initialized = false
    session.hostOwnsTurn = false
    session.retry = undefined
    activeCount--
    add({ activityId, segmentId, context, kind: 'segment_ended', eventId: `se:${segmentId}`, payload: { endedBy } })
    if (!session.runExecution) add({ activityId, segmentId, context, kind: 'activity_ended',
      eventId: `ae:${activityId}:${executionId}`, payload: { executionId, outcome, endedBy } })
    if (context.conversationId && liveTurns.get(context.conversationId) === active) {
      liveTurns.delete(context.conversationId)
      latestEndedTurns.delete(context.conversationId)
      latestEndedTurns.set(context.conversationId, active)
      if (latestEndedTurns.size > 1_000) latestEndedTurns.delete(latestEndedTurns.keys().next().value!)
    }
  }

  function rememberToolOutcome(session: Session, id: string, requestId?: string, attempt?: number) {
    const outcomes = session.toolOutcomes ??= new Set()
    const key = requestId ? callKey(id, requestId, attempt) : id
    if (outcomes.has(key)) return false
    // Long Claude turns still need to recognize replay of the most recent tool frames.
    if (session.engine === 'anthropic' && outcomes.size >= 1_000) outcomes.delete(outcomes.values().next().value!)
    if (outcomes.size < 1_000) {
      outcomes.add(key)
      if (requestId) outcomes.add(id)
    }
    return true
  }

  function recordTool(session: Session, active: Activity, toolCallId: string, name: string, outcome: 'succeeded' | 'failed' | 'cancelled' | 'rejected' | 'unknown',
    requestedAt: number, startedAt: number | null, endedAt: number, details?: Record<string, any>) {
    const qualified = /^mcp__(.+?)__/.exec(name)?.[1]
    const server = text(details?.mcp_server) ?? (qualified && session.mcpOwnership?.has(qualified) ? qualified : undefined)
    const requestId = text(details?.request_id)
    const attempt = count(details?.attempt)
    add({ activityId: active.activityId, segmentId: active.segmentId, context: active.context, toolCallId,
      requestId, attempt, kind: 'tool_call',
      eventId: `tc:${active.segmentId}:${callKey(toolCallId, requestId, attempt)}`, occurredAt: endedAt,
      payload: { resultTokens: count(details?.result_tokens),
        sourceRef: details?.source_ref == null ? undefined : inputSources(session).bind(details.source_ref, server ? 'mcp' : 'builtin', server ?? '', name),
        tool: { key: name }, toolKind: server ? 'mcp' : 'builtin', mcpServer: server ? { key: server } : undefined,
        ownership: server ? session.mcpOwnership?.get(server) ?? 'unknown' : 'halo_builtin', outcome, requestedAt, startedAt, endedAt,
        waitMs: count(details?.wait_ms), rejectStage: text(details?.reject_stage), decisionSource: text(details?.decision_source),
        errorClass: text(details?.error_class), backgroundTaskId: text(details?.background_task_id), parentToolCallId: text(details?.parent_tool_use_id),
        excludedFromTotal: name === 'Skill' || name === 'CallTool' || name === 'parallel' } })
  }

  function observeNativeUsage(session: Session, event: Record<string, any>) {
    if (session.routed || session.engine !== 'anthropic') return
    if (event.type === 'message_start') {
      const id = text(event.message?.id)
      if (!id || session.nativeRequests?.has(id)) return
      flushNativeRequest(session)
      const seen = session.nativeRequests ??= new Set()
      if (seen.size >= 1_000) { gap('collector_overflow', session.active); return }
      seen.add(id)
      begin(session)
      session.nativeRequest = { id, model: text(event.message?.model) ?? 'unknown', at: now(), raw: {}, outcome: 'unknown' }
      mergeNativeUsage(session.nativeRequest.raw, object(event.message?.usage))
    } else if (event.type === 'message_delta' && session.nativeRequest) {
      mergeNativeUsage(session.nativeRequest.raw, object(event.usage))
    } else if (event.type === 'message_stop' && session.nativeRequest) {
      session.nativeRequest.outcome = 'succeeded'
      flushNativeRequest(session)
    }
  }

  function mergeNativeUsage(target: NativeUsage, raw: Record<string, unknown> | undefined) {
    for (const key of ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens', 'reasoning_tokens'] as const) {
      const value = count(raw?.[key])
      if (value !== undefined) target[key] = value
    }
  }

  function flushNativeRequest(session: Session) {
    const active = session.active
    const request = session.nativeRequest
    if (!active || !request) return
    session.nativeRequest = undefined
    const requestId = `es_${createHash('sha256').update(session.key).update('\0').update(request.id).digest('hex').slice(0, 32)}`
    const endedAt = now()
    const raw = request.raw
    add({ ...active, kind: 'model_attempt', eventId: `ma:${requestId}#1`, requestId, attempt: 1, occurredAt: endedAt,
      payload: { authority: 'engine_stream', engine: session.engine, model: { key: request.model },
        startedAt: null, firstTokenAt: null, endedAt, outcome: request.outcome,
        usage: normalizeUsage({ input: raw.input_tokens, output: raw.output_tokens, cacheRead: raw.cache_read_input_tokens,
          cacheCreation: raw.cache_creation_input_tokens, reasoning: raw.reasoning_tokens }, undefined, undefined, false, 'anthropic') } })
  }

  function background(session: Session, id: string, evidence: { active?: Activity; toolCallId?: string; terminal?: Record<string, any> }) {
    const tasks = session.background ??= new Map()
    const receipt = { ...tasks.get(id), ...evidence }
    if (!receipt.active || !receipt.toolCallId || !receipt.terminal) {
      if (!tasks.has(id) && tasks.size >= 128) {
        tasks.delete(tasks.keys().next().value!)
        gap('collector_overflow', session.active)
      }
      tasks.set(id, receipt)
      return
    }
    tasks.delete(id)
    const data = receipt.terminal
    const reported = data.outcome ?? data.status
    const outcome = reported === 'succeeded' || reported === 'completed' ? 'succeeded' : reported === 'failed' ? 'failed'
      : reported === 'cancelled' || reported === 'stopped' ? 'cancelled' : 'unknown'
    add({ ...receipt.active, toolCallId: receipt.toolCallId, kind: 'background_task', eventId: `background:${session.key}:${id}`,
      occurredAt: count(data.ended_at), payload: { taskId: id, outcome, exitCode: Number.isSafeInteger(data.exit_code) ? data.exit_code : undefined,
        reason: text(data.stop_reason), startedAt: count(data.started_at), endedAt: count(data.ended_at), timedOut: data.timed_out === true } })
  }

  function finishClearedTurn(session: Session) {
    session.cleared = undefined
    const at = now()
    if (clearedThrough.size >= MAX_PENDING) clearedThrough.delete(clearedThrough.keys().next().value!)
    clearedThrough.set(session.key, at)
    if (session.attachedAt !== undefined) session.attachedAt = Math.max(at, session.attachedAt)
  }

  function frame(session: Session, message: Record<string, any>) {
    const type = message.type
    if (session.cleared) {
      if (session.cleared === 'execution') return
      const init = type === 'system' && message.subtype === 'init'
      if (!init && type !== 'result') return
      if (session.cleared === 'pending') {
        const first = session.pendingInputs?.values().next().value
        if (first) {
          rememberConversation(session, first.attach.context)
          session.pendingInputs!.delete(first)
          session.attachedAt = session.pendingInputs!.values().next().value?.at
        }
      }
      // A command receipt can precede its own init. Only the following init starts new work.
      if (init && session.cleared !== 'turn') { session.cleared = 'turn'; return }
      finishClearedTurn(session)
      if (!init) return
    }
    const dropped = count(message.usage_dropped)
    if (dropped) {
      const at = now()
      add({ ...session.active, kind: 'recording_gap', eventId: `gap:${randomUUID()}`,
        payload: { reason: 'sdk_overflow', from: at, to: at, knownLost: dropped } })
    }
    if (type === 'system' && (message.subtype === 'background_task' || message.subtype === 'task_notification' || message.subtype === 'task_started')) {
      const sdk = message.subtype === 'background_task' && message.v === 1
      if (!sdk && session.engine !== 'anthropic') return
      if (message.subtype === 'background_task' && !sdk) return
      const id = text(sdk ? message.background_task_id : message.task_id)
      if (!id) return
      if (message.subtype === 'task_started') {
        const toolCallId = text(message.tool_use_id)
        if (session.active && toolCallId) background(session, id, { active: session.active, toolCallId })
      } else background(session, id, { terminal: message })
      return
    }
    if (type === 'stream_event') {
      const event = object(message.event)
      if (event) observeNativeUsage(session, event)
      return
    }
    if (type === 'system' && message.subtype === 'usage_gap' && message.v === 1) {
      gap(message.reason === 'file_change_unavailable' || message.reason === 'collector_overflow' ? message.reason : 'unsupported_engine_event', session.active)
      return
    }
    if (type === 'system' && message.subtype === 'init') {
      session.initialized = true
      const active = begin(session)
      if ((session.engine === 'halo' || session.engine === 'anthropic') && Array.isArray(message.mcp_servers)) {
        const statuses = session.mcpStatus ??= new Map()
        for (const item of message.mcp_servers.slice(0, 256)) {
          const server = text(item?.name)
          const status = item?.status === 'needs-auth' ? 'failed' : item?.status
          if (!server || (status !== 'connected' && status !== 'failed' && status !== 'disconnected') || statuses.get(server) === status) continue
          if (statuses.size >= 256 && !statuses.has(server)) { gap('collector_overflow', active); break }
          statuses.set(server, status)
          add({ ...active, kind: 'mcp_server_status', eventId: `mcp:${active.segmentId}:${server}:${status}`,
            payload: { server: { key: server }, status, errorClass: item.status === 'needs-auth' ? 'permission' : undefined } })
        }
      }
      if (Array.isArray(message.tools) && message.tools.length <= 2_000) {
        const next = new Set<string>(message.tools.filter((tool: unknown) => text(tool) !== undefined))
        if (session.toolset) {
          let added = 0; let removed = 0
          for (const tool of next) if (!session.toolset.has(tool)) added++
          for (const tool of session.toolset) if (!next.has(tool)) removed++
          if (added || removed) add({ ...active, kind: 'toolset_changed', eventId: `tools:${active.segmentId}`,
            payload: { added, removed, reason: 'refresh' } })
        }
        session.toolset = next
      }
      return
    }
    if (type === 'system' && message.subtype === 'compact_boundary') {
      const active = begin(session)
      const metadata = object(message.compact_metadata)
      add({ activityId: active.activityId, segmentId: active.segmentId, context: active.context, kind: 'compaction', requestId: text(message.request_id),
        eventId: `compact:${active.segmentId}:${text(message.uuid) ?? randomUUID()}`,
        payload: { reason: text(metadata?.trigger), contextBefore: count(metadata?.pre_tokens), contextAfter: count(metadata?.post_tokens) } })
      return
    }
    if (type === 'system' && message.subtype === 'model_fallback') {
      const fromModel = text(message.from_model)
      const toModel = text(message.to_model)
      if (!fromModel || !toModel) return
      const active = begin(session)
      const requestId = text(message.request_id)
      add({ activityId: active.activityId, segmentId: active.segmentId, context: active.context, requestId, kind: 'model_fallback',
        eventId: `sdk-fallback:${active.segmentId}:${text(message.uuid) ?? requestId ?? randomUUID()}`,
        payload: { fromModel, toModel, reason: 'model_fallback', httpStatus: count(message.error_status) } })
      return
    }
    if (type === 'system' && message.subtype === 'api_retry') {
      if (session.active) session.retry = { attempt: count(message.attempt) ?? 0, delay: count(message.retry_delay_ms) ?? 0, at: now() }
      return
    }
    if (type === 'system' && message.subtype === 'request_attempt' && message.v === 1) {
      const requestId = text(message.request_id)
      const attempt = count(message.attempt)
      if (!requestId || !attempt) { gap('invalid_model_attempt', session.active); return }
      const active = begin(session)
      const raw = object(message.usage_raw)
      const profile = object(message.input_profile)
      const inputProfile = profile && inputSources(session).profile(profile)
      if (profile && !inputProfile) gap('unsupported_input_profile', active)
      const endedAt = count(message.ended_at) ?? now()
      const providerId = text(message.provider_request_id)
      const legacyPlaceholder = providerId === 'unknown' || /^req_\d+$/.test(providerId ?? '')
      const placeholder = legacyPlaceholder || message.provider_request_id_placeholder === true
      const model = text(message.model) ?? 'unknown'
      const responseModel = text(message.response_model)
      const outcome = message.outcome === 'succeeded' || message.outcome === 'failed' || message.outcome === 'cancelled' ? message.outcome : 'unknown'
      const estimate = !session.routed && outcome === 'succeeded' ? object(message.usage_estimate) : undefined
      add({ activityId: active.activityId, segmentId: active.segmentId, context: active.context, kind: 'model_attempt',
        eventId: `ma:${requestId}#${attempt}`, requestId, attempt, occurredAt: endedAt,
        sourceRun: text(message.source_run), sourceSeq: count(message.source_seq),
        payload: { authority: 'sdk', route: session.routed ? 'routed' : 'direct', inputProfile, model: { key: model }, responseModel: responseModel ? { key: responseModel } : undefined,
          provider: text(message.provider), engine: session.engine, purpose: text(message.purpose), retryReason: text(message.retry_reason),
          retryLayer: message.retry_layer === 'transport' || message.retry_layer === 'loop' ? message.retry_layer : undefined,
          rawRetryAttempt: count(message.raw_retry_attempt) ?? session.retry?.attempt, reasoningEffort: text(message.reasoning_effort),
          startedAt: count(message.started_at) ?? null, firstTokenAt: count(message.first_token_at) ?? null,
          endedAt, outcome, httpStatus: count(message.http_status), errorKind: text(message.error_kind), stopReason: text(message.stop_reason),
          providerRequestId: legacyPlaceholder ? undefined : providerId, providerIdPlaceholder: placeholder, retriesExhausted: message.retries_exhausted === true,
          usage: normalizeUsage({ input: raw?.input, output: raw?.output, cacheRead: raw?.cache_read, cacheCreation: raw?.cache_creation,
            reasoning: raw?.reasoning, total: raw?.total }, estimate && { input: estimate.input, output: estimate.output },
            undefined, message.usage_inclusive_input === true, text(message.protocol), outcome) } })
      if (session.retry?.delay && attempt > 1) add({ activityId: active.activityId, segmentId: active.segmentId, context: active.context,
        requestId, attempt, kind: 'interval', eventId: `interval:${requestId}:${attempt}:retry`, occurredAt: session.retry.at,
        payload: { intervalKind: 'retry_backoff', blocking: false, startedAt: session.retry.at,
          endedAt: Math.min(session.retry.at + session.retry.delay, count(message.started_at) ?? endedAt) } })
      session.retry = undefined
      return
    }
    if (type === 'system' && ['tool_outcome', 'skill_load', 'file_change', 'file_change_identity'].includes(message.subtype) && message.v === 1) {
      const active = begin(session)
      const toolCallId = text(message.tool_use_id)
      const requestId = text(message.request_id)
      const attempt = count(message.attempt)
      if (message.subtype === 'tool_outcome') {
        const name = text(message.tool_name)
        if (!toolCallId || !name || !rememberToolOutcome(session, toolCallId, requestId, attempt)) return
        const claudeStart = session.engine === 'anthropic' ? session.tools.get(toolCallId)?.at ?? count(message.ended_at) : undefined
        if (session.tools.delete(toolCallId)) toolCount--
        recordTool(session, active, toolCallId, name,
          ['succeeded', 'failed', 'cancelled', 'rejected'].includes(message.outcome) ? message.outcome : 'unknown',
          count(message.requested_at) ?? claudeStart ?? now(), count(message.started_at) ?? null, count(message.ended_at) ?? now(), message)
        const backgroundTaskId = text(message.background_task_id)
        if (name === 'Bash' && backgroundTaskId) background(session, backgroundTaskId, { active, toolCallId })
      } else if (message.subtype === 'skill_load') {
        const name = text(message.name)
        if (!name || !['loaded', 'failed', 'denied', 'not_found'].includes(message.outcome)) return
        const scope = ['global', 'space', 'builtin', 'plugin'].includes(message.scope) ? message.scope : 'unknown'
        add({ activityId: active.activityId, segmentId: active.segmentId, context: active.context, toolCallId, kind: 'skill_load',
          requestId, attempt,
          eventId: toolCallId ? `sk:${active.segmentId}:${callKey(toolCallId, requestId, attempt)}` : `sk:${active.segmentId}:cmd:${++active.commands}`,
          payload: { sourceRef: message.source_ref == null ? undefined : inputSources(session).bind(message.source_ref, 'skill', scope, name),
            resultTokens: message.outcome === 'loaded' ? count(message.result_tokens) : undefined,
            skill: { key: `${scope}:${name}`, name }, scope, outcome: message.outcome,
            entryMode: ['user_command', 'agent_tool'].includes(message.entry_mode) ? message.entry_mode : 'engine_auto' } })
      } else if (toolCallId && typeof message.path === 'string' && message.path.length <= 8_192 && ['write', 'edit', 'patch'].includes(message.method)) {
        const unknown = message.subtype === 'file_change_identity' ||
          (message.method === 'write' && message.added === null && message.removed === null)
        const added = unknown ? null : count(message.added)
        const removed = unknown ? null : count(message.removed)
        if (!message.path || added === undefined || removed === undefined) {
          gap('file_change_unavailable', active)
          return
        }
        const fileKey = createHash('sha256').update(active.context.workspace?.key ?? '').update('\0').update(message.path).digest('hex').slice(0, 16)
        const operation = count(message.operation_index) ?? 0
        const key = requestId ? callKey(toolCallId, requestId, attempt) : toolCallId
        const eventId = `fc:${active.segmentId}:${key}:${operation}`
        add({ activityId: active.activityId, segmentId: active.segmentId, context: active.context, toolCallId, kind: 'file_change',
          requestId, attempt, eventId, payload: { fileKey, added, removed, method: message.method } })
      }
      return
    }
    if (type === 'assistant' || type === 'user') {
      const content = message.message?.content
      if (!Array.isArray(content)) return
      for (const block of content) {
        if (type === 'assistant' && block?.type === 'tool_use') {
          const id = text(block.id)
          const name = text(block.name)
          if (!id || !name || session.tools.has(id) || session.toolOutcomes?.has(id)) continue
          if (toolCount >= MAX_PENDING) { gap('collector_overflow', session.active); continue }
          begin(session)
          session.tools.set(id, { name, at: now() })
          toolCount++
        } else if (session.engine !== 'halo' && type === 'user' && block?.type === 'tool_result' && session.active) {
          const id = text(block.tool_use_id)
          const tool = id ? session.tools.get(id) : undefined
          if (!id || !tool) continue
          if (session.engine === 'anthropic') rememberToolOutcome(session, id)
          session.tools.delete(id)
          toolCount--
          recordTool(session, session.active, id, tool.name, block.is_error ? 'failed' : 'succeeded', tool.at, null, now())
        }
      }
      return
    }
    if (type === 'result') {
      const active = session.active
      if (!active) return
      const usage = object(message.usage)
      if (usage) add({ activityId: active.activityId, segmentId: active.segmentId, context: active.context, kind: 'usage_observation',
        eventId: `uo:${active.segmentId}`, payload: { scope: 'turn', cumulative: normalizeUsage({ input: usage.input_tokens,
          output: usage.output_tokens, cacheRead: usage.cache_read_input_tokens, cacheCreation: usage.cache_creation_input_tokens }) } })
      if (session.hostOwnsTurn) return
      if (session.runExecution) {
        const stopped = session.runExecution.stopReason?.()
        if (stopped === 'internal_stop') { end(session, 'succeeded', stopped); return }
        if (runResultFailed(message)) { end(session, 'failed', 'error'); return }
        if (stopped) { end(session, stopped === 'shutdown' ? 'unknown' : 'cancelled', stopped); return }
        if (message.subtype === 'error_during_execution' || message.subtype === 'error_interrupted') { end(session, 'unknown', 'internal_stop'); return }
      }
      const interrupted = message.stop_reason === 'interrupted' || message.subtype === 'error_interrupted' || message.subtype === 'error_during_execution'
      if (message.subtype === 'error_max_turns') end(session, 'succeeded', 'max_turns')
      else if (message.is_error) end(session, 'failed', 'error')
      else if (interrupted) end(session, 'unknown', 'internal_stop')
      else end(session, 'succeeded', 'completed')
    }
  }

  const observer: SdkFrameObserver = {
    generation: () => generation,
    captureDelegation(conversationId) {
      const active = liveTurns.get(conversationId)
      if (!active) return
      const { team, epochId, teamTaskId, rootActivityId, rootActivityIsRun, runId } = active.context
      const parentActivityIsRun = !!runId && (active.activityId === runId || active.activityId === `run:${runId}`)
      return { parentActivityId: active.activityId, parentExecutionId: active.executionId, parentActivityIsRun,
        rootActivityId: rootActivityId ?? active.activityId, rootActivityIsRun: rootActivityId ? rootActivityIsRun : parentActivityIsRun,
        team, epochId, teamTaskId }
    },
    opened(info) {
      if (sessions.size >= MAX_PENDING) { gap('collector_overflow'); return }
      sessions.set(info.key, { ...info, attachedAt: info.kind === 'query' ? now() : undefined, tools: new Map() })
    },
    attached(key, input) {
      const session = sessions.get(key)
      const attach = input as UsageAttach
      if (session && attach?.context) {
        if (attach.context.workKind === 'automation' && (attach.preparingAt ?? Infinity) < clearedAt) {
          session.cleared = 'execution'
          return
        }
        const pending = session.pendingInputs ??= new Set()
        if (pending.size >= 32 || session.untrackedInputs) {
          const tail = session.untrackedInputs ??= { remaining: 0 }
          tail.remaining++
          gap('collector_overflow', session.active)
          return () => { if (session.untrackedInputs === tail && --tail.remaining === 0) session.untrackedInputs = undefined }
        }
        const entry = { attach, at: now() }
        pending.add(entry)
        session.attachedAt ??= entry.at
        return () => {
          const cancelledFirst = session.cleared === 'pending' && pending.values().next().value === entry
          if (pending.delete(entry)) session.attachedAt = pending.values().next().value?.at
          if (cancelledFirst) finishClearedTurn(session)
        }
      }
    },
    frame(key, raw) {
      const session = sessions.get(key)
      const message = object(raw)
      if (session && message) frame(session, message)
    },
    claimTurn(key) {
      const session = sessions.get(key)
      const active = session?.active
      if (!session || !active) return
      session.hostOwnsTurn = true
      return (outcome, endedBy) => {
        if (session.active === active) end(session, outcome, endedBy)
      }
    },
    finished(key, result) {
      const session = sessions.get(key)
      const record = result as RunUsageResult
      if (!session?.runExecution) return
      end(session, record.outcome === 'awaiting' ? 'succeeded' : record.outcome, record.endedBy)
      session.runExecution = undefined
    },
    ended(key, reason) {
      const session = sessions.get(key)
      if (!session) return
      const stopped = session.runExecution?.stopReason?.()
      end(session, stopped === 'internal_stop' ? 'succeeded' : stopped && stopped !== 'shutdown' ? 'cancelled' : 'unknown', stopped ?? (reason === 'error' ? 'error' : 'internal_stop'))
      const pending = session.pendingDispatches
      if (session.cleared) finishClearedTurn(session)
      sessions.delete(key)
      dictionaries?.delete(key)
      if (pending) for (const settle of pending) settle()
      if (session.background?.size) gap('background_settlement_unavailable')
    },
    mcpStatus(name, status, connectMs) {
      const server = text(name)
      if (!server) return
      add({ kind: 'mcp_server_status', eventId: `mcp-probe:${randomUUID()}`, payload: { server: { key: server }, status, connectMs: count(connectMs) } })
    },
    waited(conversationId, id, intervalKind, from, to) {
      const active = [liveTurns.get(conversationId), latestEndedTurns.get(conversationId)].find(turn =>
        turn && from >= turn.startedAt && (turn.endedAt === undefined || from <= turn.endedAt))
      if (!active) return
      if (to > from) add({ ...active, kind: 'interval', eventId: `interval:${active.segmentId}:${intervalKind}:${id}`,
        occurredAt: from, payload: { intervalKind, blocking: true, startedAt: from, endedAt: to } })
    },
    captureReply(key) {
      const active = sessions.get(key)?.active
      const conversationId = active?.context.conversationId
      if (!active || !conversationId) return
      const capturedGeneration = generation
      const deliveryKey = {}
      replyTurns.set(deliveryKey, { active, generation })
      return {
        deliveryKey,
        linkReply(messageId) {
          if (active.linked || capturedGeneration !== generation) return
          active.linked = true
          add({ activityId: active.activityId, segmentId: active.segmentId, context: active.context, kind: 'activity_linked',
            eventId: `link:${active.segmentId}:${messageId}`, payload: { conversationId: usageConversationKey(conversationId), messageId } })
        },
      }
    },
  }

  function captureDispatch(start: UsageDispatchStart) {
    const session = start.sessionKey ? sessions.get(start.sessionKey) : undefined
    if (session?.cleared) return
    const capturedGeneration = generation
    const eligible = start.requestIdSource === 'router_minted' || (session?.engine === 'halo' && session.routed)
    let settled = false
    return (fact: Readonly<UsageDispatchFact>) => {
      if (settled || capturedGeneration !== generation) return
      settled = true
      if (start.sessionKey !== fact.sessionKey || start.requestIdSource !== fact.requestIdSource || start.requestId !== fact.requestId ||
          start.sourceRun !== fact.sourceRun || start.sourceSeq !== fact.sourceSeq || start.attempt !== fact.attempt ||
          start.dispatch !== fact.dispatch || start.startedAt !== fact.startedAt) {
        gap('router_dispatch_mismatch')
        return
      }
      recordDispatch(fact, eligible)
    }
  }

  function dispatch(fact: Readonly<UsageDispatchFact>) { recordDispatch(fact, false) }

  function recordDispatch(fact: Readonly<UsageDispatchFact>, live: boolean) {
    const session = fact.sessionKey ? sessions.get(fact.sessionKey) : undefined
    if (session?.cleared || fact.startedAt < clearedAt || (fact.sessionKey && fact.startedAt < (clearedThrough.get(fact.sessionKey) ?? -Infinity))) return
    const previous = session?.previous
    const current = session?.active
    // SDK dispatches have a request key. Let the ledger join it even if a different turn already owns the session.
    const active = fact.requestIdSource === 'sdk_header' ? undefined : current && fact.startedAt >= current.startedAt ? current
      : previous && previous.endedAt !== undefined && fact.startedAt >= previous.startedAt && fact.startedAt <= previous.endedAt ? previous
        : undefined
    if (!active && session?.attachedAt !== undefined && fact.startedAt >= session.attachedAt && fact.requestIdSource !== 'sdk_header') {
      const pending = session.pendingDispatches ??= []
      if (pending.length < 16) { pending.push(() => recordDispatch(fact, live)); return }
    }
    if (fact.sessionKey && !active && fact.requestIdSource !== 'sdk_header') gap('router_session_unlinked')
    const raw = readWireUsage(fact.usageRaw, fact.usageWire === 'openai')
    const unavailable: UsageComponentKey[] = []
    if (fact.usageZeroFilled.input) unavailable.push('input')
    if (fact.usageZeroFilled.output) unavailable.push('output')
    if (fact.usageZeroFilled.cacheRead) unavailable.push('cacheRead')
    if (fact.usageZeroFilled.cacheCreation) unavailable.push('cacheCreation')
    const model = fact.dispatchedModel ?? fact.actualModel ?? fact.requestedModel
    if (fact.dispatchReason === 'failover' && fact.actualModel && fact.requestedModel && fact.requestedModel !== fact.actualModel) {
      add({ activityId: active?.activityId, segmentId: active?.segmentId, context: active?.context, kind: 'model_fallback',
        eventId: `fallback:${fact.requestId}:${fact.attempt}:${fact.dispatch}`, requestId: fact.requestId, attempt: fact.attempt,
        dispatch: fact.dispatch, occurredAt: fact.startedAt, payload: { fromModel: fact.requestedModel, toModel: fact.actualModel, reason: 'failover' } })
    }
    const eventId = `md:${fact.requestId}#${fact.attempt}#${fact.dispatch}`
    add({ activityId: active?.activityId, segmentId: active?.segmentId, context: active?.context, kind: 'model_dispatch',
      eventId, requestId: fact.requestId, attempt: fact.attempt, dispatch: fact.dispatch, occurredAt: fact.endedAt,
      sourceRun: fact.sourceRun, sourceSeq: fact.sourceSeq,
      payload: { authority: 'router', route: 'routed', model: { key: model }, responseModel: fact.responseModel ? { key: fact.responseModel } : undefined, source: fact.sourceId ? { key: fact.sourceId, name: text(sourceName?.(fact.sourceId)) } : undefined,
        groupId: fact.groupId ?? undefined, provider: fact.providerType, engine: session?.engine, requestIdSource: fact.requestIdSource,
        dispatchReason: fact.dispatchReason, startedAt: fact.startedAt, firstByteAt: fact.firstByteAt, firstTokenAt: fact.firstTokenAt ?? null, endedAt: fact.endedAt,
        outcome: fact.outcome, httpStatus: fact.httpStatus ?? undefined, errorKind: fact.errorClass ?? undefined, estimatorMethod: fact.estimator?.method,
        usage: normalizeUsage(raw, fact.usageEstimateValues, unavailable, raw.inclusive, fact.usageWire, fact.outcome) } }, live ? eventId : undefined)
  }

  function input(context: UsageContext, disposition: 'merged' | 'queued' | 'dropped' | 'new_activity') {
    const active = disposition === 'merged' && context.conversationId ? liveTurns.get(context.conversationId) : undefined
    add({ ...active, context: labelWorkspace(context), kind: 'mid_turn_input', eventId: `input:${randomUUID()}`, payload: { disposition } })
  }

  const replyTurns = new WeakMap<object, { active: Activity; generation: number }>()

  function delivery(context: UsageContext, channelType: string, replyKey?: object | null) {
    const captured = replyKey ? replyTurns.get(replyKey) : undefined
    if (replyKey && captured?.generation !== generation) return
    // In-turn tools can use the live turn. A reply without a capture has no proven turn.
    const active = replyKey === undefined && context.conversationId ? liveTurns.get(context.conversationId) : captured?.active
    const attribution = active?.context ?? labelWorkspace(context)
    const deliveryId = randomUUID()
    const startedAt = now()
    const capturedGeneration = generation
    let settled = false
    let accepted = false
    const record = (state: 'requested' | 'accepted' | 'delivered' | 'failed' | 'unknown') => {
      const at = now()
      add({ activityId: active?.activityId, segmentId: active?.segmentId, context: attribution, occurredAt: at, kind: 'delivery',
        eventId: `delivery:${deliveryId}:${state}`, payload: { deliveryId, channelType, state, ms: Math.max(0, at - startedAt) } })
    }
    record('requested')
    return (state: 'accepted' | 'delivered' | 'failed' | 'unknown') => {
      if (capturedGeneration !== generation || settled || (accepted && state === 'accepted')) return
      if (state === 'accepted') accepted = true
      else settled = true
      record(state)
    }
  }

  function reset() {
    generation++
    clearedAt = now()
    dictionaries = undefined
    clearedThrough.clear()
    for (const session of sessions.values()) {
      // Only the head has reached the engine. Keep later chat sends in lease order.
      const head = session.pendingInputs?.values().next().value
      if (session.kind === 'query' || session.runExecution || head?.attach.executionId) {
        session.cleared = 'execution'
        session.pendingInputs?.clear()
        session.untrackedInputs = undefined
      } else if (session.active) session.cleared = session.initialized ? 'turn' : 'before_init'
      else if (!session.cleared && head) session.cleared = 'pending'
      session.active = undefined
      session.initialized = false
      session.previous = undefined
      session.context = undefined
      session.hostOwnsTurn = false
      session.attachedAt = session.pendingInputs?.size ? clearedAt : undefined
      session.pendingDispatches = undefined
      session.runExecution = undefined
      session.retry = undefined
      session.nativeRequest = undefined
      session.nativeRequests?.clear()
      session.toolOutcomes?.clear()
      session.background?.clear()
      session.mcpStatus?.clear()
      session.toolset = undefined
      session.tools.clear()
    }
    latestEndedTurns.clear()
    liveTurns.clear()
    activeCount = 0
    toolCount = 0
  }

  function shutdown() {
    generation++
    for (const session of sessions.values()) end(session, 'unknown', 'shutdown')
    sessions.clear()
    dictionaries = undefined
    clearedThrough.clear()
    latestEndedTurns.clear()
  }
  return { observer, captureDispatch, dispatch, observeRun, delivery, input,
    add: <K extends UsageFactKind>(input: UsageFactInput<K>) => add(input), reset, shutdown, get activeCount() { return activeCount } }
}
