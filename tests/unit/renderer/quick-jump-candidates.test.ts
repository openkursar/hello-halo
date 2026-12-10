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
  usePulseItems: () => [{ conversationId: 'p1', title: 'Pulse', spaceId: 'space-b', updatedAt: '2026-11-02' }]
}))
vi.mock('@/stores/apps.store', () => ({ useAppsStore: (select: (s: { apps: typeof state.apps }) => unknown) => select({ apps: state.apps }) }))
vi.mock('@/stores/tlon.store', () => ({ useTlonStore: (select: (s: { kbs: [] }) => unknown) => select({ kbs: [] }) }))
vi.mock('@/stores/space.store', () => ({
  useSpaceNameResolver: () => (id: string) => id === 'space-a' ? 'Workspace A' : 'Workspace B'
}))
vi.mock('@/i18n', () => ({ useTranslation: () => ({ t: (text: string) => text }) }))
vi.mock('@/utils/people-model', () => import('../../../src/renderer/utils/people-model'))

import { useQuickJumpCandidates } from '../../../src/renderer/components/search/useQuickJumpCandidates'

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
    const agents = useQuickJumpCandidates().filter(item => item.type === 'agent').map(item => item.appId)
    expect(agents).toEqual(['own', 'removed'])
  })
})
