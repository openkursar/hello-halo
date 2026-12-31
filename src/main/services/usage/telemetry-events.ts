import { createHash } from 'node:crypto'
import { USAGE_FORMAT_VERSION } from '../../../shared/types/usage'
import { AnalyticsEvents, type AnalyticsEvent, type AnalyticsEventName } from '../analytics/usage'
import type { UsageFact, UsageFactKind } from './facts'
import { measureUsage } from './metrics'

const eventNames: Partial<Record<UsageFactKind, AnalyticsEventName>> = {
  activity_started: AnalyticsEvents.ACTIVITY_STARTED,
  activity_ended: AnalyticsEvents.ACTIVITY_ENDED,
  segment_ended: AnalyticsEvents.SEGMENT_ENDED,
  model_attempt: AnalyticsEvents.LLM_INVOCATION,
  model_dispatch: AnalyticsEvents.LLM_INVOCATION,
  model_fallback: AnalyticsEvents.LLM_FALLBACK,
  compaction: AnalyticsEvents.CONTEXT_COMPACTION,
  tool_call: AnalyticsEvents.TOOL_CALL,
  skill_load: AnalyticsEvents.SKILL_LOAD,
  file_change: AnalyticsEvents.FILE_CHANGE,
  mcp_server_status: AnalyticsEvents.MCP_CONNECT,
  trigger: AnalyticsEvents.TRIGGER_DECISION,
  decision_opened: AnalyticsEvents.DECISION_OPENED,
  decision_closed: AnalyticsEvents.DECISION_CLOSED,
  interval: AnalyticsEvents.ACTIVITY_INTERVAL,
  team_task: AnalyticsEvents.TEAM_TASK_STATUS,
  epoch_ended: AnalyticsEvents.TEAM_RUN_ENDED,
  delivery: AnalyticsEvents.MESSAGE_DELIVERY,
  app_state_changed: AnalyticsEvents.APP_STATE_CHANGED,
  recording_gap: AnalyticsEvents.USAGE_RECORDING_GAP,
}

function duration(startedAt: number | null, endedAt: number | null): number | undefined {
  return startedAt !== null && endedAt !== null && endedAt >= startedAt ? endedAt - startedAt : undefined
}

const sources = { space_chat: 'agent', human_chat: 'app-chat', team: 'app-chat', automation: 'app-run',
  consolidation: 'consolidation', connection_test: 'connection_test' }

export function hasUsageEvent(fact: UsageFact): boolean {
  if (!Object.hasOwn(eventNames, fact.kind) || fact.v !== USAGE_FORMAT_VERSION) return false
  const context = fact.context
  if ((fact.kind === 'activity_started' || fact.kind === 'activity_ended') && context?.runId &&
      (context.workKind === 'automation' || context.workKind === 'team')) return false
  return fact.kind !== 'mcp_server_status' || (!fact.eventId.startsWith('mcp-probe:') && context?.feature !== 'mcp_test')
}

export function usageFactEvent(fact: UsageFact, revision = 1, profile = false): AnalyticsEvent | null {
  if (!hasUsageEvent(fact)) return null
  const context = fact.context
  const eventId = fact.kind === 'model_dispatch' && fact.dispatch === 1 && fact.payload.requestIdSource === 'sdk_header'
    ? `ma:${fact.requestId}#${fact.attempt}` : fact.eventId
  const props: Record<string, unknown> = {
    eventId: createHash('sha256').update(profile ? `profile:${fact.eventId}` : eventId).digest('hex'),
    revision, v: fact.v, occurredAt: fact.occurredAt, tzOffsetMin: fact.tzOffsetMin,
    toolCallId: fact.toolCallId ? createHash('sha256').update(JSON.stringify([fact.segmentId, fact.requestId, fact.attempt, fact.toolCallId])).digest('hex') : undefined,
    spaceId: context?.workspace?.key, conversationId: context?.conversationId, runId: context?.runId,
    epochId: context?.epochId, teamTaskId: context?.teamTaskId,
    ownerNodeId: context?.ownerNodeId, activityId: fact.activityId, segmentId: fact.segmentId,
    requestId: fact.requestId, attempt: fact.attempt, dispatch: fact.dispatch, workKind: context?.workKind,
    feature: context?.feature, trigger: context?.trigger, initiator: context?.initiator, channel: context?.channel,
    appId: context?.app?.key, teamId: context?.team?.key,
    parentActivityId: context?.parentActivityId, parentActivityIsRun: context?.parentActivityIsRun,
    rootActivityId: context?.rootActivityId, rootActivityIsRun: context?.rootActivityIsRun, parentExecutionId: context?.parentExecutionId,
  }
  if (profile) {
    if (fact.kind !== 'model_attempt' && fact.kind !== 'model_dispatch') return null
    props.inputProfile = fact.payload.inputProfile
    props.boundary = fact.kind === 'model_attempt' ? 'engine' : 'dispatch'
    return { name: AnalyticsEvents.USAGE_INPUT_PROFILE, properties: props, timestamp: fact.occurredAt }
  }
  switch (fact.kind) {
    case 'activity_started': {
      const { appVersion, platform, arch } = fact.payload
      Object.assign(props, { appVersion, platform, arch, conversationName: context?.conversationName })
      break
    }
    case 'activity_ended': {
      const { outcome, endedBy, synthetic } = fact.payload
      Object.assign(props, { outcome, endedBy, synthetic })
      break
    }
    case 'segment_ended': {
      const { endedBy, synthetic } = fact.payload
      Object.assign(props, { endedBy, synthetic })
      break
    }
    case 'model_attempt':
    case 'model_dispatch': {
      const { model, responseModel, source, engine, provider, purpose, retryReason, retryLayer, rawRetryAttempt,
        dispatchReason, requestIdSource, stopReason, httpStatus, errorKind, retriesExhausted, startedAt, endedAt, firstTokenAt,
        outcome, reasoningEffort, estimatorMethod, usage, authority, route } = fact.payload
      const measured = measureUsage(usage)
      Object.assign(props, {
        modelName: model?.name ?? model?.key, responseModel: responseModel?.name ?? responseModel?.key,
        source: context?.workKind ? sources[context.workKind] : undefined,
        status: outcome === 'succeeded' ? 'ok' : outcome === 'failed' ? 'error' : outcome,
        sourceName: source?.name, engine, modelProvider: provider, purpose, retryReason, retryLayer, rawRetryAttempt, dispatchReason,
        requestIdSource, stopReason, httpStatus, errorCode: errorKind, retriesExhausted, outcome, reasoningEffort, estimatorMethod,
        durationMs: duration(startedAt, endedAt), firstTokenMs: duration(startedAt, firstTokenAt), inputInclusive: usage.inputInclusive,
        authority, route, coverage: measured.coverage,
        totalTokens: measured.coverage === 'none' ? undefined : measured.total,
        estimatedTokens: measured.coverage === 'none' ? undefined : measured.estimated,
        providerTotalTokens: usage.providerTotal?.value, providerTotalQ: usage.providerTotal?.quality,
        normalizationVersion: usage.normalizationVersion, protocol: usage.protocol,
        inputIncludesCacheRead: usage.inputIncludesCacheRead, inputIncludesCacheCreation: usage.inputIncludesCacheCreation,
        outputIncludesReasoning: usage.outputIncludesReasoning, unsplittable: usage.unsplittable,
        unsettledInput: usage.unsettledEstimate?.input, unsettledOutput: usage.unsettledEstimate?.output,
      })
      for (const key of ['input', 'output', 'cacheRead', 'cacheCreation', 'reasoning'] as const) {
        props[`${key}Tokens`] = usage[key]?.value
        props[`${key}Q`] = usage[key]?.quality
      }
      break
    }
    case 'model_fallback': {
      const { fromModel, toModel, reason, httpStatus } = fact.payload
      Object.assign(props, { modelName: fromModel, responseModel: toModel, fallbackReason: reason, httpStatus })
      break
    }
    case 'compaction': {
      const { reason, contextBefore, contextAfter } = fact.payload
      Object.assign(props, { compactionReason: reason, contextBefore, contextAfter })
      break
    }
    case 'tool_call': {
      const { tool, toolKind, ownership, mcpServer, outcome, rejectStage, decisionSource, errorClass,
        startedAt, endedAt, waitMs, excludedFromTotal, backgroundTaskId, sourceRef, resultTokens } = fact.payload
      Object.assign(props, { toolKind, ownership, toolOutcome: outcome, rejectStage, decisionSource, errorClass,
        waitMs, durationMs: duration(startedAt, endedAt), excludedFromTotal, background: Boolean(backgroundTaskId), sourceRef, resultTokens })
      if (toolKind === 'builtin') props.toolName = tool?.key
      else {
        const toolName = tool?.name ?? tool?.key
        const prefix = `mcp__${mcpServer?.key}__`
        props.mcpId = mcpServer?.name ?? mcpServer?.key
        props.mcpToolName = toolName?.startsWith(prefix) ? toolName.slice(prefix.length) : toolName
      }
      break
    }
    case 'skill_load': {
      const { skill, scope, entryMode, outcome, sourceRef, resultTokens } = fact.payload
      Object.assign(props, { skillId: skill?.name ?? skill?.key, skillScope: scope, entryMode, skillOutcome: outcome, sourceRef, resultTokens })
      break
    }
    case 'file_change': {
      const { added, removed, method } = fact.payload
      props.method = method
      if (added != null && removed != null) Object.assign(props, { linesAdded: added, linesRemoved: removed })
      break
    }
    case 'mcp_server_status': {
      const { server, status, connectMs, errorClass } = fact.payload
      Object.assign(props, { scene: 'runtime', mcpId: server?.name ?? server?.key, status, connectMs, errorClass })
      break
    }
    case 'trigger': Object.assign(props, { trigger: fact.payload.trigger, triggerDecision: fact.payload.decision, reasonCode: fact.payload.reasonCode }); break
    case 'app_state_changed': Object.assign(props, { fromState: fact.payload.from, toState: fact.payload.to }); break
    case 'decision_opened': Object.assign(props, { decisionId: fact.payload.decisionId, questionCount: fact.payload.questionCount }); break
    case 'decision_closed': Object.assign(props, { decisionId: fact.payload.decisionId, closeReason: fact.payload.closeReason }); break
    case 'interval': {
      const { intervalKind, blocking, startedAt, endedAt } = fact.payload
      Object.assign(props, { intervalKind, blocking, durationMs: duration(startedAt, endedAt) })
      break
    }
    case 'team_task': {
      const { teamTaskId, epochId, status, assigneeAppId } = fact.payload
      Object.assign(props, { teamTaskId, epochId: epochId ?? context?.epochId, taskStatus: status, assigneeAppId, taskName: context?.taskName })
      break
    }
    case 'epoch_ended': Object.assign(props, { epochId: fact.payload.epochId, epochOutcome: fact.payload.outcome, endReason: fact.payload.endReason }); break
    case 'delivery': {
      const { deliveryId, state, channelType, ms } = fact.payload
      Object.assign(props, { deliveryId, deliveryState: state, channelType, durationMs: ms })
      break
    }
    case 'recording_gap': {
      const { reason, from, to, knownLost } = fact.payload
      Object.assign(props, { gapReason: reason, knownLost, durationMs: duration(from, to), from, to })
      break
    }
  }
  return { name: eventNames[fact.kind]!, properties: props, timestamp: fact.occurredAt }
}
