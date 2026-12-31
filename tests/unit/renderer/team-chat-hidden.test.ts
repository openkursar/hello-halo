import { describe, expect, it } from 'vitest'
import { teamOrganization } from '../../../src/renderer/stores/team-chat-hidden.store'
import { teamTaskHoverCard } from '../../../src/renderer/components/chat/conversation-row-format'

const t = (text: string, options?: Record<string, unknown>) => options ? text.replace(/\{\{(\w+)\}\}/g, (_, key) => String(options[key])) : text

describe('team organization', () => {
  it('keeps exact references for old hidden and pinned tasks without mixing people or teams', () => {
    const first = { kind: 'team' as const, teamId: 'one', epochId: 'old:1' }
    const second = { ...first, teamId: 'two' }
    expect(teamOrganization({
      'team:one:old:1': { ref: first, pinned: false, hidden: true },
      'team:two:old:1': { ref: second, pinned: true, hidden: false },
      'app-chat:one': { ref: { kind: 'app', appId: 'one', conversationId: 'app-chat:one' }, pinned: true, hidden: false },
    })).toEqual({ pins: ['team:two:old:1'], hidden: { 'team:one:old:1': first }, refs: [first, second] })
  })
})

describe('team task hover card', () => {
  const task: any = { teamName: 'Crew', label: 'Plan', lastActivityAt: Date.now() }
  it('shows provenance only for tasks others started', () => {
    expect(teamTaskHoverCard(task, t)).toMatchObject({ label: 'Plan', note: undefined })
    expect(teamTaskHoverCard({ ...task, startedBy: 'Ann' }, t).note).toBe('Started by Ann')
  })
  it('falls back to the new-task label', () => {
    expect(teamTaskHoverCard({ ...task, label: '' }, t).label).toBe('New task')
  })
})
