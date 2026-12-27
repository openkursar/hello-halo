import { beforeEach, describe, expect, it, vi } from 'vitest'
import { openQuickJumpConversation } from '../../../src/renderer/components/search/quick-jump-navigation'

const actions = vi.hoisted(() => ({
  chat: vi.fn(), app: vi.fn(), team: vi.fn(), person: vi.fn(), reveal: vi.fn(), restore: vi.fn(),
}))
vi.mock('../../../src/renderer/utils/conversation-navigation', () => ({ navigateToAppChat: actions.app, navigateToConversation: actions.chat }))
vi.mock('../../../src/renderer/utils/team-conversation-navigation', () => ({ openTeamConversation: actions.team }))
vi.mock('../../../src/renderer/utils/people-navigation', () => ({ openPersonActivity: actions.person }))
vi.mock('../../../src/renderer/stores/conversation-categories.store', () => ({ requestCategoryReveal: actions.reveal }))
vi.mock('../../../src/renderer/stores/team-chat-hidden.store', () => ({ useTeamChatHiddenStore: { getState: () => actions } }))

const base = { title: 'Review', meta: 'Ship', key: 'hit', spaceId: 'work', searchTerms: ['Review'] }
const team = {
  ...base, target: 'team', type: 'task', teamId: 'crew', epochId: '51', teamName: 'Crew',
  rowKey: 'team:crew:51', listSpaceId: 'home', hidden: true,
} as const

beforeEach(() => { vi.clearAllMocks() })

describe('quick jump conversation navigation', () => {
  it('reveals a hidden result where it opens, restoring the originating list only after successful navigation', () => {
    actions.team.mockReturnValueOnce(false).mockReturnValueOnce(true)
    expect(openQuickJumpConversation(team)).toBe(false)
    expect(actions.restore).not.toHaveBeenCalled()
    expect(actions.reveal).not.toHaveBeenCalled()
    expect(openQuickJumpConversation(team)).toBe(true)
    expect(actions.team).toHaveBeenCalledWith('work', { teamId: 'crew', epochId: '51', teamName: 'Crew', label: 'Review' })
    expect(actions.restore).toHaveBeenCalledWith('home', 'team:crew:51')
    expect(actions.reveal).toHaveBeenCalledWith('work', 'team:crew:51')
    expect(actions.chat).not.toHaveBeenCalled()
  })

  it('opens an exact personal chat, routes removed apps to their own page, and re-reveals repeated regular picks', () => {
    const app = { ...base, type: 'conv', target: 'app', appId: 'a', conversationId: 'app-chat:a:local:direct:2' } as const
    openQuickJumpConversation(app)
    expect(actions.app).toHaveBeenCalledWith('work', 'a', app.conversationId)
    expect(actions.reveal).toHaveBeenCalledWith('work', app.conversationId)
    openQuickJumpConversation({ ...app, uninstalled: true })
    expect(actions.person).toHaveBeenCalledWith('a')
    expect(actions.app).toHaveBeenCalledOnce()
    expect(actions.reveal).toHaveBeenCalledOnce()
    for (let i = 0; i < 2; i++) openQuickJumpConversation({ ...base, type: 'conv', target: 'chat', conversationId: 'c' })
    expect(actions.chat).toHaveBeenCalledWith('work', 'c')
    expect(actions.reveal.mock.calls.slice(1)).toEqual([['work', 'c'], ['work', 'c']])
  })
})
