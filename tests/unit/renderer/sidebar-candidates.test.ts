import { describe, expect, it, vi } from 'vitest'
import { publishSidebarCandidates, useSidebarCandidatesStore } from '../../../src/renderer/stores/sidebar-candidates.store'
import { buildSidebarCandidates } from '../../../src/renderer/hooks/useSidebarCandidates'
import { EMPTY_CATEGORIES } from '../../../src/renderer/stores/conversation-categories.store'
import type { NativeTeamTask } from '../../../src/renderer/hooks/useTeamConversationRows'

vi.mock('../../../src/renderer/stores/chat.store', () => ({}))
vi.mock('../../../src/renderer/hooks/useAppChatConversationRows', () => ({}))
vi.mock('../../../src/renderer/hooks/useTeamConversationRows', () => ({}))
vi.mock('../../../src/renderer/i18n', () => ({}))

function task(epochId: string): NativeTeamTask {
  return {
    spaceId: 'here', teamId: 'crew', epochId, label: epochId, teamName: 'Team', kind: 'native',
    startedAt: 1, lastActivityAt: 2, readonly: false,
  }
}

describe('sidebar snapshot', () => {
  it('keeps only source or independently referenced tasks, never a transient navigation lookup', () => {
    const items = buildSidebarCandidates([], [{
      id: 'app-chat:one', appId: 'one', appSpaceId: 'here', digitalHumanName: 'Ada', isDefault: true,
      displayName: 'Ada', customName: 'New name', title: 'Old name', updatedAt: 42, messageCount: 1,
      starred: true, uninstalled: true,
    }], {
      tasks: [task('1'), task('2'), task('3'), task('4'), task('5'), task('2'), {
        ...task('6'), elsewhere: [{ appId: 'b', appName: 'B', spaceId: 'away' }],
      }],
      pageKeys: new Set(['team:crew:1', 'team:crew:6']),
      pins: ['team:crew:2'], hidden: { 'team:crew:3': { kind: 'team', teamId: 'crew', epochId: '3' } },
    }, {
      ...EMPTY_CATEGORIES,
      groups: [{ id: 'group', name: 'Launch' }],
      byRow: {
        'team:crew:4': { categoryId: 'group', ref: { kind: 'team', teamId: 'crew', epochId: '4' } },
        'team:crew:5': { categoryId: 'gone', ref: { kind: 'team', teamId: 'crew', epochId: '5' } },
      },
    }, text => text)
    expect(items).toMatchObject([
      { appId: 'one', title: 'New name', source: 'Ada', uninstalled: true, lastActivityAt: 42 },
      { epochId: '1' }, { epochId: '2', pinned: true, lastActivityAt: 2 }, { epochId: '3', hidden: true },
      { epochId: '4', categoryName: 'Launch', lastActivityAt: 2 }, { epochId: '6', targetSpaceId: 'away' },
    ])
  })

  it('releases workspace snapshots without a late cleanup invalidating a newer publisher or its cursor', () => {
    const old = publishSidebarCandidates('a', [])
    const away = publishSidebarCandidates('b', [])
    const more = vi.fn()
    const current = publishSidebarCandidates('a', [], more)
    old()
    useSidebarCandidatesStore.getState().get('a')?.more?.()
    expect(more).toHaveBeenCalledOnce()
    current()
    expect([...useSidebarCandidatesStore.getState().keys()]).toEqual(['b'])
    away()
    expect(useSidebarCandidatesStore.getState().size).toBe(0)
  })
})
