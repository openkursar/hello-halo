/**
 * The command palette's quick-jump conversations come from the current space
 * only, so each row names that space rather than implying a wider scope.
 * Digital humans follow the rule every person list shares.
 */

import { describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  chat: {
    currentSpaceId: 'space-a',
    spaceStates: new Map([['space-a', { conversations: [{ id: 'c1', title: 'Plan', updatedAt: '2026-11-01' }] }]])
  },
  apps: [] as Array<{ id: string; status: string; collaborationOnly?: true; spec: { type: string; name: string } }>
}))

vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useMemo: (fn: () => unknown) => fn()
}))
vi.mock('@/stores/chat.store', () => ({
  useChatStore: (select: (s: typeof state.chat) => unknown) => select(state.chat),
  usePulseItems: () => [
    { conversationId: 'p1', title: 'Pulse', spaceId: 'space-b', updatedAt: '2026-11-02' },
    { conversationId: 'c1', title: 'Plan', spaceId: 'space-a', updatedAt: '2026-11-01' },
    { conversationId: 'app-chat:own', appId: 'own', title: '', spaceId: '', updatedAt: '2026-11-01' },
  ]
}))
vi.mock('@/stores/apps.store', () => ({ useAppsStore: (select: (s: { apps: typeof state.apps }) => unknown) => select({ apps: state.apps }) }))
vi.mock('@/stores/tlon.store', () => ({ useTlonStore: (select: (s: { kbs: [] }) => unknown) => select({ kbs: [] }) }))
vi.mock('@/stores/space.store', () => ({
  useSpaceNameResolver: () => (id: string) => id === 'space-a' ? 'Workspace A' : 'Workspace B'
}))
vi.mock('@/i18n', () => ({ useTranslation: () => ({ t: (text: string) => text }) }))
vi.mock('@/utils/people-model', () => import('../../../src/renderer/utils/people-model'))

import { matchQuickJumps, useQuickJumpCandidates } from '../../../src/renderer/components/search/useQuickJumpCandidates'
import type { SidebarSnapshot } from '../../../src/renderer/stores/sidebar-candidates.store'

describe('useQuickJumpCandidates', () => {
  it('labels each conversation with the space it comes from', () => {
    const items = useQuickJumpCandidates()
    expect(items.find(item => item.type === 'conv')).toMatchObject({ spaceId: 'space-a', meta: 'Workspace A' })
    expect(items.find(item => item.type === 'task')).toMatchObject({ spaceId: 'space-b', meta: 'Workspace B' })
  })

  it('offers digital humans as every person list does, never a member built for one temporary collaboration', () => {
    const app = (id: string, extra: Partial<(typeof state.apps)[number]> = {}) => ({ id, status: 'active', spec: { type: 'automation', name: id }, ...extra })
    state.apps = [
      app('own'),
      app('removed', { status: 'uninstalled' }),
      app('throwaway', { collaborationOnly: true }),
      app('notes', { spec: { type: 'skill', name: 'notes' } }),
    ]
    const agents = useQuickJumpCandidates().flatMap(item => item.type === 'agent' ? [item.appId] : [])
    expect(agents).toEqual(['own', 'removed'])
  })

  it('matches active workspace titles, sources and categories once per target, separate from the person', () => {
    state.apps = [{ id: 'own', status: 'active', spec: { type: 'automation', name: 'Reviewer' } }]
    const base = { pinned: true, hidden: false, categoryName: 'January release' }
    const snapshot: SidebarSnapshot = { spaceId: 'space-a', items: [
      { ...base, key: 'c1', title: 'Plan', source: 'Conversations' },
      { ...base, key: 'app-chat:own', title: 'Code changes', source: 'Reviewer', appId: 'own' },
      { ...base, key: 'app-chat:own:local:direct:2', title: 'Bug fixes', source: 'Reviewer', appId: 'own' },
      { ...base, key: 'team:crew:51', title: 'Recheck', source: 'Roadmap', teamId: 'crew', epochId: '51',
        targetSpaceId: 'space-b', hidden: true, pinned: false },
    ] }
    const items = useQuickJumpCandidates(snapshot)
    expect(matchQuickJumps(items, ' JANUARY ').map(hit => hit.target)).toEqual(['chat', 'app', 'app', 'team'])
    expect(matchQuickJumps(items, 'reviewer').map(hit => hit.target)).toEqual(['app', 'app', 'agent'])
    expect(matchQuickJumps(items, 'plan')).toHaveLength(1)
    expect(matchQuickJumps(items, 'Roadmap')).toMatchObject([{
      target: 'team', teamId: 'crew', epochId: '51', listSpaceId: 'space-a', spaceId: 'space-b', hidden: true,
    }])
    expect(matchQuickJumps(items, 'Pulse')).toMatchObject([{ target: 'chat', spaceId: 'space-b' }])
    expect(matchQuickJumps(useQuickJumpCandidates({ ...snapshot, spaceId: 'other' }), 'January')).toEqual([])
    expect(useQuickJumpCandidates(snapshot, 'recent').map(item => item.title)).toEqual(['Plan'])
  })
})
