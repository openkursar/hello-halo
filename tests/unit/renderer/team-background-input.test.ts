import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const { session } = vi.hoisted(() => ({ session: {
  isGenerating: true, streamingContent: 'PRIVATE_BACKGROUND_OUTPUT', isStreaming: true,
  thoughts: [{ id: 'private-thought', type: 'thinking', content: 'PRIVATE_BACKGROUND_THOUGHT' }],
  isThinking: false, textBlockVersion: 1, liveInputs: [] as any[], pendingQuestion: undefined as any,
} }))
const input = vi.hoisted(() => ({
  isRemoteMode: vi.fn(() => false),
  appChatInject: vi.fn(), appChatSend: vi.fn(), onAppChatReceipt: vi.fn((_receive: (receipt: unknown) => void) => () => {}),
  setSessionError: vi.fn(), composer: vi.fn(), restore: vi.fn(() => true),
}))
vi.mock('../../../src/renderer/api', () => ({ api: input }))
vi.mock('../../../src/renderer/i18n', () => ({ useTranslation: () => ({ t: (text: string) => text }), default: { t: (text: string) => text } }))
vi.mock('../../../src/renderer/stores/chat.store', () => ({
  useChatStore: Object.assign((selector: (state: any) => unknown) => selector({
    getSession: () => session, resetSession: () => {}, answerQuestion: () => {},
  }), { getState: () => ({ getSession: () => session, setSessionError: input.setSessionError }) }),
}))
vi.mock('../../../src/renderer/stores/people-view.store', () => ({
  usePeopleViewStore: { getState: () => ({ transcriptPositions: {} }) },
}))
vi.mock('../../../src/renderer/hooks/useConversationDetail', () => ({ useConversationDetail: () => {} }))
vi.mock('../../../src/renderer/stores/apps.store', () => ({ useAppsStore: (selector: (state: any) => unknown) => selector({ apps: [] }) }))
vi.mock('../../../src/renderer/hooks/useSelectionAcceptsImages', () => ({ useSelectionAcceptsImages: () => true }))
vi.mock('../../../src/renderer/components/team/session-history', () => ({
  peekTeamSessionHistory: () => [{ id: 'initial', role: 'user', content: 'background check', timestamp: 'now' }],
  invalidateTeamSessionHistory: () => {}, loadTeamSessionHistory: async () => ({}),
  retainTeamSessionHistory: () => () => {}, matchesTeamHistory: () => false,
}))
vi.mock('../../../src/renderer/components/chat/transcript', () => ({
  useStickToBottom: () => ({ scrollerRef: { current: null }, contentRef: { current: null },
    scroller: null, scrollToBottom: () => {}, detach: () => {}, isFollowing: () => true }),
  transcriptRowClass: () => '', captureTranscriptPosition: () => null, restoreTranscriptPosition: () => false,
  showsTimeLabel: () => false, previousDrawn: () => undefined,
}))
vi.mock('../../../src/renderer/components/chat/useBrowserToolCalls', () => ({ useBrowserToolCalls: () => [] }))
vi.mock('../../../src/renderer/components/chat/MessageRow', () => ({ MessageRow: () => null }))
vi.mock('../../../src/renderer/components/chat/InputArea', () => ({ restoreUnsentInput: input.restore, InputArea: (props: unknown) => { input.composer(props); return 'EDITABLE_COMPOSER' } }))
vi.mock('../../../src/renderer/api/transport', () => ({ isElectron: () => true }))
vi.mock('../../../src/renderer/components/references', () => ({ useConversationReferenceScope: () => null }))
vi.mock('../../../src/renderer/components/chat/CompactNotice', () => ({ CompactNotice: () => null }))
vi.mock('../../../src/renderer/components/chat/InterruptedBubble', () => ({ InterruptedBubble: () => null }))
vi.mock('../../../src/renderer/components/chat/StreamingSection', async () => {
  const { createElement } = await import('react')
  return { StreamingSection: (props: any) => createElement('section', { 'data-stream': true },
    props.streamingContent,
    props.thoughts.map((thought: any) => thought.content).join(' '),
    (props.liveInputs ?? []).map((input: any) => createElement('p', {
      key: input.message.id, 'data-source': input.message.source,
    }, input.textSnapshot, input.message.content)),
    props.pendingQuestion ? 'OWNER_QUESTION' : null) }
})

import { TeamSessionChat } from '../../../src/renderer/components/team/TeamSessionChat'
import { canStopImTurn, ImTurnStop } from '../../../src/renderer/components/team/ImTurnStop'
import type { TeamConversation, TeamDetail } from '../../../src/shared/apps/team-types'
import { useNotificationStore } from '../../../src/renderer/stores/notification.store'

const render = (background = true) => renderToStaticMarkup(createElement(TeamSessionChat, {
  appId: 'member', spaceId: 'space', teamId: 'team', epochId: 'epoch', isRemote: false,
  isBackgroundTurn: () => background, renderMessages: () => null,
}))

beforeEach(() => {
  vi.clearAllMocks()
  session.isGenerating = true
  session.streamingContent = 'PRIVATE_BACKGROUND_OUTPUT'
  session.thoughts = [{ id: 'private-thought', type: 'thinking', content: 'PRIVATE_BACKGROUND_THOUGHT' }]
  session.liveInputs = [{ message: { id: 'arrival', role: 'user', source: 'injection', content: 'OWNER_ADDITION', timestamp: 'now' },
    textBlockVersion: 1, textOffset: 25, textSnapshot: 'PRIVATE_BACKGROUND_SNAPSHOT' }]
  session.pendingQuestion = undefined
})

describe('team input during background work', () => {
  const batch = (count: number, bytes: number) => Array.from({ length: count }, (_, i) => {
    const padding = (3 - bytes % 3) % 3
    return { type: 'image', id: String(i), mediaType: 'image/png', data: 'a'.repeat(Math.ceil(bytes / 3) * 4 - padding) + '='.repeat(padding) }
  })

  it.each([2, 10])('submits %i images at the total batch limit and tracks their receipt', async count => {
    session.isGenerating = false
    render(false)
    const composer = input.composer.mock.calls.at(-1)![0]
    const images = batch(count, 20 * 1024 * 1024 / count)
    const key = { conversationId: composer.draftKey, correlationId: `batch-${count}` }
    input.appChatSend.mockResolvedValueOnce({ success: true, data: key })
    vi.stubGlobal('requestAnimationFrame', vi.fn())
    try {
      expect(await composer.onSend('Compare these', images)).toBe(true)
      expect(input.appChatSend).toHaveBeenCalledOnce()
      expect(input.appChatSend.mock.calls[0][0].images).toBe(images)
      expect(input.appChatSend.mock.calls[0][0].trackInput).toBe(true)
      input.onAppChatReceipt.mock.calls[0][0]({ ...key, status: 'recorded' })
      expect(input.setSessionError).not.toHaveBeenCalled()
    } finally { vi.unstubAllGlobals() }
  })

  it.each([null, 'epoch'])('returns oversized drafts before creating or sending in task %s without changing turn errors', async epochId => {
    session.isGenerating = false
    const ensureEpochId = vi.fn(async () => 'created')
    renderToStaticMarkup(createElement(TeamSessionChat, {
      appId: 'member', spaceId: 'space', teamId: 'team', epochId, isRemote: false, ensureEpochId, renderMessages: () => null,
    }))
    const composer = input.composer.mock.calls.at(-1)![0]
    for (const images of [batch(10, 6 * 1024 * 1024), batch(3, (20 * 1024 * 1024 + 1) / 3)]) {
      expect(await composer.onSend('Compare these', images)).toBe(false)
      expect(useNotificationStore.getState().toasts.at(-1)?.title).toBe('Request is too large. Reduce the attachment size or shorten the text.')
      useNotificationStore.getState().clear()
    }
    expect(ensureEpochId).not.toHaveBeenCalled()
    expect(input.appChatSend).not.toHaveBeenCalled()
    expect(input.setSessionError).not.toHaveBeenCalled()
  })

  it('keeps a rejected ordinary send recoverable after acknowledgement without replacing a new draft', async () => {
    session.isGenerating = false
    render(false)
    const composer = input.composer.mock.calls.at(-1)![0]
    const images = [{ type: 'image', id: 'image', mediaType: 'image/png', data: 'aA==' }]
    const references = [{ id: 'r', source: { kind: 'terminal', title: 'output' }, quote: 'result' }]
    const key = { conversationId: composer.draftKey, correlationId: 'rejected' }
    input.appChatSend.mockResolvedValueOnce({ success: true, data: key })
    vi.stubGlobal('requestAnimationFrame', vi.fn())
    try {
      await composer.onSend('question', images, false, { references })
      expect(input.appChatSend).toHaveBeenCalledWith(expect.objectContaining({ trackInput: true, images, references, conversationId: key.conversationId }))
      expect(render(false)).not.toContain('After this turn')
      input.onAppChatReceipt.mock.calls[0][0]({ ...key, status: 'failed' })
      expect(render(false)).toContain('Not sent')
      expect(input.restore).not.toHaveBeenCalled()
      expect(input.appChatSend).toHaveBeenCalledOnce()
    } finally { vi.unstubAllGlobals() }
  })

  it.each([false, true])('returns refused additions to the composer without ending the running turn (queued: %s)', async queued => {
    input.appChatInject.mockResolvedValueOnce(queued
      ? { success: true, data: { delivered: false, afterTurn: true, servesOther: 'guest' } }
      : { success: false, error: 'Image not supported' })
    if (queued) input.appChatSend.mockResolvedValueOnce({ success: false, error: 'Mailbox unavailable' })
    render()
    const composer = input.composer.mock.calls.at(-1)![0]
    expect(composer.draftKey).toBeTruthy()
    const images = [{ type: 'image', id: 'image', mediaType: 'image/png', data: 'aA==' }]
    await composer.onInject('addition', undefined, images)
    expect(input.restore).toHaveBeenCalledWith(composer.draftKey, composer.draftKey, expect.objectContaining({ content: 'addition', images }))
    expect(input.setSessionError).not.toHaveBeenCalled()
    expect(useNotificationStore.getState().toasts.map(toast => toast.body)).toEqual([queued ? 'Mailbox unavailable' : 'Image not supported'])
    useNotificationStore.getState().clear()
  })

  it.each(['readonly', 'offline'] as const)('keeps member navigation available on a %s surface without an editable composer', mode => {
    const html = renderToStaticMarkup(createElement(TeamSessionChat, {
      appId: 'member', spaceId: 'space', teamId: 'team', epochId: 'epoch', isRemote: true,
      readonly: mode === 'readonly', reachability: mode === 'offline' ? 'offline' : 'online',
      composerAdjacentSlot: 'MEMBER_NAVIGATION',
    }))
    expect(html).toContain('MEMBER_NAVIGATION')
    expect(html).not.toContain('EDITABLE_COMPOSER')
  })

  it.each([
    ['receiver', false, true], ['worker', false, true], ['lead', false, false], ['observer', false, false], ['worker', true, false],
  ] as const)('keeps IM history locked and scopes the stop to its receiver or worker owner (%s, web=%s)', (owner, web, allowed) => {
    input.isRemoteMode.mockReturnValueOnce(web)
    const task: TeamConversation = { teamId: 'team', epochId: 'epoch', kind: 'im', memberAppId: 'receiver', readonly: true, label: 'IM', startedAt: 1, lastActivityAt: 1 }
    const roster = ['worker', 'receiver', 'lead'].map(appId => ({
      appId, memberName: appId, role: appId, isLead: appId === 'lead', status: 'working' as const,
      sameMachine: appId === owner, spaceId: appId === owner ? 'space' : null,
    }))
    const detail = { team: { id: 'team' }, roster } as TeamDetail
    const html = renderToStaticMarkup(createElement(TeamSessionChat, {
      appId: 'worker', spaceId: 'space', teamId: 'team', epochId: 'epoch', isRemote: owner !== 'worker', readonly: true,
      renderReadonlyStop: turnId => canStopImTurn(detail, task, roster[0]) && createElement(ImTurnStop, { task, appId: 'worker', turnId }),
    }))
    expect(html).not.toContain('EDITABLE_COMPOSER')
    expect(html.match(/aria-label="Stop generation"/g) ?? []).toHaveLength(allowed ? 1 : 0)
  })

  it('does not expose answer controls for a read-only background decision', () => {
    session.pendingQuestion = { status: 'pending', questions: [] }
    const html = renderToStaticMarkup(createElement(TeamSessionChat, {
      appId: 'member', spaceId: 'space', teamId: 'team', epochId: 'epoch', isRemote: true,
      readonly: true, isBackgroundTurn: () => true,
    }))
    expect(html).toContain('Read only')
    expect(html).not.toContain('OWNER_QUESTION')
    expect(html).not.toContain('EDITABLE_COMPOSER')
  })

  it('shows the original input while keeping background output, thoughts and captured text hidden', () => {
    const html = render()
    expect(html).toContain('OWNER_ADDITION')
    expect(html).toContain('data-source="injection"')
    expect(html).not.toContain('PRIVATE_BACKGROUND')
  })

  it('shows an arrival even before the background model emits any output', () => {
    session.streamingContent = ''
    session.thoughts = []
    expect(render()).toContain('OWNER_ADDITION')
  })

  it('keeps quiet background output hidden when no input or question needs displaying', () => {
    session.liveInputs = []
    expect(render()).not.toContain('data-stream')
  })

  it('retains the existing owner-question surface', () => {
    session.liveInputs = []
    session.pendingQuestion = { status: 'pending', questions: [] }
    expect(render()).toContain('OWNER_QUESTION')
  })

  it('preserves ordinary foreground output and arrivals', () => {
    const html = render(false)
    expect(html).toContain('OWNER_ADDITION')
    expect(html).toContain('PRIVATE_BACKGROUND_OUTPUT')
  })

  it('shows only the owner’s own additions, never a teammate’s or another chat’s arrival', () => {
    session.liveInputs = [
      ...session.liveInputs,
      { message: { id: 'teammate', role: 'system', source: 'team-message', content: 'TEAMMATE_REPORT', timestamp: 'now', metadata: { teamId: 'team', inputMode: 'live' } }, textBlockVersion: 1, textOffset: 25 },
      { message: { id: 'guest', role: 'user', content: 'IM_MESSAGE', timestamp: 'now' }, textBlockVersion: 1, textOffset: 25 },
    ]
    const html = render()
    expect(html).toContain('OWNER_ADDITION')
    expect(html).not.toContain('TEAMMATE_REPORT')
    expect(html).not.toContain('IM_MESSAGE')
    session.liveInputs = session.liveInputs.slice(1)
    expect(render()).not.toContain('data-stream')
  })
})
