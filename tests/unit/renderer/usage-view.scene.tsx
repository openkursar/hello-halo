import { useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { ActivityDetail, ActivityRow, ActivityStatusFilter, MessageUsage, UsageComponents } from '../../../src/shared/types/usage'
import { TokenUsageIndicator } from '../../../src/renderer/components/chat/TokenUsageIndicator'
import { UsageActivities } from '../../../src/renderer/components/usage/UsageActivities'
import { UsageBreakdowns } from '../../../src/renderer/components/usage/UsageBreakdowns'
import type { UsagePosition } from '../../../src/renderer/stores/usage.store'
import { UsageActivityDetail } from '../../../src/renderer/components/usage/UsageDetails'
import { useUsageRevision } from '../../../src/renderer/components/usage/useUsageQuery'

const rows: ActivityRow[] = Array.from({ length: 10 }, (_, index) => ({
  activityId: `run-${index}`, startedAt: index, endedAt: index + 1, status: 'succeeded',
  label: { kind: 'space_chat', appName: null, teamName: null, workspaceName: `Workspace ${index}`, trigger: 'manual' },
  tokens: 34, estimated: 0, coverage: 'partial', workMs: 30, toolCalls: 0,
}))
const components: UsageComponents = {
  input: { quality: 'reported', value: 20 }, output: { quality: 'reported', value: 14 },
  cacheRead: { quality: 'zero_filled', value: 0 }, cacheCreation: { quality: 'absent', value: null },
  reasoning: { quality: 'reported', value: 3 }, inputInclusive: false,
}
const total = { total: 34, estimated: 0, coverage: 'partial' as const }
const attempt = { ...total, purpose: 'main', attempt: 1, retryReason: null, dispatches: 2, accountSwitches: 0, dispatchDetails: [], model: 'Model A', account: 'First account', startedAt: 1, firstTokenMs: 300, durationMs: 1450, outcome: 'succeeded' }
const detail: ActivityDetail = {
  row: rows[0], tokens: { ...total, ...components }, attempts: [attempt, { ...attempt, model: 'Model B', account: 'Second account', attempt: 2, retryReason: 'overloaded', accountSwitches: 1 }],
  split: null, tools: [], skills: [], files: null, decisions: 0, reconciliation: null, link: null, truncated: false,
}
const message: MessageUsage = { ...total, components, attempts: 2, retries: 1, byModel: [] }
let changed: (event?: { reset: boolean }) => void = () => {}
let reject = false
let wait: Promise<void> | undefined
let resume: (() => void) | undefined
const reads: (string | null)[] = []
Object.assign(window, {
  usageScene: {
    reads,
    reset: () => { rows.splice(0); changed({ reset: true }) },
    hidden: (hidden: boolean) => {
      Object.defineProperty(document, 'hidden', { value: hidden, configurable: true })
      document.dispatchEvent(new Event('visibilitychange'))
    },
    insert: () => { rows.unshift({ ...rows[0], activityId: `other-${rows.length}`, label: { ...rows[0].label, workspaceName: 'New work' } }); changed() },
    setRejected: (value: boolean) => { reject = value },
    pause: () => { wait = new Promise<void>(resolve => { resume = resolve }) },
    resume: () => { resume?.(); wait = undefined },
  },
  fixtureApi: {
    usageGetActivityDetail: async ({ activityId }: { activityId: string }) => ({ success: true, data: { ...detail, tokens: { ...detail.tokens, inputInclusive: activityId === 'inclusive' } } }),
    usageGetMessageUsage: async () => ({ success: true, data: { reply: message } }),
    usageGetTrend: async () => reject ? { success: false } : { success: true, data: {
      buckets: [60_000, null, 0].map((value, index) => ({ start: `2026-01-0${index + 1}`, value, estimated: 0 })),
    } },
    onUsageChanged: (notify: typeof changed) => { changed = notify; return () => {} },
    usageGetActivities: async ({ status, cursor }: { status: string; cursor?: string }) => {
      reads.push(cursor ?? null)
      if (wait) await wait
      if (reject) return { success: false }
      const offset = Number(cursor ?? 0)
      const selected = status === 'failed' ? [] : rows
      return { success: true, data: { rows: selected.slice(offset, offset + 2), nextCursor: selected.length > offset + 2 ? String(offset + 2) : null } }
    },
  },
})

function View() {
  const [status, setStatus] = useState<ActivityStatusFilter>('all')
  const [id, setId] = useState<string | null>(null)
  const { revision, generation } = useUsageRevision()
  const anchor = useRef<HTMLElement>(null)
  const [position] = useState<UsagePosition>({ status: 'all', activities: {}, breakdown: {}, tools: {} })
  const [trend, setTrend] = useState(false)
  return <>
    <TokenUsageIndicator messageId="reply" conversationId="chat" />
    <button onClick={() => setId('inclusive')}>Unsplit input</button>
    <UsageActivities key={generation} query={{ period: 'week', offset: 0, timezone: 'UTC' }} revision={revision} status={status} onStatus={setStatus} onActivity={setId} anchor={anchor} />
    <button onClick={() => setTrend(true)}>Show trend</button>
    {trend && <UsageBreakdowns tab="trend" query={{ period: 'week', offset: 0, timezone: 'UTC' }} position={position} revision={revision} setTab={() => {}} onChange={() => {}} onPerson={() => {}} onDrill={() => {}} />}
    {id && <UsageActivityDetail activityId={id} close={() => setId(null)} />}
  </>
}
createRoot(document.getElementById('root')!).render(<View />)
