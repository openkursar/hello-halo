import { describe, expect, it } from 'vitest'
import { teamTaskElsewhere, teamTaskHoverCard } from '../../../src/renderer/components/chat/conversation-row-format'

const t = (text: string, opts?: Record<string, unknown>) => text.replace(/\{\{(\w+)\}\}/g, (_, key) => String(opts?.[key] ?? ''))
const task = (patch: object = {}): any => ({ epochId: 'e', teamId: 'crew', spaceId: 'here', teamName: 'Crew', kind: 'native', label: 'Fix defects', readonly: false, startedAt: 1, lastActivityAt: 100, ...patch })
const names: Record<string, string> = { away: '王惠平分身' }

describe('a homepage team task handled in another workspace', () => {
  it('says nothing for a task of this workspace', () => {
    expect(teamTaskElsewhere(task(), t, id => names[id])).toBeUndefined()
  })

  it('names who took part and the workspace it opens in, keeping its usual status', () => {
    const elsewhere = teamTaskElsewhere(task({ elsewhere: [
      { appId: 'a', appName: '王惠平分身', spaceId: 'away' },
      { appId: 'b', appName: 'Other', spaceId: 'third' },
      { appId: 'c', appName: 'Helper', spaceId: 'away' },
    ] }), t, id => names[id])
    expect(elsewhere).toEqual({ where: '王惠平分身, Helper took part · in the 王惠平分身 workspace', hint: 'Opening it switches to that workspace' })
    const card = teamTaskHoverCard(task({ waitingForMe: true }), t, undefined, elsewhere)
    expect(card).toMatchObject({ elsewhere, status: 'waiting', label: 'Fix defects' })
  })

  it('still explains itself when the workspace name is unknown', () => {
    expect(teamTaskElsewhere(task({ elsewhere: [{ appId: 'a', appName: 'Avatar', spaceId: 'gone' }] }), t, () => undefined)?.where)
      .toBe('Avatar took part · in another workspace')
  })
})
