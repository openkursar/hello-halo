import { afterEach, expect, it, vi } from 'vitest'

const env = vi.hoisted(() => ({
  canvas: { isOpen: true, isMaximized: false, setMaximized: vi.fn() },
  teamGetDetail: vi.fn(), setCurrentSpace: vi.fn(), reveal: vi.fn(),
  collapse: vi.fn(), select: vi.fn(), selectTeam: vi.fn(), selectApp: vi.fn(), ensureLoaded: vi.fn(),
}))
vi.mock('../../../src/renderer/api', () => ({ api: { teamGetDetail: env.teamGetDetail } }))
vi.mock('../../../src/renderer/i18n', () => ({ default: { t: (text: string) => text } }))
vi.mock('../../../src/renderer/hooks/useIsMobile', () => ({ MOBILE_BREAKPOINT: 640 }))
vi.mock('../../../src/renderer/services/canvas-lifecycle', () => ({ canvasLifecycle: { collapseInSpace: env.collapse } }))
vi.mock('../../../src/renderer/stores/canvas.store', () => ({ useCanvasStore: { getState: () => env.canvas } }))
vi.mock('../../../src/renderer/stores/app.store', () => ({ useAppStore: { getState: () => ({ view: 'space', navigate: vi.fn() }) } }))
vi.mock('../../../src/renderer/stores/chat.store', () => ({ useChatStore: { getState: () => ({
  currentSpaceId: 'space', spaceStates: new Map([['space', { selectedTeamChat: { teamId: 'team', epochId: 'task' } }]]),
  selectTeamConversation: env.selectTeam, loadConversations: vi.fn(), selectConversation: env.select,
  selectAppChatConversation: env.selectApp, ensureMessageLoaded: env.ensureLoaded,
}) } }))
vi.mock('../../../src/renderer/stores/space.store', () => ({ useSpaceStore: { getState: () => ({
  currentSpace: { id: 'space' }, spaces: [{ id: 'other' }], setCurrentSpace: env.setCurrentSpace,
}) } }))
vi.mock('../../../src/renderer/stores/team-chat-hidden.store', () => ({ useTeamChatHiddenStore: { getState: () => ({ restore: vi.fn() }) } }))
vi.mock('../../../src/renderer/stores/team-chat-pins.store', () => ({ teamTaskKey: () => 'key' }))
vi.mock('../../../src/renderer/stores/conversation-categories.store', () => ({ requestCategoryReveal: env.reveal }))
vi.mock('../../../src/renderer/stores/app-chat-sessions', () => ({}))
vi.mock('../../../src/renderer/utils/skill-command', () => ({}))
vi.mock('../../../src/renderer/utils/store-target-space', () => ({}))

import { useCollabMemberViewStore } from '../../../src/renderer/stores/collab-member-view.store'
import { openSearchResultConversation } from '../../../src/renderer/utils/conversation-navigation'
import { isViewingTeamTask, openTeamConversation, openTeamTask, openTeamWork } from '../../../src/renderer/utils/team-conversation-navigation'
import type { TeamDetail } from '../../../src/shared/apps/team-types'

afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); useCollabMemberViewStore.getState().close() })

it.each([
  ['other', true, 'other'],
  ['removed', true, 'space'],
  ['other', false, 'space'],
] as const)('opens the panel question in %s only while its member is local (%s) and the space exists', async (spaceId, sameMachine, expected) => {
  const target = { teamId: 'team', epochId: 'task' }
  env.teamGetDetail.mockResolvedValueOnce({ success: true, data: {
    team: { hostNodeId: 'remote', name: 'Team' },
    roster: [{ spaceId: 'space', appId: 'lead', sameMachine: true }, { spaceId, appId: 'writer', sameMachine }],
    pendingEscalations: [{ epochId: 'task', appId: 'writer', entryId: 'question' }],
  } })
  expect(await openTeamTask({ ...target, spaceId })).toBe(true)
  expect(env.selectTeam).toHaveBeenCalledWith(expected, expect.objectContaining({ ...target, appId: 'writer', entryId: 'question', decision: true }))
  expect(env.setCurrentSpace).toHaveBeenCalledWith({ id: expected })
  expect(env.reveal).toHaveBeenCalledWith(expected, 'key')
})

it('leaves the member view only for a search hit in its coordinating conversation', async () => {
  const hit = { spaceId: 'space', conversationId: 'main', messageId: 'result' }
  useCollabMemberViewStore.getState().open('main', 'writer')
  await openSearchResultConversation({ ...hit, conversationId: 'other' })
  expect(useCollabMemberViewStore.getState().view?.appId).toBe('writer')
  await openSearchResultConversation(hit)
  expect(useCollabMemberViewStore.getState().view).toBeNull()
  expect(env.select).toHaveBeenLastCalledWith('main')
})

it('reveals a deep search hit in the digital human chat behind a temporary member', async () => {
  useCollabMemberViewStore.getState().open('app-chat:owner', 'writer')
  await openSearchResultConversation({ kind: 'digital-human', appId: 'owner', spaceId: 'space', conversationId: 'app-chat:owner', messageId: 'older' })
  expect(useCollabMemberViewStore.getState().view).toBeNull()
  expect(env.selectApp).toHaveBeenCalledWith('space', 'owner', 'app-chat:owner')
  expect(env.ensureLoaded).toHaveBeenCalledWith('app-chat:owner', 'older')
})

it.each(['app-chat:owner:local:direct:thread', 'app-chat:owner', 'main'])('opens the temporary question inside its source %s', async conversationId => {
  const target = { teamId: 'team', epochId: 'task', appId: 'writer', decisionEntryId: 'question' }
  const detail = {
    team: { id: 'team', ephemeral: true, owningSpaceId: 'space', coordinatorConversationId: conversationId },
    roster: [], pendingEscalations: [{ appId: 'writer', epochId: 'task', entryId: 'question' }],
  } as unknown as TeamDetail
  expect(await openTeamWork(target, detail)).toBe(true)
  if (conversationId === 'main') expect(env.select).toHaveBeenCalledWith('main')
  else expect(env.selectApp).toHaveBeenCalledWith('space', 'owner', conversationId)
  expect(useCollabMemberViewStore.getState().view).toMatchObject({ conversationId, appId: 'writer', focus: { entryId: 'question' } })
  await openTeamWork({ ...target, epochId: 'another' }, detail)
  expect(useCollabMemberViewStore.getState().view).toBeNull()
})

it.each([[390, false, false], [1280, true, false], [1280, false, true]] as const)(
  'counts a task as visible only beside a split canvas and reveals it on open (%i, maximized %s)', (width, maximized, visible) => {
    vi.stubGlobal('window', { innerWidth: width })
    env.canvas.isMaximized = maximized
    const target = { teamId: 'team', epochId: 'task' }
    expect(isViewingTeamTask('team', 'task')).toBe(visible)
    expect(isViewingTeamTask('team', 'another')).toBe(false)
    expect(openTeamConversation('space', target)).toBe(true)
    expect(env.selectTeam).toHaveBeenCalledWith('space', target)
    if (width === 390) {
      expect(env.collapse).toHaveBeenCalledWith('space')
      openTeamConversation('other', target)
      expect(env.collapse).toHaveBeenLastCalledWith('other')
    } else expect(env.collapse).not.toHaveBeenCalled()
    if (maximized) expect(env.canvas.setMaximized).toHaveBeenCalledWith(false)
    else expect(env.canvas.setMaximized).not.toHaveBeenCalled()
  })
