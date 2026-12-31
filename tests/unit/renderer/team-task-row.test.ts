import { describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { TeamConversation, TeamDetail } from '../../../src/shared/apps/team-types'

vi.mock('../../../src/renderer/i18n', () => ({
  useTranslation: () => ({ t: (text: string, vars?: Record<string, unknown>) => text.replace(/\{\{(\w+)\}\}/g, (_, key) => String(vars?.[key])), i18n: { language: 'en' } }),
}))
import { matchesSource, sourceLabel, TaskRow, taskTitle } from '../../../src/renderer/components/team/detail/task-ui'

const t = ((text: string) => text) as never
const detail = { team: { id: 't', name: 'Crew' }, roster: [], activities: [], pendingEscalations: [] } as unknown as TeamDetail
const task = (extra: Partial<TeamConversation> = {}) => ({
  epochId: 'e', teamId: 't', kind: 'chat', label: 'Plan launch', readonly: false, startedAt: 1, lastActivityAt: Date.now(), ...extra,
} as TeamConversation)
const row = (extra: Partial<TeamConversation>) => renderToStaticMarkup(createElement(TaskRow, { detail, task: task(extra), onOpen: vi.fn() }))
/** What the row shows, without the hover text that repeats it whole. */
const shown = (extra: Partial<TeamConversation>) => row(extra).replace(/ title="[^"]*"/g, '')

describe('task row', () => {
  it('keeps an explicit run title even when it matches the team name', () => {
    const run = task({ kind: 'run', label: 'Crew', summary: 'Shipped the brief' })
    expect(taskTitle(detail, { ...run, hasRunTitle: true }, t)).toBe('Crew')
    expect(taskTitle(detail, { ...run, hasRunTitle: false }, t)).toBe('Shipped the brief')
  })

  it('falls back to the label for older hosts when deciding whether a run is named', () => {
    const first = taskTitle(detail, task({ kind: 'run', label: 'Crew', startedAt: new Date(2026, 10, 16, 9, 0).getTime() }), t)
    const second = taskTitle(detail, task({ kind: 'run', label: 'Crew', startedAt: new Date(2026, 10, 17, 22, 0).getTime() }), t)
    expect(first).toMatch(/^Work toward the team goal · .+/)
    expect(first).not.toBe(second)
    expect(taskTitle(detail, task({ kind: 'run', label: 'Crew', summary: 'Shipped the brief' }), t)).toBe('Shipped the brief')
    expect(taskTitle(detail, task({ kind: 'run', label: 'Weekly report' }), t)).toBe('Weekly report')
  })

  it('counts neither subtasks nor outputs, and leaves the finished state to the dot', () => {
    const html = shown({ completed: true, artifactCount: 3, subtasks: { done: 2, open: 0 } })
    expect(html).not.toContain('outputs')
    expect(html).not.toContain('2/2')
    expect(shown({ active: true, subtasks: { done: 1, open: 1 } })).not.toContain('1/2')
    expect(html).toContain('<span class="sr-only">Completed · </span>')
    expect(html.match(/Completed/g)).toHaveLength(1)
  })

  it('gives the time a column of its own, so the line under the title stops short of it', () => {
    const html = shown({ summary: 'Shipped the brief', active: true })
    expect(html).toMatch(/Shipped the brief<\/span><\/span><span class="[^"]*min-w-\[4\.5rem\][^"]*tabular-nums[^"]*">just now<\/span><\/button>/)
  })

  it('shows the latest activity for this task without changing its sort time', () => {
    const now = Date.now()
    const checks = [
      { epochId: 'e', lastRunAt: now - 5 * 60_000 },
      { epochId: 'e', lastRunAt: null },
      { epochId: 'e', lastRunAt: now - 10 * 60_000 },
      { epochId: 'other', lastRunAt: now },
    ] as TeamDetail['checks']
    for (const [minutes, expected] of [[60, '5m ago'], [2, '2m ago']] as const) {
      const lastActivityAt = now - minutes * 60_000
      const item = task({ active: true, checkCount: 3, lastActivityAt })
      const html = renderToStaticMarkup(createElement(TaskRow, { detail: { ...detail, checks }, task: item, onOpen: vi.fn() }))
      expect(html).toContain(`>${expected}</span>`)
      expect(item.lastActivityAt).toBe(lastActivityAt)
    }
  })

  it('shows a summary as it reads, without its Markdown marks', () => {
    const html = shown({ active: true, summary: '**交付件** - 正文：`report.md`' })
    expect(html).toContain('交付件 - 正文：report.md')
    expect(html).not.toContain('**')
  })

  it('gives finished work no summary line, so finished rows read alike whether or not one was kept', () => {
    for (const task of [{ completed: true, summary: 'Shipped the brief' }, { finishedAt: 5, subtasks: { done: 2, open: 0 }, summary: 'Shipped the brief' }]) {
      const html = shown(task)
      expect(html).not.toContain('Shipped the brief<')
      expect(html).toContain('<span class="sr-only">Completed · </span>')
    }
  })

  it('shows the name as written, never splitting part of it off as a tag', () => {
    const html = shown({ label: '12月1日版本——数据导入校验' })
    expect(html).toMatch(/<span class="[^"]*font-medium[^"]*">12月1日版本——数据导入校验<\/span>/)
  })

  it('tells a failure by its dot alone, never in red words', () => {
    const html = shown({ failure: { appId: 'a', activityId: 'x' } })
    expect(html).toContain('bg-halo-error')
    expect(html).not.toContain('text-destructive')
  })

  it('tells a question for the person by its dot alone, its words grey like a failure', () => {
    const html = shown({ waitingForMe: true })
    expect(html).toContain('bg-halo-warning')
    expect(html).not.toContain('text-halo-warning')
  })

  it('leads with a check once done, a still blue dot while running and a dot otherwise', () => {
    expect(row({ completed: true })).toContain('data-done=""')
    expect(row({})).not.toContain('data-done')
    expect(row({ subtasks: { done: 2, open: 0 } })).not.toContain('data-done')
    const running = row({ active: true })
    expect(running).toContain('bg-primary')
    expect(running).not.toContain('animate-')
    const idle = row({ lastActivityAt: 1 })
    expect(idle).not.toContain('bg-primary')
    expect(idle).not.toContain('<svg')
  })

  it('keeps open assignments idle unless someone is waiting for a decision', () => {
    const idle = row({ subtasks: { done: 1, open: 2 } })
    expect(idle).toContain('Idle')
    expect(idle).not.toContain('Stopped partway')
    const waiting = row({ waitingMemberAppIds: ['a'] })
    expect(waiting).toMatch(/waiting for a confirmation|Waiting for someone/)
    expect(waiting).not.toContain('data-done')
  })

  it('tells work a person ended apart from finished work, and names who ended it', () => {
    const unknown = row({ completed: true, endedManually: true, summary: 'Half a draft' })
    expect(unknown).toContain('Ended manually')
    expect(unknown).not.toContain('Half a draft')
    expect(unknown).not.toContain('text-halo-success')
    expect(row({ completed: true, endedManually: true, endedByMe: true })).toContain('Ended by me')
    expect(row({ completed: true, endedManually: true, endedBy: 'Zhang' })).toContain('Ended by Zhang')
  })

  it('does not repeat a summary that already titles the row', () => {
    const html = shown({ kind: 'run', label: 'Crew', completed: true, summary: 'Shipped the brief' })
    expect(html.match(/Shipped the brief/g)).toHaveLength(1)
    expect(html).not.toContain('Run manually')
  })

  it('labels and filters only scheduled runs as scheduled tasks', () => {
    const runs = (['schedule', 'manual', 'http', 'event', undefined] as const).map(triggerType => task({ kind: 'run', triggerType }))
    expect(runs.filter(run => matchesSource(run, 'scheduled'))).toEqual([runs[0]])
    expect(runs.every(run => matchesSource(run, 'all'))).toBe(true)
    expect(sourceLabel('scheduled', t)).toBe('Scheduled task')
    expect(row(runs[0])).toContain(sourceLabel('scheduled', t))
  })
})
