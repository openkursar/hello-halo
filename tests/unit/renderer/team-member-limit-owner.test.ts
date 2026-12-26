import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import type { RosterMember, TeamConversation, TeamDetail } from '../../../src/shared/apps/team-types'
import { TeamTurnNotice } from '../../../src/renderer/components/chat/TeamTurnNotice'
import { TaskRoom } from '../../../src/renderer/components/team/workbench/TaskRoom'
import { TeamActivityDrawer } from '../../../src/renderer/components/team/workbench/TeamActivityDrawer'

vi.mock('../../../src/renderer/components/chat/MessageRow', async () => ({ TeamInputViewer: (await import('react')).createContext(undefined) }))
const viewer = vi.hoisted(() => ({ remote: false }))
vi.mock('../../../src/renderer/api', () => ({ api: { isRemoteMode: () => viewer.remote } }))
vi.mock('../../../src/renderer/i18n', () => ({ useTranslation: () => ({
  t: (text: string, values: Record<string, unknown> = {}) => text.replace(/\{\{(\w+)\}\}/g, (_, key) => String(values[key])),
}) }))
vi.mock('../../../src/renderer/stores/apps.store', () => ({ useAppsStore: () => [] }))
vi.mock('../../../src/renderer/stores/team.store', () => ({ useTeamStore: () => vi.fn(), useMemberPresence: () => ({ ownerName: undefined, reachability: 'online' }) }))
vi.mock('../../../src/renderer/stores/chat.store', () => ({ useChatStore: (select: (state: unknown) => unknown) => select({ getSession: () => ({ isGenerating: false }) }) }))
vi.mock('../../../src/renderer/components/team/workbench/TaskMemberSelector', () => ({ TaskMemberSelector: () => null }))
vi.mock('../../../src/renderer/components/team/EpochChecksChip', () => ({ EpochChecksChip: () => null }))
vi.mock('../../../src/renderer/components/team/workbench/useTaskProgress', () => ({ useTaskProgress: () => null }))
vi.mock('../../../src/renderer/components/references', () => ({ ConversationReferenceScope: ({ children }: { children: ReactNode }) => children }))
vi.mock('../../../src/renderer/stores/team-view-prefs.store', () => ({ useTeamViewPrefsStore: () => vi.fn() }))
vi.mock('../../../src/renderer/components/team/workbench/useTaskDecisions', () => ({ useTaskDecisions: () => ({ entries: [] }) }))
vi.mock('../../../src/renderer/components/team/workbench/useTaskReports', () => ({ useTaskReports: () => ({ reports: [], unavailable: [] }) }))
vi.mock('../../../src/renderer/components/team/TeamArtifacts', () => ({ useTeamArtifacts: () => ({}) }))
vi.mock('../../../src/renderer/components/team/workbench/WorkbenchDrawer', () => ({ WorkbenchDrawer: ({ children }: { children: ReactNode }) => children }))
vi.mock('../../../src/renderer/components/team/workbench/TaskConversation', () => ({ TaskConversation: () => null }))
vi.mock('../../../src/renderer/components/team/workbench/ExecutionStatus', () => ({ ExecutionStatus: () => null }))
vi.mock('../../../src/renderer/components/team/workbench/TaskActivityTimeline', () => ({ TaskActivityTimeline: () => null }))
vi.mock('../../../src/renderer/components/team/workbench/TaskStartGuide', () => ({ TaskStartGuide: () => null }))
vi.mock('../../../src/renderer/utils/conversation-navigation', () => ({ navigateToConversation: vi.fn() }))
vi.mock('../../../src/renderer/components/team/TeamSessionChat', () => ({ TeamSessionChat: () => createElement(TeamTurnNotice, { timeoutMs: 300_000 }) }))
vi.mock('../../../src/renderer/components/team/workbench/TaskExecutionView', () => ({ TaskExecutionView: () => createElement(TeamTurnNotice, { timeoutMs: 300_000 }) }))

const task: TeamConversation = { teamId: 'office', epochId: 'task', kind: 'native', label: 'Review', readonly: false, startedAt: 0, lastActivityAt: 0 }
const member: RosterMember = { appId: 'reviewer', memberName: 'Reviewer', role: 'Reviewer', isLead: false, status: 'idle', spaceId: 'space' }
const boardState = { board: null, activities: [], retry: vi.fn(), failed: false }

it.each(['task room', 'execution drawer'])('offers the setting in a joined office according to the selected member and viewer, not the host (%s)', surface => {
  const show = (sameMachine: boolean | undefined, remoteAccess: boolean) => {
    viewer.remote = remoteAccess
    const detail = { team: { id: 'office', hostNodeId: 'another-computer' }, members: [], roster: [{ ...member, sameMachine }], tasks: [], findings: [] } as unknown as TeamDetail
    return renderToStaticMarkup(surface === 'task room'
      ? createElement(TaskRoom, { detail, task, selectedAppId: member.appId, tasks: [], boardState, onSelectMember: vi.fn(), onCreated: vi.fn(), onActivity: vi.fn(), onExecution: vi.fn(), onTask: vi.fn() })
      : createElement(TeamActivityDrawer, { detail, task, executionTarget: member.appId, boardState, onClose: vi.fn(), onDecision: vi.fn() }))
  }
  for (const [local, remoteAccess] of [[false, false], [undefined, false], [true, true], [true, false]] as const) {
    const html = show(local, remoteAccess)
    expect(html).toContain('Reviewer reached the 5-minute time limit')
    expect(html.includes('Adjust turn time limit')).toBe(local === true && !remoteAccess)
  }
})
