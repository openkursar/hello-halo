import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { TeamCollabBar, TeamCollabMemberView } from '../../../src/renderer/components/team/TeamCollabBar'

const member = { appId: 'reviewer', memberName: 'Ada', status: 'idle' }
const coordinator = { appId: 'system', memberName: 'Coordinator', isSystemCoordinator: true }
const view = {
  detail: { team: { id: 'team', ephemeral: true }, members: [coordinator, member], roster: [coordinator, member], tasks: [], findings: [] },
  conversations: [{ epochId: 'epoch', kind: 'collab' }],
}
vi.mock('../../../src/renderer/hooks/useCollabSummary', () => ({
  useCollabSummary: (id?: string) => id ? { teamId: 'team', epochId: id, members: [member] } : null,
}))
vi.mock('../../../src/renderer/stores/team.store', async () => ({
  TeamViewContext: (await import('react')).createContext(null),
  useTeamView: (select: (state: typeof view) => unknown) => select(view),
  useMemberPresence: () => ({ reachability: 'online', ownerName: null, isRemote: false }),
}))
vi.mock('../../../src/renderer/components/team/workbench/useTaskBoard', () => ({ useTaskBoard: () => ({ activities: [] }) }))
vi.mock('../../../src/renderer/hooks/useCanvasLifecycle', () => ({ useCanvasActions: () => ({}) }))
vi.mock('../../../src/renderer/i18n', () => ({ useTranslation: () => ({ t: (text: string) => text }) }))
vi.mock('../../../src/renderer/api', () => ({ api: {} }))
vi.mock('../../../src/renderer/components/apps/AutomationAvatar', () => ({ AutomationAvatar: () => null }))

const render = (conversationId?: string) => renderToStaticMarkup(createElement(TeamCollabBar, {
  conversationId, spaceId: 'space', onOpenMember: vi.fn(),
}))

describe('temporary team in the chat', () => {
  it('shows the actual collaborator, not the system coordinator or a false completion', () => {
    const html = render('epoch')
    expect(html).toContain('Ada')
    expect(html).not.toMatch(/Coordinator|Completed/)
  })

  it('keeps a route back and a retry when the selected member’s task cannot be opened', () => {
    const html = renderToStaticMarkup(createElement(TeamCollabMemberView, {
      spaceId: 'space', conversationId: 'unrelated', appId: member.appId, onSelect: vi.fn(), onReturn: vi.fn(),
    }))
    expect(html).toContain('Retry')
    expect(html).toContain('Back to main chat')
    expect(html).not.toContain('Ada')
  })

  it('does not borrow another task’s members when the matching task is absent', () => {
    expect(render('unrelated')).toBe('')
    expect(render()).toBe('')
  })
})
