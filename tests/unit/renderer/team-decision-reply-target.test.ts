import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { TeamConversation, TeamDetail, TeamPendingEscalation } from '../../../src/shared/apps/team-types'
import { replyToDecision } from '../../../src/renderer/components/team/team-page-host'

const nav = vi.hoisted(() => ({ openTeamConversation: vi.fn(), openCollabWork: vi.fn(), openPersonActivity: vi.fn(), focus: vi.fn(), rememberTaskMember: vi.fn() }))
vi.mock('../../../src/renderer/utils/team-conversation-navigation', () => nav)
vi.mock('../../../src/renderer/utils/people-navigation', () => nav)
vi.mock('../../../src/renderer/stores/people-view.store', () => ({ usePeopleViewStore: { setState: nav.focus } }))
vi.mock('../../../src/renderer/stores/team-view-prefs.store', () => ({ useTeamViewPrefsStore: { getState: () => nav } }))

const detail = { team: { id: 'crew', name: 'Crew' } } as TeamDetail
const decision = { appId: 'writer', memberName: 'Writer', entryId: 'q1', question: 'Which title?', epochId: 'e1' } as TeamPendingEscalation
const task = (kind: TeamConversation['kind']) => ({ epochId: 'e1', kind, label: 'Launch plan' } as TeamConversation)

describe('Reply on the team page', () => {
  beforeEach(() => { vi.resetAllMocks() })
  it.each(['native', 'run'] as const)('reveals the asking member and question for %s', kind => {
    nav.openTeamConversation.mockReturnValue(true)
    replyToDecision(detail, 's1', decision, task(kind))
    expect(nav.openTeamConversation).toHaveBeenCalledWith('s1', expect.objectContaining({
      teamId: 'crew', epochId: 'e1', appId: 'writer', entryId: 'q1', decision: true, revealSeq: expect.any(Number),
    }))
    expect(nav.openPersonActivity).not.toHaveBeenCalled()
  })
  it('returns to the originating collaboration rather than a new team chat', () => {
    nav.openCollabWork.mockReturnValue(true)
    const source = { conversationId: 'origin', spaceId: 's2' }
    replyToDecision(detail, 's1', decision, { ...task('collab'), sourceConversation: source })
    expect(nav.openCollabWork).toHaveBeenCalledWith(detail, { teamId: 'crew', epochId: 'e1', appId: 'writer', decisionEntryId: 'q1' }, source)
    expect(nav.openTeamConversation).not.toHaveBeenCalled()
  })
  it.each(['im', 'collab', 'native'] as const)('keeps the question reachable without a writable %s chat', kind => {
    replyToDecision(detail, 's1', decision, task(kind))
    expect(nav.focus).toHaveBeenCalledWith({ focusEntry: { appId: 'writer', entryId: 'q1' } })
    expect(nav.openPersonActivity).toHaveBeenCalledWith('writer')
  })
})
