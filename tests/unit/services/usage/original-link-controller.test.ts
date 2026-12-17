import { beforeEach, describe, expect, it, vi } from 'vitest'
import { usageReadHandlers } from '../../../../src/main/controllers/usage.controller'

const { detail, hasAppRunTranscript, resolveConversationTranscriptPath } = vi.hoisted(() => ({
  detail: vi.fn(), hasAppRunTranscript: vi.fn(), resolveConversationTranscriptPath: vi.fn(),
}))
vi.mock('../../../../src/main/services/usage', () => ({ getUsageService: () => ({ queries: { detail } }) }))
vi.mock('../../../../src/main/apps/runtime', () => ({ hasAppRunTranscript }))
vi.mock('../../../../src/main/services/conversation.service', () => ({ resolveConversationTranscriptPath }))

const run = { conversationId: 'app-run:app:run-id', messageId: null, exists: false,
  target: { kind: 'run', appId: 'app', runId: 'run-id' } }

describe('usage original links', () => {
  beforeEach(() => { vi.clearAllMocks() })

  it.each([true, false])('returns an owned run target only while its transcript is available (%s)', exists => {
    detail.mockReturnValue({ link: structuredClone(run) })
    hasAppRunTranscript.mockReturnValue(exists)
    expect(usageReadHandlers.usageGetActivityDetail({ activityId: 'run:run-id' })?.link)
      .toEqual(exists ? { ...run, exists: true } : null)
    expect(hasAppRunTranscript).toHaveBeenCalledOnce()
    expect(hasAppRunTranscript).toHaveBeenCalledWith('app', 'run-id')
    expect(resolveConversationTranscriptPath).not.toHaveBeenCalled()
  })

  it.each(['fixture.json', undefined])('checks space links without loading the conversation body (%s)', path => {
    detail.mockReturnValue({ link: { conversationId: 'conversation', target: { kind: 'space', spaceId: 'space' } } })
    resolveConversationTranscriptPath.mockReturnValue(path)
    expect(usageReadHandlers.usageGetActivityDetail({ activityId: 'activity' })?.link?.exists).toBe(Boolean(path))
    expect(resolveConversationTranscriptPath).toHaveBeenCalledWith('space', 'conversation')
  })

  it('does not try to resolve a hashed app conversation', () => {
    const link = { conversationId: 'chat:opaque', messageId: 'reply', exists: false }
    detail.mockReturnValue({ link })
    expect(usageReadHandlers.usageGetActivityDetail({ activityId: 'activity' })?.link).toEqual(link)
    expect(hasAppRunTranscript).not.toHaveBeenCalled()
    expect(resolveConversationTranscriptPath).not.toHaveBeenCalled()
  })
})
