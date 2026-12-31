import type { UsageFact } from '../facts'

export function producingModelCondition(alias: string, models: 'p_model' | 'visible' = 'p_model') {
  return `producer.request_id = ${alias}.request_id
    AND producer.activity_id = ${alias}.activity_id AND producer.counted = 1 AND producer.outcome = 'succeeded'
    AND (producer.attempt = ${alias}.attempt OR (${alias}.attempt IS NULL AND NOT EXISTS (
      SELECT 1 FROM ${models} other WHERE other.request_id = producer.request_id AND other.counted = 1
      AND other.outcome = 'succeeded' AND other.attempt <> producer.attempt)))
    AND NOT EXISTS (SELECT 1 FROM ${models} later WHERE later.request_id = producer.request_id AND later.attempt = producer.attempt
      AND later.dispatch > producer.dispatch AND later.counted = 1)`
}

export function usageCallBucket(fact: UsageFact<'tool_call' | 'skill_load'>) {
  const tool = fact.kind === 'tool_call' ? fact.payload : undefined
  const skill = fact.kind === 'skill_load' ? fact.payload : undefined
  const name = tool?.tool ?? skill!.skill
  const elapsed = tool?.startedAt == null ? null : Math.max(0, tool.endedAt - tool.startedAt)
  const outcome = fact.payload.outcome
  return {
    category: tool?.toolKind ?? 'skill', key: name.key, name: name.name ?? null, server: tool?.mcpServer?.key ?? '',
    scope: skill?.scope ?? null, bucket: elapsed === null ? -1 : Math.min(23, Math.floor(Math.log2(Math.max(1, elapsed)))),
    succeeded: Number(outcome === 'succeeded' || outcome === 'loaded'),
    failed: Number(['failed', 'denied', 'not_found'].includes(outcome)), rejected: Number(outcome === 'rejected'),
    cancelled: Number(outcome === 'cancelled'), unfinished: Number(outcome === 'unknown'),
    commands: Number(skill?.entryMode === 'user_command'), agentTools: Number(skill?.entryMode === 'agent_tool'),
  }
}
