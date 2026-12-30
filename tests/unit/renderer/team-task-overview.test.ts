import { describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { BlackboardTask, TeamConversation, TeamDetail, TeamPendingEscalation } from '../../../src/shared/apps/team-types'

vi.mock('../../../src/renderer/i18n', () => ({
  useTranslation: () => ({ t: (text: string, vars?: Record<string, unknown>) => text.replace(/\{\{(\w+)\}\}/g, (_, key) => String(vars?.[key])) }),
}))
vi.mock('../../../src/renderer/components/apps/AutomationAvatar', () => ({
  AutomationAvatar: ({ name }: { name: string }) => createElement('span', { 'data-avatar': name }),
}))
vi.mock('../../../src/renderer/components/apps/EscalationCard', () => ({ EscalationCard: () => createElement('div', { 'data-escalation': true }) }))
vi.mock('../../../src/renderer/components/chat/MarkdownRenderer', () => ({ MarkdownRenderer: ({ content }: { content: string }) => content }))
vi.mock('../../../src/renderer/utils/people-navigation', () => ({ openPersonModelSettings: vi.fn() }))
import { TeamTaskOverview } from '../../../src/renderer/components/team/TeamTaskOverview'
import type { TaskOverview } from '../../../src/renderer/components/team/detail/TaskBody'
import type { TaskOutput } from '../../../src/renderer/components/team/workbench/task-record'
import type { TaskActivityData } from '../../../src/renderer/components/team/workbench/useTaskActivity'

const subtask = (id: string, status: BlackboardTask['status']) => ({ id, title: `task ${id}`, status, assigneeAppId: 'a', createdByAppId: 'lead', createdAt: 1, updatedAt: 2 } as BlackboardTask)
const output = (name: string): TaskOutput => ({ entry: { name, path: `/out/${name}`, ref: name, epochId: 'e' }, at: null })

function render({ tasks, outputs = [], status = 'ready', finished = true, task = {}, roster = [], open = {}, finals = new Map(), decisions = [], onTalkTo = vi.fn(), members = [], stateKey }: {
  tasks: BlackboardTask[]; outputs?: TaskOutput[]; status?: 'loading' | 'ready' | 'failed'; finished?: boolean; task?: Partial<TeamConversation>; roster?: unknown[]; open?: Record<string, boolean>
  finals?: Map<string, string>; decisions?: TeamPendingEscalation[]; onTalkTo?: (appId: string) => void
  members?: TaskOverview['progress']['members']; stateKey?: TaskOverview['stateKey']
}) {
  const data = {
    tasks, activities: [], pending: decisions, participants: [], busy: [], loaded: true, failed: false, retry: vi.fn(),
    reports: { reports: [], finals, unavailable: [], loading: false },
    artifacts: { status, list: outputs.map(row => row.entry), openEntry: vi.fn(), has: () => false, open: vi.fn() },
  } as unknown as TaskActivityData
  const counts = { done: 0, in_progress: 0, blocked: 0, pending: 0, rejected: 0 }
  for (const row of tasks) counts[row.status]++
  const overview: TaskOverview = {
    progress: { members, counts, total: tasks.length, finished },
    stateKey: stateKey ?? (finished ? 'done' : 'running'),
    lastActs: new Map(),
    outputs,
  }
  return renderToStaticMarkup(createElement(TeamTaskOverview, {
    detail: { team: { id: 't', name: 'Team', leadAppId: 'lead' }, roster, members: roster } as unknown as TeamDetail,
    task: { epochId: 'e', label: 'Work', startedAt: 1, kind: 'run', ...task } as TeamConversation,
    taskSpaceId: 's', data, overview, open, setOpen: vi.fn(),
    onTalkTo, onOpenExchange: vi.fn(), onGo: vi.fn(),
  }))
}

describe('team task overview', () => {
  it('heads the page with the task, the team as its context', () => {
    const html = render({ tasks: [] })
    expect(html.indexOf('Team')).toBeLessThan(html.indexOf('<h2'))
    expect(html).toMatch(/<h2[^>]*>Work<\/h2>/)
  })
  it('keeps the outputs after the subtasks, running or finished', () => {
    for (const finished of [true, false]) {
      const html = render({ tasks: [subtask('1', 'done')], outputs: [output('report.md')], finished })
      expect(html.indexOf('aria-label="Outputs"')).toBeGreaterThan(html.indexOf('aria-label="Subtasks"'))
    }
  })
  it.each([false, true])('links to a single answer outside the task (finished: %s)', finished => {
    const decision = { entryId: 'q1', appId: 'a', memberName: 'Ann', question: 'Which region?', epochId: 'e', entry: { ts: 1 } } as unknown as TeamPendingEscalation
    const html = render({ tasks: [subtask('1', 'in_progress')], finished, decisions: [decision] })
    expect(html).toContain('Which region?')
    expect(html).toContain('Reply in conversation')
    expect(html).not.toContain('>Reply</button>')
    expect(html).not.toContain('data-escalation')
  })
  it('keeps the team scene on every task, worked on or not, IM chats included', () => {
    expect(render({ tasks: [subtask('1', 'in_progress')], finished: false, roster: [{ appId: 'a', memberName: 'Ann' }] })).toContain('aria-label="Team scene"')
    expect(render({ tasks: [], task: { kind: 'native' } })).toContain('aria-label="Team scene"')
    expect(render({ tasks: [], task: { kind: 'im' } })).toContain('aria-label="Team scene"')
    expect(render({ tasks: [subtask('1', 'done')], task: { kind: 'im' } })).toContain('aria-label="Team scene"')
  })
  it('drops the brief when a finished task has nothing beyond its status line', () => {
    const html = render({ tasks: [subtask('1', 'done'), subtask('2', 'done')] })
    expect(html).not.toContain('data-tone')
    expect(html).not.toContain('aria-label="Outputs"')
    expect(render({ tasks: [subtask('1', 'done')], task: { finishedAt: 5, summary: 'Shipped' } })).toContain('>Shipped</p>')
  })
  it('signs the closing summary with the lead, and only that', () => {
    const roster = [{ appId: 'lead', memberName: 'Lin', isLead: true }]
    const brief = (html: string) => html.match(/<section data-tone.*?<\/section>/)?.[0] ?? ''
    const summary = brief(render({ tasks: [subtask('1', 'done')], task: { finishedAt: 5, summary: 'Shipped' }, roster }))
    expect(summary).toContain('data-avatar="Lin"')
    expect(summary).toContain('Lin’s summary')
    const tally = brief(render({ tasks: [subtask('1', 'done'), subtask('2', 'rejected')], roster }))
    expect(tally).toContain('Result')
    expect(tally).not.toContain('data-avatar')
  })
  it('uses the lead’s last reply only for explicitly closed work', () => {
    const roster = [{ appId: 'lead', memberName: 'Lin', isLead: true }]
    const finals = new Map([['lead', '## Done\n**All** shipped'], ['a', 'not the lead']])
    const task = { finishedAt: 5 }
    const idle = render({ tasks: [], roster, finals, finished: false, stateKey: 'idle' })
    expect(idle).not.toContain('Work process')
    expect(idle).not.toContain('Lin’s summary')
    expect(render({ tasks: [subtask('1', 'done')], roster, finals })).not.toContain('Lin’s summary')
    const html = render({ task, tasks: [subtask('1', 'done')], roster, finals })
    expect(html).toContain('Lin’s summary')
    expect(html).toContain('>All shipped</p>')
    expect(html).not.toContain('not the lead')
    const sections = render({ task, tasks: [subtask('1', 'done')], roster, finals: new Map([['lead', 'Shipped the pricing table.\n\n## Pricing\nx\n\n## Advice\ny']]) })
    expect(sections).toContain('In this summary')
    expect(sections).toContain('<li class="truncate">Pricing</li><li class="truncate">Advice…</li>')
    expect(render({ task, tasks: [subtask('1', 'done')], roster, finals: new Map([['lead', 'Got it, thanks']]) })).not.toContain('data-tone')
  })
  it('gives work a person ended no result, neither an old closing summary nor the lead\'s last reply', () => {
    const roster = [{ appId: 'lead', memberName: 'Lin', isLead: true }]
    const finals = new Map([['lead', 'Halfway through the pricing table, still checking two vendors.']])
    const ended = { finishedAt: 5, endedManually: true }
    for (const task of [ended, { ...ended, summary: 'Shipped' }]) {
      const html = render({ tasks: [subtask('1', 'done'), subtask('2', 'in_progress')], roster, finals, task })
      expect(html).not.toContain('Lin’s summary')
      expect(html).not.toContain('Halfway through')
      expect(html).not.toContain('>Shipped</p>')
    }
  })
  it('tints a running brief by whether anything needs attention', () => {
    expect(render({ tasks: [subtask('1', 'in_progress')], finished: false })).toContain('data-tone="calm"')
    const failed = render({ tasks: [subtask('1', 'blocked')], finished: false })
    expect(failed).toContain('data-attention=""')
    expect(failed).not.toContain('data-tone="calm"')
  })
  it('reads a note as one plain line, its markdown marks and list bullets gone', async () => {
    const { plainLine } = await import('../../../src/renderer/components/team/detail/AttentionCard')
    expect(plainLine('**v1.4 撰写被阻塞**\n\n**已完成的进展**:\n- ✅ R2 `done`')).toBe('v1.4 撰写被阻塞 已完成的进展: ✅ R2 done')
  })
  it('lays trouble out as a table line: the face and name leading to their work, its state, and what it says', () => {
    const brief = render({ tasks: [subtask('1', 'blocked')], finished: false, roster: [{ appId: 'a', memberName: 'Ann' }] }).match(/<section[^>]*data-attention="".*?<\/section>/)?.[0] ?? ''
    expect(brief).toMatch(/<div role="row" data-link-app="a" class="attention-row"><span role="cell" class="attention-member"><button[^>]*><span data-avatar="Ann"><\/span><b[^>]*>Ann<\/b><\/button><\/span>/)
    expect(brief).toMatch(/<span role="cell" class="attention-state"><span[^>]*>Errored<\/span><\/span>/)
    expect(brief).toMatch(/<span[^>]*class="min-w-0 truncate">task 1<\/span>/)
  })
  it('offers team dismissal for an identified failure, never for blocked work or a read-only task', () => {
    const input = { tasks: [subtask('1', 'blocked')], finished: false, roster: [{ appId: 'a', memberName: 'Ann' }] }
    const members = [{ appId: 'a', state: 'failed' as const, timedOut: true, activityId: 'timed-out' }]
    const writable = render({ ...input, members })
    expect(writable).toContain('>Ignore</button>')
    expect(writable).toContain('whole team')
    expect(render(input)).not.toContain('>Ignore</button>')
    const remote = render({ ...input, members, roster: [{ appId: 'a', memberName: 'Ann', sameMachine: false }] })
    expect(remote).not.toContain('>Ignore</button>')
    expect(render({ ...input, members, task: { kind: 'im', readonly: true } })).not.toContain('>Ignore</button>')
  })
  it('says in words who has to act on each line, with no column heads', () => {
    const roster = [{ appId: 'lead', memberName: 'Lin', isLead: true }, { appId: 'a', memberName: 'Ann' }]
    const cell = (html: string) => html.match(/class="attention-on[^"]*">([^<]*)</)?.[1]
    const running = render({ tasks: [subtask('1', 'blocked')], finished: false, roster })
    expect(running).not.toContain('columnheader')
    expect(cell(running)).toBe('Needs Lin to handle it')
    // A timeout is not retried: once the task has stopped, only the user can set it going again.
    const timedOut = [{ appId: 'a', state: 'failed' as const, timedOut: true }]
    const stopped = render({ tasks: [], finished: false, roster, members: timedOut, stateKey: 'idle' })
    expect(cell(stopped)).toBe('Needs you to handle it')
    expect(stopped).toContain('It didn’t finish in time')
    expect(cell(render({ tasks: [], finished: false, roster, members: timedOut }))).toBe('Needs Lin to handle it')
  })
  it('lays the subtasks out as the same timeline the team page shows', () => {
    const html = render({ tasks: [subtask('1', 'done'), subtask('2', 'in_progress')], finished: false, roster: [{ appId: 'a', memberName: 'Ann' }] })
    expect(html).toMatch(/Work process<span[^>]*>Subtasks 1\/2<\/span>/)
    expect(html).toContain('<ol class="pl-3 [container-type:inline-size]">')
    expect(html).toContain('View Ann’s work')
  })
  it('keeps unknown outputs from reading as none', () => {
    expect(render({ tasks: [subtask('1', 'done')], status: 'loading' })).toContain('Loading outputs…')
    expect(render({ tasks: [subtask('1', 'done')], status: 'failed' })).toContain('Could not load outputs.')
  })
})
