import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { TeamActivity, TeamDetail } from '../../../src/shared/apps/team-types'
import { TaskActivityTimeline } from '../../../src/renderer/components/team/workbench/TaskActivityTimeline'
import { taskReportMessages } from '../../../src/renderer/components/team/workbench/model'
import { TaskConversation } from '../../../src/renderer/components/team/workbench/TaskConversation'
import { MemberRail } from '../../../src/renderer/components/team/workbench/MemberRail'
import { formatTeamReceipt, formatTeamTimeoutNotice, formatTeamTurnTimeout } from '../../../src/renderer/utils/team-turn-timeout'

vi.mock('../../../src/renderer/i18n', () => ({ useTranslation: () => ({ t }) }))
vi.mock('../../../src/renderer/components/chat/MarkdownRenderer', () => ({ MarkdownRenderer: ({ content }: { content: string }) => content }))
vi.mock('../../../src/renderer/components/chat/MessageRow', () => ({ MessageRow: () => null }))
vi.mock('../../../src/renderer/components/chat/InjectionAnnotation', () => ({ InjectionAnnotation: () => null }))
vi.mock('../../../src/renderer/components/apps/EscalationCard', () => ({ EscalationCard: () => null }))

const t = (text: string, values?: Record<string, unknown>) => text.replace(/\{\{(\w+)\}\}/g, (_, key) => String(values?.[key]))
const receipt: TeamActivity = {
  id: 'notice', teamId: 'team', epochId: 'task', kind: 'reply', status: 'timeout', actorAppId: 'worker', targetAppId: 'lead',
  subject: 'Timed out', body: null, refId: null, correlationId: null, createdAt: 1,
}
const memberName = (id: string) => id === 'worker' ? 'Scout' : 'Lead'

describe('a reply that did not arrive in time', () => {
  it('attributes a confirmed turn limit to the member, not the sender waiting for a reply', () => {
    expect(formatTeamReceipt(t, { ...receipt, teamTurnTimeoutMs: 5 * 60_000 }, memberName))
      .toBe('Scout reached the 5-minute time limit and stopped work for this turn.')
  })

  it.each([[1, 1], [89_999, 1], [90_000, 2], [197_000, 3]])('shows %s ms as %s whole minutes for both the member limit and the remote wait', (duration, minutes) => {
    expect(formatTeamTurnTimeout(t, 'Scout', duration)).toContain(`the ${minutes}-minute time limit`)
    const notice = formatTeamTimeoutNotice(t, { id: 'wait', role: 'system', source: 'team-message', content: '', timestamp: new Date(0).toISOString(),
      metadata: { teamTriggerKind: 'member_stopped', fromMemberName: null, teamTurnReceiptWaits: [{ memberName: 'Scout', receiptWaitMs: duration }] } })
    expect(notice).toBe(`No reply arrived from Scout within ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}. They may still be working.`)
  })

  it.each([undefined, 0, -1, NaN, Infinity])('does not claim the member stopped for an unconfirmed receipt (%s)', duration => {
    expect(formatTeamReceipt(t, { ...receipt, teamTurnTimeoutMs: duration }, memberName)).toBe('The wait for a reply timed out.')
    expect(formatTeamTurnTimeout(t, 'Scout', duration)).toBe('Scout reached the time limit and stopped work for this turn.')
  })

  it('uses the same evidence in the task conversation and activity drawer without leaking raw receipt text', () => {
    const detail = { roster: [{ appId: 'worker', memberName: 'Scout' }, { appId: 'lead', memberName: 'Lead' }] } as TeamDetail
    const activities = [{ ...receipt, teamTurnTimeoutMs: 720_000 }, { ...receipt, id: 'old' }]
    for (const html of [
      renderToStaticMarkup(createElement(TaskConversation, { messages: [], activities, detail, showEmpty: false, appId: 'lead', epochId: 'task', onActivity: vi.fn() })),
      renderToStaticMarkup(createElement(TaskActivityTimeline, { messages: [], activities, detail, openArtifact: vi.fn() })),
    ]) {
      expect(html).toContain('Scout reached the 12-minute time limit and stopped work for this turn.')
      expect(html).toContain('The wait for a reply timed out.')
      expect(html).not.toMatch(/>Timed out<|Lead reached|Settings/)
    }
  })

  it.each(['ok', 'error'] as const)('shows the wait separately from a late %s reply with the same correlation', status => {
    const detail = { roster: [{ appId: 'worker', memberName: 'Scout' }, { appId: 'lead', memberName: 'Lead' }] } as TeamDetail
    const wait = { ...receipt, correlationId: 'request' }
    const subject = status === 'ok' ? 'The report is ready' : 'The model rejected the request'
    const activities = [wait, { ...wait, id: 'final-reply', createdAt: 2, subject, status }]
    for (const html of [
      renderToStaticMarkup(createElement(TaskConversation, { messages: [], activities, detail, showEmpty: false, appId: 'lead', epochId: 'task', onActivity: vi.fn() })),
      renderToStaticMarkup(createElement(TaskActivityTimeline, { messages: [], activities, detail, openArtifact: vi.fn() })),
    ]) {
      expect(html).toContain('The wait for a reply timed out.')
      expect(html).toContain(subject)
      expect(html).not.toMatch(/reached the|not delivered|assign the work to another member/i)
      if (status === 'ok') expect(html).not.toContain('Failed')
    }
  })

  it('does not call a late owner timeout a second wait, and never recognizes one by its English subject', () => {
    const detail = { roster: [{ appId: 'worker', memberName: 'Scout' }, { appId: 'lead', memberName: 'Lead' }] } as TeamDetail
    const wait = { ...receipt, correlationId: 'request', subject: 'The owner reported a timeout.' }
    const final = { ...wait, id: `owner-receipt:${'a'.repeat(64)}`, createdAt: 2 }
    const activities = [wait, final]
    for (const html of [
      renderToStaticMarkup(createElement(TaskConversation, { messages: [], activities, detail, showEmpty: false, appId: 'lead', epochId: 'task', onActivity: vi.fn() })),
      renderToStaticMarkup(createElement(TaskActivityTimeline, { messages: [], activities, detail, openArtifact: vi.fn() })),
    ]) {
      expect(html.match(/The wait for a reply timed out\./g)).toHaveLength(1)
      expect(html).toContain('>Timed out<')
      expect(html).not.toMatch(/reported a timeout|reached the|not delivered/i)
    }
    expect(formatTeamReceipt(t, { ...final, id: 'owner-receipt:notes' }, memberName)).toBe('The wait for a reply timed out.')
  })

  it.each([['ok', 'Reply received'], ['error', 'Failed'], ['escalation', 'Decision requested'], ['undelivered', 'Not delivered']] as const)('localizes the owner’s %s receipt without treating it as model text or task completion', (status, label) => {
    const detail = { roster: [{ appId: 'worker', memberName: 'Scout' }, { appId: 'lead', memberName: 'Lead' }] } as TeamDetail
    const activities = [{ ...receipt, id: `owner-receipt:${'a'.repeat(64)}`, status, subject: 'Raw owner status' }]
    for (const html of [
      renderToStaticMarkup(createElement(TaskConversation, { messages: [], activities, detail, showEmpty: false, appId: 'lead', epochId: 'task', onActivity: vi.fn() })),
      renderToStaticMarkup(createElement(TaskActivityTimeline, { messages: [], activities, detail, openArtifact: vi.fn() })),
    ]) {
      expect(html).not.toMatch(/Raw owner status|Completed|reached the time limit/)
      if (status === 'undelivered') expect(html).toMatch(/Not delivered|did not receive this message/)
      else expect(html).toContain(label)
    }
  })

  it.each(['Partial notes', ''])('distinguishes internal timeouts, unknown interruptions and real failures in the activity drawer (%s)', content => {
    const detail = { roster: [{ appId: 'worker', memberName: 'Scout' }] } as TeamDetail
    const show = (error?: string, teamTurnTimeoutMs?: number) => renderToStaticMarkup(createElement(TaskActivityTimeline, {
      messages: taskReportMessages([{ id: 'msg', timestamp: new Date(0).toISOString(), role: 'assistant', content, error, metadata: { teamTurnTimeoutMs } }])
        .map(message => ({ appId: 'worker', message })),
      activities: [], detail, openArtifact: vi.fn(),
    }))
    const timeout = show('This team member reached the time limit for one turn.', 720_000)
    expect(show(undefined, 720_000)).toBe(timeout)
    expect(timeout).toContain('Scout reached the 12-minute time limit and stopped work for this turn.')
    expect(timeout).not.toMatch(/This team member reached|Failed|role="alert"|Adjust turn time limit/)
    const interrupted = show('Chat session ended before the reply completed.')
    expect(interrupted).toContain('This reply was interrupted.')
    expect(interrupted).not.toMatch(/Chat session ended|Failed|role="alert"|time limit/)
    const failure = show('Upstream request timed out')
    expect(failure).toContain('role="alert"')
    expect(failure).toContain('Failed')
    expect(failure).toContain('Upstream request timed out')
    if (content) for (const html of [timeout, interrupted, failure]) expect(html).toContain(content)
  })

  it('keeps remote reachability and the member’s confirmed time limit visible together in the roster', () => {
    const detail = { roster: [{ appId: 'worker', memberName: 'Scout', status: 'idle', presence: 'offline', sameMachine: false, lastTurnTimeout: { timeoutMs: 720_000 } }] } as TeamDetail
    const html = renderToStaticMarkup(createElement(MemberRail, { detail, showSummary: false, onMember: vi.fn(), onDetails: vi.fn(), onTask: vi.fn() }))
    expect(html).toContain('Offline')
    expect(html).toContain('Scout reached the 12-minute time limit and stopped work for this turn.')
    expect(html).not.toMatch(/Settings|Adjust turn time limit/)
  })

  it('does not relabel a normal message or a real failure', () => {
    expect(formatTeamReceipt(t, { ...receipt, kind: 'message', teamTurnTimeoutMs: 300_000 }, memberName)).toBeUndefined()
    expect(formatTeamReceipt(t, { ...receipt, status: 'error', teamTurnTimeoutMs: 300_000 }, memberName)).toBeUndefined()
  })
})
