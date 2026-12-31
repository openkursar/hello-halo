import { beforeEach, describe, expect, it, vi } from 'vitest'
import { usageReadHandlers } from '../../../../src/main/controllers/usage.controller'

const { activities, detail, getTaskTitles, hasAppRunTranscript, resolveConversationTranscriptPath } = vi.hoisted(() => ({
  activities: vi.fn(), detail: vi.fn(), getTaskTitles: vi.fn(), hasAppRunTranscript: vi.fn(), resolveConversationTranscriptPath: vi.fn(),
}))
vi.mock('../../../../src/main/apps/team', () => ({ getTeamStore: () => ({ getTaskTitles }) }))
const generation = vi.hoisted(() => vi.fn(() => 0))
vi.mock('../../../../src/main/services/usage', () => ({ usageReadGeneration: generation, getUsageService: () => ({ queries: { activities, detail } }) }))
vi.mock('../../../../src/main/apps/runtime', () => ({ hasAppRunTranscript }))
vi.mock('../../../../src/main/services/conversation.service', () => ({ resolveConversationTranscriptPath }))

const run = { conversationId: 'app-run:app:run-id', messageId: null, exists: false,
  target: { kind: 'run', appId: 'app', runId: 'run-id' } }

describe('usage original links', () => {
  beforeEach(() => { vi.clearAllMocks() })

  it('resolves one task page locally and does not pass title lookup keys to either client view', async () => {
    const rows = ['a', 'b'].map(activityId => ({ activityId, label: { kind: 'team', taskRef: 'fallback' } }))
    const titleTargets = rows.map(({ activityId }) => ({ activityId, teamId: 'private-team', epochId: `private-${activityId}` }))
    activities.mockReturnValue({ rows: structuredClone(rows), titleTargets, nextCursor: '20' })
    getTaskTitles.mockReturnValueOnce(['Release checklist', undefined]).mockReturnValueOnce(['Renamed task'])
    const page = await usageReadHandlers.usageGetActivities({ period: 'week', offset: 0, timezone: 'UTC' })
    expect(getTaskTitles).toHaveBeenCalledOnce()
    expect(page).toEqual({ rows: [{ ...rows[0], label: { ...rows[0].label, title: 'Release checklist' } }, rows[1]], nextCursor: '20' })
    detail.mockReturnValue({ row: rows[0], titleTargets: titleTargets.slice(0, 1) })
    const opened = await usageReadHandlers.usageGetActivityDetail({ activityId: 'a' })
    expect(opened?.row.label.title).toBe('Renamed task')
    expect(JSON.stringify(opened)).not.toContain('private-')
  })

  it('discards an old title resolved across a permanent deletion', async () => {
    generation.mockReturnValueOnce(0).mockReturnValueOnce(1)
    activities.mockResolvedValueOnce({ rows: [{ activityId: 'a', label: { kind: 'team' } }],
      titleTargets: [{ activityId: 'a', teamId: 'team', epochId: 'task' }] })
    getTaskTitles.mockReturnValueOnce(['Former name'])
    await expect(usageReadHandlers.usageGetActivities({ period: 'week', offset: 0, timezone: 'UTC' })).rejects.toThrow('USAGE_LEDGER_CHANGED')
  })

  it.each([true, false])('returns an owned run target only while its transcript is available (%s)', async exists => {
    detail.mockReturnValue({ titleTargets: [], link: structuredClone(run) })
    hasAppRunTranscript.mockReturnValue(exists)
    expect((await usageReadHandlers.usageGetActivityDetail({ activityId: 'run:run-id' }))?.link)
      .toEqual(exists ? { ...run, exists: true } : null)
    expect(hasAppRunTranscript).toHaveBeenCalledOnce()
    expect(hasAppRunTranscript).toHaveBeenCalledWith('app', 'run-id')
    expect(resolveConversationTranscriptPath).not.toHaveBeenCalled()
  })

  it.each(['fixture.json', undefined])('checks space links without loading the conversation body (%s)', async path => {
    detail.mockReturnValue({ titleTargets: [], link: { conversationId: 'conversation', target: { kind: 'space', spaceId: 'space' } } })
    resolveConversationTranscriptPath.mockReturnValue(path)
    expect((await usageReadHandlers.usageGetActivityDetail({ activityId: 'activity' }))?.link?.exists).toBe(Boolean(path))
    expect(resolveConversationTranscriptPath).toHaveBeenCalledWith('space', 'conversation')
  })

  it('does not try to resolve a hashed app conversation', async () => {
    const link = { conversationId: 'chat:opaque', messageId: 'reply', exists: false }
    detail.mockReturnValue({ titleTargets: [], link })
    expect((await usageReadHandlers.usageGetActivityDetail({ activityId: 'activity' }))?.link).toEqual(link)
    expect(hasAppRunTranscript).not.toHaveBeenCalled()
    expect(resolveConversationTranscriptPath).not.toHaveBeenCalled()
  })
})
