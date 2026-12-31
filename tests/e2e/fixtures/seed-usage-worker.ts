import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { createUsageDatabase } from '../../../src/main/services/usage/ledger/database'
import { materializeFact } from '../../../src/main/services/usage/facts'
import { normalizeUsage } from '../../../src/main/services/usage/metrics'

const file = join(process.argv[2], '.halo', 'usage.db')
if (existsSync(file)) throw new Error('Usage fixture requires a fresh profile')
const ledger = createUsageDatabase(file)
const at = Date.now() - 12000
const identity = { activityId: 'long', segmentId: 'long-segment', context: {
  workKind: 'space_chat', trigger: 'user_message', channel: 'desktop', initiator: 'owner', conversationId: 'fixture',
} } as const
const send = (n: number, dispatch?: number) => {
  const id = { ...identity, requestId: `request-${n}`, attempt: 1, eventId: `send:${n}:${dispatch ?? 0}` }
  const startedAt = at + n * 10
  const endedAt = startedAt + 4
  const payload = { startedAt, endedAt, firstTokenAt: null, model: { key: 'fixture-model' }, outcome: 'succeeded' as const,
    usage: normalizeUsage({ input: dispatch === 1 ? 10 : n ? 100 : 90, output: 0, cacheRead: 0, cacheCreation: 0 }) }
  return dispatch ? materializeFact({ ...id, dispatch, kind: 'model_dispatch', payload: { ...payload, authority: 'router', outcome: dispatch === 1 ? 'failed' : 'succeeded' } }, endedAt)
    : materializeFact({ ...id, kind: 'model_attempt', payload: { ...payload, authority: 'sdk' } }, endedAt)
}
function seedParticipant() {
  for (const [i, name] of ['Guest researcher', 'Other participant'].entries()) {
    const activityId = `guest-${i}`
    const context = { workKind: 'team', trigger: 'team_dispatch', channel: 'internal', initiator: 'system',
      app: { key: activityId, name, localOnly: true }, team: { key: 'research', name: 'Research group' }, epochId: 'joint-review' } as const
    if (i === 1) {
      for (const offset of [2000, 4000]) {
        const id = `failed-${offset}`
        const failed = { activityId: id, segmentId: id, context }
        const start = at + offset
        ledger.append([
          materializeFact({ ...failed, kind: 'activity_started', eventId: `start:${id}`, payload: { acceptedAt: start } }, start),
          materializeFact({ ...failed, kind: 'segment_started', eventId: `entry:${id}`, payload: { engine: 'halo', provenance: 'new', executionId: id } }, start),
          materializeFact({ ...failed, kind: 'segment_ended', eventId: `exit:${id}`, payload: { endedBy: 'error' } }, start + 1000),
          materializeFact({ ...failed, kind: 'activity_ended', eventId: `end:${id}`, payload: { executionId: id, outcome: 'failed', endedBy: 'error' } }, start + 1000),
        ])
      }
    }
    const base = { activityId, segmentId: activityId, context }
    ledger.append([
      materializeFact({ ...base, kind: 'activity_started', eventId: `start:${i}`, payload: { acceptedAt: at } }, at),
      materializeFact({ ...base, kind: 'segment_started', eventId: `entry:${i}`, payload: { engine: 'halo', provenance: 'new', executionId: activityId } }, at),
      ...Array.from({ length: i ? 1 : 2 }, (_, index) => materializeFact({ ...base, kind: 'model_attempt', requestId: `request:${i}:${index}`,
        attempt: 1, eventId: `model:${i}:${index}`, payload: { authority: 'sdk', model: { key: 'fixture-model' }, outcome: 'succeeded',
          startedAt: at + index * 10, firstTokenAt: null, endedAt: at + index * 10 + 4,
          usage: index ? normalizeUsage({}, { input: 80, output: 20 }) : normalizeUsage({ input: 80, output: 20 }) } }, at + index * 10 + 4)),
      ...[null, 1].map((lines, index) => materializeFact({ ...base, kind: 'file_change', eventId: `file:${i}:${index}`,
        payload: { fileKey: `file:${index}`, method: 'edit', added: lines, removed: lines } }, at + 16 + index)),
      materializeFact({ ...base, kind: 'segment_ended', eventId: `exit:${i}`, payload: { endedBy: 'completed' } }, at + 20),
      materializeFact({ ...base, kind: 'activity_ended', eventId: `end:${i}`, payload: { executionId: activityId, outcome: 'succeeded', endedBy: 'completed' } }, at + 21),
    ])
  }
}

function seedSurges(today: Date) {
  // False peaks would outrank both real peaks in the two available slots.
  const sources = [
    { workKind: 'automation', trigger: 'manual', baseline: () => normalizeUsage(), peak: normalizeUsage({ input: 80_000 }) },
    { workKind: 'team', trigger: 'team_dispatch', baseline: (age: number) => age === 2 ? normalizeUsage() : normalizeUsage({ input: 100 }), peak: normalizeUsage({ input: 60_000 }) },
    { workKind: 'human_chat', trigger: 'user_message', baseline: () => normalizeUsage({ input: 0, output: 0 }), peak: normalizeUsage({ input: 30_000 }) },
    { workKind: 'space_chat', trigger: 'user_message', baseline: () => normalizeUsage({}, { input: 100 }), peak: normalizeUsage({ input: 19_500 }, { output: 500 }) },
  ] as const
  for (let age = 15; age >= 1; age--) {
    const start = new Date(today.getFullYear(), today.getMonth(), today.getDate() - age, 12).getTime()
    for (const { workKind, trigger, baseline, peak } of sources) {
      const id = `${workKind}:${age}`
      const context = { workKind, trigger, initiator: 'owner', channel: 'desktop' } as const
      const base = { activityId: id, segmentId: id, context }
      ledger.append([
        materializeFact({ ...base, kind: 'activity_started', eventId: `start:${id}`, payload: { acceptedAt: start } }, start),
        materializeFact({ ...base, kind: 'segment_started', eventId: `entry:${id}`, payload: { engine: 'halo', provenance: 'new', executionId: id } }, start),
        materializeFact({ ...base, kind: 'model_attempt', requestId: id, attempt: 1, eventId: `model:${id}`, payload: {
          authority: 'sdk', model: { key: 'fixture-model' }, outcome: 'succeeded', startedAt: start, firstTokenAt: null,
          endedAt: start + 400, usage: age === 1 ? peak : baseline(age),
        } }, start + 400),
        materializeFact({ ...base, kind: 'segment_ended', eventId: `exit:${id}`, payload: { endedBy: 'completed' } }, start + 500),
        materializeFact({ ...base, kind: 'activity_ended', eventId: `end:${id}`, payload: { executionId: id, outcome: 'succeeded', endedBy: 'completed' } }, start + 500),
      ])
    }
  }
}

function seedLongActivity() {
  ledger.append([materializeFact({ ...identity, kind: 'activity_started', eventId: 'start', payload: { acceptedAt: at } }, at),
    materializeFact({ ...identity, kind: 'segment_started', eventId: 'entry', payload: { engine: 'halo', provenance: 'new', executionId: 'run' } }, at),
    send(0, 1), send(0, 2), send(0)])
  for (let i = 1; i <= 1100; i += 100) ledger.append(Array.from({ length: 100 }, (_, j) => send(i + j)))
  ledger.append(Array.from({ length: 22 }, (_, index) => {
    const request = Math.floor(index / 2)
    const time = at + request * 10 + 5
    const server = index % 2 ? 'Archives' : 'Library'
    return materializeFact({ ...identity, kind: 'tool_call', eventId: `tool:${index}`, requestId: `request-${request}`,
      attempt: 1, toolCallId: `call-${index}`, payload: { tool: { key: 'lookup' }, toolKind: 'mcp', mcpServer: { key: server },
        ownership: 'user_configured', outcome: 'succeeded', requestedAt: time, startedAt: time, endedAt: time + 1, excludedFromTotal: false } }, time + 1)
  }))
  ledger.append([materializeFact({ ...identity, kind: 'activity_linked', eventId: 'link', payload: { conversationId: 'fixture', messageId: 'reply' } }, at + 11010),
    materializeFact({ ...identity, kind: 'segment_ended', eventId: 'exit', payload: { endedBy: 'completed' } }, at + 11011),
    materializeFact({ ...identity, kind: 'activity_ended', eventId: 'end', payload: { executionId: 'run', outcome: 'succeeded', endedBy: 'completed' } }, at + 11012)])
}

try {
  if (process.argv[3] === 'participant') seedParticipant()
  else if (process.argv[3] === 'surges') seedSurges(new Date(Number(process.argv[4])))
  else seedLongActivity()
} finally { ledger.close(true) }
