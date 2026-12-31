import { useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { ActivityDetail, ActivityRow, ActivityStatusFilter, MessageUsage, UsageComponents } from '../../../src/shared/types/usage'
import { TokenUsageIndicator } from '../../../src/renderer/components/chat/TokenUsageIndicator'
import { UsageActivities } from '../../../src/renderer/components/usage/UsageActivities'
import { UsageBreakdowns } from '../../../src/renderer/components/usage/UsageBreakdowns'
import { useUsageStore, type UsagePosition, type UsageTab } from '../../../src/renderer/stores/usage.store'
import { PersonUsagePanel } from '../../../src/renderer/components/usage/PersonUsagePanel'
import { UsageSection } from '../../../src/renderer/components/settings/UsageSection'
import { SessionUsage } from '../../../src/renderer/components/apps/RunUsageButton'
import { useSettledUsage } from '../../../src/renderer/hooks/useSettledUsage'
import type { DetailQuery, UsageQuery } from '../../../src/shared/types/usage'
import { UsageActivityDetail } from '../../../src/renderer/components/usage/UsageDetails'
import { useUsageRevision } from '../../../src/renderer/hooks/useUsageQuery'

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
const attempt = { ...total, requestId: 'r1', executionId: 'run', components, purpose: 'main', attempt: 1, retryReason: null, dispatches: 2, accountSwitches: 0, dispatchDetails: [], model: 'Model A', account: 'First account', startedAt: 1, firstTokenMs: 300, durationMs: 1450, outcome: 'succeeded' }
const detail: ActivityDetail = {
  row: rows[0], tokens: { ...total, ...components }, attempts: [attempt, { ...attempt, model: 'Model B', account: 'Second account', attempt: 2, retryReason: 'overloaded', accountSwitches: 1 }],
  counts: { requests: 1, attempts: 2, retries: 1, dispatches: 4 }, nextCursor: null,
  split: null, tools: [], skills: [], files: null, decisions: 0, reconciliation: null, link: null, truncated: false,
}
const group: ActivityRow = {
  ...rows[0], activityId: 'team-activity', tokens: 120634, coverage: 'complete', toolCalls: 1, workMs: 60000,
  startedAt: Date.UTC(2026, 10, 10, 9), endedAt: Date.UTC(2026, 10, 10, 9, 1),
  label: { kind: 'team', appName: 'Riley', teamName: 'Design', taskRef: '13', workspaceName: 'Product', trigger: 'team_dispatch' },
}
const profiled: ActivityDetail['attempts'][number] = {
  ...attempt, total: 120600, coverage: 'complete', requestId: 'carried', executionNumber: 3, requestNumber: 18,
  startedAt: group.startedAt, account: null, dispatches: 1, reportedInput: 120000,
  components: {
    ...components, input: { quality: 'reported', value: 40000 }, output: { quality: 'reported', value: 600 },
    cacheRead: { quality: 'reported', value: 80000 }, cacheCreation: { quality: 'reported', value: 0 },
  },
  inputProfile: {
    version: 1, basis: 'openai', estimatorVersion: 1, coverage: 'complete', flags: [],
    categories: [['system', 6000], ['tool_definition', 8000], ['skill_body', 4000], ['mcp_result', 45000], ['user', 55000]],
    sources: [['mcp_result', 'browser', 10000, 10000, 0, 0], ['skill_body', 'skill', 4000, 0, 0, 4000]],
  }, sourceNames: { browser: 'Browser snapshot', skill: 'Review checklist' },
}
const recorded: ActivityDetail = {
  ...detail, row: group, counts: { requests: 21, attempts: 21, retries: 0, dispatches: 21 },
  executions: [{ id: 'first', number: 1 }, { id: 'run', number: 3 }],
  split: { modelMs: 46000, toolMs: 8100, waitMs: 0, otherMs: 5900, elapsedMs: 60000, wait: { queueMs: 0, askUserMs: 0, decisionMs: 0, elicitationMs: 0 } },
  tokens: { ...profiled.components, total: group.tokens, estimated: 0, coverage: 'complete', input: { quality: 'reported', value: 40020 }, output: { quality: 'reported', value: 614 } },
  attempts: [profiled], tools: [{ name: 'Read', serverName: null, outcome: 'succeeded', errorClass: null, requestedAt: group.startedAt, toolMs: 360, produced: 700, requestId: 'carried' }],
}
const source = { key: 'browser', name: 'Browser snapshot', category: 'mcp_result', basis: 'openai', estimatorVersion: 1, produced: 10000, carried: 22000, first: 12000, repeated: 10000, unknown: 0 }

function multiCallDetail(): ActivityDetail {
  const calls = [12000, 16400, 20240, 22000, 22000, 35360]
  const attempts = calls.map((total, index) => ({ ...profiled, requestId: `call-${index}`, requestNumber: index + 1, total,
    model: 'Model A', durationMs: [12, 18, 26, 32, 24, 26][index] * 1000, reportedInput: total - 1000,
    components: { ...profiled.components, input: { quality: 'reported' as const, value: total - 1000 - (index === 2 ? 16000 : 0) },
      cacheRead: { quality: 'reported' as const, value: index === 2 ? 16000 : 0 }, output: { quality: 'reported' as const, value: 1000 } },
    inputProfile: index === 2 ? {
      ...profiled.inputProfile!, categories: [['tool_result', 10000], ['user', 5000], ['system', 2600], ['tool_definition', 900], ['skill_body', 500], ['protocol', 240]],
      sources: [['tool_result', 'git', 200, 100, 100, 0], ['tool_result', 'read', 4000, 3000, 1000, 0], ['tool_result', 'bash', 2400, 400, 2000, 0],
        ['tool_result', 'grep', 1500, 500, 1000, 0], ['tool_result', 'glob', 900, 0, 900, 0], ['tool_result', 'web', 700, 400, 300, 0],
        ['tool_result', 'edit', 300, 100, 200, 0], ['skill_body', 'skill', 500, 0, 0, 500]],
    } as NonNullable<typeof profiled.inputProfile> : undefined,
    sourceNames: { read: 'Read', bash: 'Bash', grep: 'Grep', glob: 'Glob', web: 'Web search', edit: 'Edit', git: 'Git', skill: 'Review checklist' },
  }))
  return { ...recorded, attempts, executions: undefined, tools: [], counts: { requests: 6, attempts: 6, retries: 0, dispatches: 6 },
    row: { ...group, tokens: 128000, label: { ...group.label, title: 'Review the release notes' } }, tokens: { ...recorded.tokens, total: 128000,
      input: { quality: 'reported', value: 106000 }, output: { quality: 'reported', value: 6000 }, cacheRead: { quality: 'reported', value: 16000 } } }
}
const requests: object[] = []
const message: MessageUsage = { ...total, components, attempts: 2, retries: 1, byModel: [] }
let changed: (event: { reset: boolean; at?: number; workDays?: string[]; delivery?: boolean; chat?: { key: string; deleted: boolean } }) => void = () => {}
let pending: number | undefined
const statusReads: (number | undefined)[] = []
const summaryReads: string[] = []
let added = 0
const workReads: (string | null)[] = []
const memberReads: (string | null)[] = []
const workLabel = { ...group.label, appName: null, title: 'Review the release notes' }
function workTotal() { return { total: 100 + added, estimated: 80, coverage: 'partial' } }
let reject = false
let wait: Promise<void> | undefined
let resume: (() => void) | undefined
const reads: (string | null)[] = []
Object.assign(window, {
  usageScene: {
    reads, requests, workReads, memberReads, statusReads, summaryReads,
    delivery: (value: number) => { pending = value; changed({ reset: false, delivery: true }) },
    updateWork: (day: string) => {
      if (day === '2026-01-01') added += 120
      changed({ reset: false, at: Date.now(), workDays: [day] })
    },
    reset: () => { rows.splice(0); changed({ reset: true }) },
    removeChat: (deleted: boolean) => changed({ reset: false, chat: { key: 'same', deleted } }),
    teamTimeline: () => {
      const members = ['Lead', 'Lead', 'Assistant', 'Reviewer', 'Lead', 'Lead', 'Lead']
      rows.splice(0, rows.length, ...members.map((member, index): ActivityRow => ({
        ...rows[index], lastAt: Date.UTC(2026, 10, index === 6 ? 9 : 10, 15, 28 - 5 * index),
        status: 'failed', tokens: index === 3 ? 9610000 : 0, coverage: index === 3 ? 'complete' : 'none', workMs: 308000,
        label: { ...group.label, title: 'Review the release checklist', appName: `Design ${member}`,
          teamTask: { key: index === 4 ? 'team:other' : 'team:review', memberId: member } },
      })))
      changed({ reset: true })
    },
    timeline: () => {
      const names = ['Check the edits', 'Apply the changes', 'Review the plan', 'Prepare the release', 'Compare results', 'Start the review', 'Yesterday']
      const chats = ['same', 'same', 'same', 'other', 'same', 'same', 'same']
      rows.splice(0, rows.length, ...names.map((turnPreview, index): ActivityRow => ({
        ...rows[index], lastAt: Date.UTC(2026, 10, index === 6 ? 9 : 10, 11, 30 - 5 * index),
        coverage: index === 1 ? 'none' : 'complete', status: index === 1 ? 'failed' : 'succeeded', tokens: index === 1 ? 0 : 120,
        label: { ...rows[index].label, trigger: 'user_message', workspaceName: 'Product', title: 'Release notes', chatKey: chats[index], turnPreview },
      })))
      changed({ reset: true })
    },
    hidden: (hidden: boolean) => {
      Object.defineProperty(document, 'hidden', { value: hidden, configurable: true })
      document.dispatchEvent(new Event('visibilitychange'))
    },
    insert: (turnPreview?: string) => {
      const latest = rows[0]
      rows.unshift({ ...latest, activityId: `other-${rows.length}`, lastAt: (latest.lastAt ?? latest.startedAt) + 60_000,
        label: { ...latest.label, ...(turnPreview ? { turnPreview } : { workspaceName: 'New work' }) } })
      changed({ reset: false })
    },
    setRejected: (value: boolean) => { reject = value },
    pause: () => { wait = new Promise<void>(resolve => { resume = resolve }) },
    resume: () => { resume?.(); wait = undefined },
  },
  fixtureApi: {
    usageGetWork: async ({ cursor }: { cursor?: string }) => {
      workReads.push(cursor ?? null)
      const work = { ...workTotal(), activityId: 'f', workId: 'first', label: workLabel, activities: 3, members: 3, workMs: 60000, lastAt: group.startedAt }
      return { success: true, data: {
        total: { ...workTotal(), total: work.total + 10 }, range: { from: Date.UTC(2026, 0, 1), to: Date.UTC(2026, 0, 2) },
        rows: [cursor ? { ...work, workId: 'second', activityId: 'z', members: 1, activities: 1, total: 10, estimated: 0, coverage: 'complete',
          label: { ...workLabel, title: 'Verify the installer' } } : work], nextCursor: cursor ? null : 'more',
      } }
    },
    usageGetWorkActivities: async ({ memberId }: { memberId?: string }) => {
      memberReads.push(memberId ?? null)
      const contributors = [
        { memberId: 'f', name: 'Riley', total: 80 + added, estimated: 80, coverage: 'complete', workMs: 50000 },
        { memberId: 'g', name: 'Harper', total: 20, estimated: 0, coverage: 'complete', workMs: 10000 },
        { memberId: 'h', name: 'Taylor', total: 0, estimated: 0, coverage: 'none', workMs: 0 },
      ]
      return { success: true, data: { total: workTotal(), workMs: 60000, nextCursor: null, contributors,
        rows: contributors.filter(item => !memberId || item.memberId === memberId).map(item => ({ ...group,
          label: { ...group.label, appName: item.name }, activityId: item.memberId, tokens: item.total, estimated: item.estimated,
          coverage: item.coverage, workMs: item.workMs })) } }
    },
    usageGetRunSummary: async ({ runId }: { runId: string }) => {
      summaryReads.push(runId)
      return { success: true, data: rows.length ? { own: { ...total, total: 7260 }, status: 'succeeded' } : null }
    },
    usageGetActivityDetail: async (query: DetailQuery) => {
      requests.push(query)
      if (!rows.length) return { success: true, data: null }
      if (wait) await wait
      if (reject) return { success: false }
      if (query.activityId === 'run-1' || query.activityId === 'source-target') {
        const full = multiCallDetail()
        return { success: true, data: query.requestId ? { ...full, attempts: full.attempts.filter(call => call.requestId === query.requestId) } : full }
      }
      if (query.activityId === group.activityId && query.requestId) return { success: true, data: recorded }
      if (query.activityId === group.activityId && query.executionId === 'run') return { success: true, data: { ...recorded, unlinkedAttempts: 1, includingDelegates: { ...total, total: 123456 }, archived: true, split: null } }
      if (query.activityId === group.activityId) return { success: true, data: query.cursor === 'snapshot:2:1' ? { ...recorded, previousCursor: 'snapshot:2:0' } : {
        ...recorded, attempts: [{ ...attempt, startedAt: group.startedAt, requestNumber: 1, executionNumber: 1 }], nextCursor: 'snapshot:2:1', truncated: true,
      } }
      return { success: true, data: { ...detail, tokens: { ...detail.tokens, inputInclusive: query.activityId === 'inclusive' } } }
    },
    usageGetSummary: async (query: UsageQuery) => {
      requests.push(query)
      if (reject) return { success: false }
      return { success: true, data: {
        tokens: recorded.tokens, composition: recorded.tokens, gaps: [], gapCount: 0, previousTokens: null, activities: { started: 1, failed: 0 }, workMs: 60000, lines: null, decisions: 0,
        bySource: [{ group: 'team', tokens: group.tokens }], recordingStartedAt: group.startedAt, range: { from: Date.UTC(2026, 10, 1), to: Date.UTC(2026, 11, 1) },
      } }
    },
    usageGetStatus: async () => {
      const count = pending
      statusReads.push(count)
      if (wait && count != null) await wait
      return { success: true, data: {
        recording: 'on', recordingStartedAt: group.startedAt, dbBytes: 65536,
        delivery: count == null ? undefined : { pending: count },
        storage: { detailSince: Date.UTC(2026, 10, 10), paused: reject, reason: 'low_disk' },
      } }
    },
    setConfig: async (input: object) => { requests.push(input); return { success: !reject, data: input } },
    usageGetTools: async () => ({ success: true, data: { rows: [], nextCursor: null } }),
    usageGetInputSources: async (query: UsageQuery & { cursor?: string }) => {
      requests.push(query)
      const skill = { ...source, key: 'skill', category: 'skill_body', name: 'Review checklist', produced: null, carried: 4000, first: 0, repeated: 0, unknown: 4000 }
      const quality = { covered: 3, missing: 1, unclassified: 500 }
      if (query.appIds) return { success: true, data: { ...quality, rows: [source, skill], nextCursor: null } }
      const rows = query.cursor ? [
        { ...source, estimatorVersion: 2, produced: null },
        { ...skill, basis: 'anthropic' },
      ] : [
        { ...source, produced: 12_345_678, carried: 123_456_789, first: 12_345_678, repeated: 111_111_111 },
        { ...skill, carried: 100_000_000, unknown: 100_000_000 },
      ]
      return { success: true, data: { ...quality, rows, nextCursor: query.cursor ? null : 'more' } }
    },
    usageGetFactList: async (query: UsageQuery) => {
      requests.push(query)
      return { success: true, data: { rows: [{ activityLabel: group.label, activityId: group.activityId, requestId: profiled.requestId, occurredAt: group.startedAt, outcome: 'succeeded', durationMs: 1200, tokens: 10000 }], nextCursor: null } }
    },
    usageGetMessageUsage: async () => {
      if (wait) await wait
      return reject ? { success: false } : { success: true, data: { reply: message, saved: message } }
    },
    usageGetTrend: async () => reject ? { success: false } : { success: true, data: {
      buckets: [60_000, null, 0].map((value, index) => ({ start: `2026-01-0${index + 1}`, value, estimated: 0 })),
    } },
    onUsageChanged: (notify: typeof changed) => { changed = notify; return () => {} },
    onWsStateChange: () => () => {},
    usageGetActivities: async ({ status, cursor, appIds }: { status: string; cursor?: string; appIds?: string[] }) => {
      if (appIds) return { success: true, data: { rows: [group], nextCursor: null } }
      reads.push(cursor ?? null)
      if (wait) await wait
      if (reject) return { success: false }
      const selected = status === 'failed' ? [] : rows
      const [position, first] = cursor?.split(':') ?? []
      const restarted = cursor && first !== selected[0]?.activityId
      const offset = restarted ? 0 : Number(position ?? 0)
      return { success: true, data: { rows: selected.slice(offset, offset + 2), restarted,
        nextCursor: selected.length > offset + 2 ? `${offset + 2}:${selected[0].activityId}` : null } }
    },
  },
})

function SettledViews() {
  const review = useSettledUsage('Read review usage', 'review', async () => {
    summaryReads.push('review')
    return { success: true, data: rows.length ? 8484 : null }
  })
  return <main><span>{review.data}</span><SessionUsage runId="selected" live={false} /></main>
}

function View() {
  const [status, setStatus] = useState<ActivityStatusFilter>('all')
  const [id, setId] = useState<string | null>(null)
  const { revision, generation } = useUsageRevision()
  const anchor = useRef<HTMLElement>(null)
  const [position] = useState<UsagePosition>({ status: 'all', activities: {}, breakdown: {}, tools: {} })
  const [tab, setTab] = useState<UsageTab>()
  const [panel, setPanel] = useState<'person' | 'settings' | 'settled'>()
  if (panel === 'settled') return <SettledViews />
  if (tab) return <main className="mx-auto h-full max-w-5xl overflow-auto px-4 py-4 sm:px-10">
    <UsageBreakdowns onActivity={setId} tab={tab} query={{ period: 'week', offset: 0, timezone: 'UTC' }} position={position} revision={revision} setTab={setTab} onChange={() => {}} onPerson={() => {}} onDrill={() => {}} />
  </main>
  if (panel) return <main className="mx-auto h-full max-w-5xl overflow-auto">
    {panel === 'person' ? <PersonUsagePanel appId="person" /> : <UsageSection />}
  </main>
  return <>
    <button onClick={() => {
      useUsageStore.setState({
        query: { period: 'month', offset: -1, timezone: 'UTC', source: 'team', teamIds: ['team'], workspaceIds: ['workspace'], models: ['Model A'] },
        linkedPerson: { appId: 'person', activityStatus: 'all', previous: { currentTab: 'team', selectedAppId: null, detailView: null } },
        position: { ...position, workspace: { key: 'workspace', name: 'Product', deleted: false } },
        teamLabels: new Map([['team', { key: 'team', name: 'Design', deleted: false }]]),
      })
      setPanel('person')
    }}>Team member</button>
    <button onClick={() => setPanel('settings')}>Settings</button>
    <TokenUsageIndicator messageId="reply" conversationId="chat" />
    <div data-testid="saved-reply"><TokenUsageIndicator messageId="saved" conversationId="chat" tokenUsage={{
      inputTokens: 9, outputTokens: 4, cacheCreationTokens: 0, cacheReadTokens: 1, contextWindow: 100, totalCostUsd: 0,
    }} /></div>
    <button onClick={() => setId('inclusive')}>Unsplit input</button>
    <button onClick={() => setId('source-target')}>Inspect small source</button>
    <UsageActivities key={generation} query={{ period: 'week', offset: 0, timezone: 'UTC' }} revision={revision} status={status} onStatus={setStatus} onActivity={setId} anchor={anchor} />
    <button onClick={() => setTab('trend')}>Show trend</button>
    <button onClick={() => setTab('work')}>Show work</button>
    <button onClick={() => setPanel('settled')}>Settled views</button>
    {id === 'source-target' ? <UsageActivityDetail activityId={id} close={() => setId(null)} requestId="call-2"
      focus={{ by: 'input', key: 'git', category: 'tool_result', basis: 'openai', estimatorVersion: 1, title: 'Git', tokens: 200 }} />
      : id && <UsageActivityDetail activityId={id} close={() => setId(null)} />}
  </>
}
createRoot(document.getElementById('root')!).render(<View />)
