/**
 * Unit tests for the team report routing in report-tool.ts.
 *
 * The report_to_user tool keeps its original purpose in a team turn:
 *   - escalation → a user-facing entry is written TAGGED with teamContext (for
 *     cross-epoch aggregation) AND captured to the team runtime as an escalation; the
 *     escalation event is still broadcast.
 *   - non-escalation (run_complete/output/...) → NOT captured as a result (the
 *     result is the turn's final message); falls through to a normal audit entry.
 *   - no teamContext (native / IM turn) → behavior is unchanged.
 *
 * The SDK tool() is mocked so the handler is directly invokable; the team
 * runtime accessor and the event/notification sinks are mocked so the routing
 * is observable without Electron.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest'

const { toolMock, createSdkMcpServerMock } = vi.hoisted(() => ({
  toolMock: vi.fn((name: string, description: string, schema: unknown, handler: unknown) => ({
    name,
    description,
    schema,
    handler,
  })),
  createSdkMcpServerMock: vi.fn((opts: any) => ({ name: opts.name, tools: opts.tools })),
}))
vi.mock('../../../../../src/main/services/agent/resolved-sdk', () => ({
  tool: toolMock,
  createSdkMcpServer: createSdkMcpServerMock,
}))

const { broadcastToAll, sendToRenderer, notifyAppEvent, getActiveTeamRuntime } = vi.hoisted(() => ({
  broadcastToAll: vi.fn(),
  sendToRenderer: vi.fn(),
  notifyAppEvent: vi.fn(),
  getActiveTeamRuntime: vi.fn(),
}))
vi.mock('../../../../../src/main/http/websocket', () => ({ broadcastToAll }))
vi.mock('../../../../../src/main/foundation/window.service', () => ({ sendToRenderer }))
vi.mock('../../../../../src/main/services/notification.service', () => ({ notifyAppEvent }))
vi.mock('../../../../../src/main/apps/runtime/team', () => ({ getActiveTeamRuntime }))
const { deliverEscalationToIm } = vi.hoisted(() => ({ deliverEscalationToIm: vi.fn() }))
vi.mock('../../../../../src/main/apps/runtime/im-escalation', () => ({ deliverEscalationToIm }))

import { createReportToolServer } from '../../../../../src/main/apps/runtime/report-tool'
import type { ReportToolContext } from '../../../../../src/main/apps/runtime/report-tool'
import type { ActivityEntry } from '../../../../../src/main/apps/runtime/types'

// ============================================
// Helpers
// ============================================

function makeStore() {
  const entries: ActivityEntry[] = []
  return {
    entries,
    store: {
      insertEntry: vi.fn((e: ActivityEntry) => entries.push(e)),
      getAllPendingEscalations: vi.fn(() =>
        entries.filter((e) => e.type === 'escalation' && !e.userResponse)
      ),
    } as any,
  }
}

/** Build the server and return the single report tool's handler. */
function getReportHandler(ctx: ReportToolContext, store: any, emitEntry?: (e: ActivityEntry) => void, onEscalation?: (id: string) => void) {
  createReportToolServer(store, ctx, onEscalation, emitEntry)
  const lastCall = toolMock.mock.calls[toolMock.mock.calls.length - 1]
  return lastCall[3] as (input: any) => Promise<any>
}

const TRIGGER = {
  teamId: 'team-1',
  epochId: 'epoch-1',
  correlationId: 'corr-1',
  fromAppId: 'app-lead',
  wait: false,
  taskId: 'task-7',
}

// ============================================
// Tests
// ============================================

describe('report routing (§5.3)', () => {
  let capture: ReturnType<typeof vi.fn>
  let postActivity: ReturnType<typeof vi.fn>

  beforeEach(() => {
    toolMock.mockClear()
    broadcastToAll.mockClear()
    sendToRenderer.mockClear()
    notifyAppEvent.mockClear()
    capture = vi.fn()
    postActivity = vi.fn()
    // Default routing = 'user': the escalation surfaces to the user.
    getActiveTeamRuntime.mockReturnValue({
      captureReport: capture,
      blackboard: { postActivity },
      buildPromptContext: vi.fn(() => ({ escalationRouting: 'user' })),
    })
  })

  it('team non-escalation report → NOT captured as a result; writes a normal audit entry', async () => {
    const { store, entries } = makeStore()
    const ctx: ReportToolContext = {
      appId: 'app-researcher',
      appName: 'Researcher',
      runId: 'chat',
      sessionKey: 'app-chat:app-researcher:team:team-1',
      teamContext: TRIGGER,
    }
    const handler = getReportHandler(ctx, store)
    const res = await handler({ type: 'run_complete', message: 'T1 done', data: 'see out.md' })

    // The result is the turn's final message — report does NOT carry it.
    expect(capture).not.toHaveBeenCalled()
    // Falls through to the normal path: an ordinary (audit) entry is written.
    expect(entries).toHaveLength(1)
    expect(entries[0].content.summary).toBe('T1 done')
    expect(entries[0].content.teamContext).toMatchObject({ teamId: 'team-1', epochId: 'epoch-1' })
    expect(res.content[0].text).toMatch(/report saved/i)
  })

  it('team notification names the team and task in the title and the member in the body', async () => {
    getActiveTeamRuntime.mockReturnValue({
      captureReport: capture,
      blackboard: { postActivity },
      buildPromptContext: vi.fn(() => ({ escalationRouting: 'user' })),
      describeTaskSource: vi.fn(() => ({ teamName: 'Crew', label: 'Launch plan', memberName: 'Researcher' })),
    })
    const { store, entries } = makeStore()
    const handler = getReportHandler({ appId: 'app-researcher', appName: 'Crew · Researcher', runId: 'chat', sessionKey: 'app-chat:app-researcher:team:team-1', teamContext: TRIGGER }, store)
    await handler({ type: 'milestone', message: 'Draft is ready' })
    expect(notifyAppEvent).toHaveBeenCalledWith('Crew · Launch plan', 'Researcher: Draft is ready', expect.objectContaining({ teamId: 'team-1', epochId: 'epoch-1' }))
    expect(entries[0].content.source).toMatchObject({ teamName: 'Crew', label: 'Launch plan' })
    expect(entries[0].content.source).not.toHaveProperty('memberName')
  })

  it('keeps a muted member’s question in the activity list without a desktop notification', async () => {
    const { store, entries } = makeStore()
    const quiet = { appId: 'app-researcher', appName: 'Researcher', runId: 'chat', sessionKey: 'app-chat:app-researcher:team:team-1', teamContext: TRIGGER, notificationLevel: 'none' as const }
    await getReportHandler(quiet, store)({ type: 'milestone', message: 'Halfway' })
    expect(notifyAppEvent).not.toHaveBeenCalled()
    await getReportHandler(quiet, store)({ type: 'escalation', message: 'Skip or wait?' })
    expect(entries.some(entry => entry.type === 'escalation')).toBe(true)
    expect(notifyAppEvent).not.toHaveBeenCalled()
    const { teamContext: _team, ...solo } = quiet
    await getReportHandler({ ...solo, sessionKey: 'app-chat:app-researcher' }, store)({ type: 'escalation', message: 'Skip or wait?' })
    expect(notifyAppEvent).not.toHaveBeenCalled()
  })

  it('team escalation → tagged entry written AND captured as report_escalation', async () => {
    const { store, entries } = makeStore()
    const ctx: ReportToolContext = {
      appId: 'app-researcher',
      appName: 'Researcher',
      runId: 'chat',
      sessionKey: 'app-chat:app-researcher:team:team-1',
      teamContext: TRIGGER,
    }
    const handler = getReportHandler(ctx, store)
    const res = await handler({
      type: 'escalation',
      message: 'Data source 403 — skip or wait?',
      choices: ['skip', 'wait'],
    })

    // Captured for orchestration routing.
    expect(capture).toHaveBeenCalledWith('corr-1', {
      kind: 'escalation',
      content: 'Data source 403 — skip or wait?',
    })
    // Entry written, tagged with teamContext for aggregation.
    expect(entries).toHaveLength(1)
    expect(entries[0].type).toBe('escalation')
    expect(entries[0].content.teamContext).toEqual({
      teamId: 'team-1',
      epochId: 'epoch-1',
      taskId: 'task-7',
    })
    expect(postActivity).toHaveBeenCalledWith(expect.objectContaining({
      id: `decision-request:${entries[0].id}`,
      teamId: 'team-1',
      epochId: 'epoch-1',
      kind: 'decision',
      actorAppId: 'app-researcher',
      status: 'escalation',
      refId: entries[0].id,
    }))
    // Escalation event broadcast for the UI.
    expect(broadcastToAll).toHaveBeenCalledWith('app:escalation:new', expect.objectContaining({ appId: 'app-researcher' }))
    expect(res.content[0].text).toMatch(/escalation sent to user/i)
  })

  it('a NON-lead escalation still reaches the user under lead routing — the preference never intercepts', async () => {
    // The team's escalation preference shapes the prompt (take it to the lead
    // first); it must not redirect a member that decided it needs a person.
    // Redirecting here answered the question in two places at once, while the
    // member had already been told to stop waiting for either answer.
    getActiveTeamRuntime.mockReturnValue({ captureReport: capture, blackboard: { postActivity } })
    const { store, entries } = makeStore()
    const onEscalation = vi.fn()
    const ctx: ReportToolContext = {
      appId: 'app-researcher',
      appName: 'Researcher',
      runId: 'chat',
      sessionKey: 'app-chat:app-researcher:team:team-1',
      teamContext: TRIGGER,
    }
    createReportToolServer(store, ctx, onEscalation)
    const lastCall = toolMock.mock.calls[toolMock.mock.calls.length - 1]
    const handler = lastCall[3] as (input: any) => Promise<any>
    const res = await handler({
      type: 'escalation',
      message: 'Data source 403 — skip or wait?',
    })

    expect(capture).toHaveBeenCalledWith('corr-1', { kind: 'escalation', content: 'Data source 403 — skip or wait?' })
    expect(entries).toHaveLength(1)
    expect(onEscalation).toHaveBeenCalledWith(entries[0].id)
    expect(broadcastToAll).toHaveBeenCalledWith(
      'app:escalation:new',
      expect.objectContaining({ appId: 'app-researcher', teamId: 'team-1' })
    )
    expect(res.content[0].text).toMatch(/escalation sent to user/i)
  })

  it('the LEAD\u2019s own escalation reaches the user too', async () => {
    getActiveTeamRuntime.mockReturnValue({ captureReport: capture, blackboard: { postActivity } })
    const { store, entries } = makeStore()
    const onEscalation = vi.fn()
    const ctx: ReportToolContext = {
      appId: 'app-lead',
      appName: 'Lead',
      runId: 'chat',
      sessionKey: 'app-chat:app-lead:team:team-1',
      teamContext: TRIGGER,
    }
    createReportToolServer(store, ctx, onEscalation)
    const lastCall = toolMock.mock.calls[toolMock.mock.calls.length - 1]
    const handler = lastCall[3] as (input: any) => Promise<any>
    const res = await handler({ type: 'escalation', message: 'Your call?' })

    // Surfaced to the user: callback + broadcast fire, entry tagged with teamId.
    expect(onEscalation).toHaveBeenCalledWith(entries[0].id)
    expect(broadcastToAll).toHaveBeenCalledWith(
      'app:escalation:new',
      expect.objectContaining({ appId: 'app-lead', teamId: 'team-1', epochId: 'epoch-1' })
    )
    expect(res.content[0].text).toMatch(/escalation sent to user/i)
  })

  it('a team escalation is told its turn is not suspended (teammates still wake it)', async () => {
    const { store } = makeStore()
    const ctx: ReportToolContext = {
      appId: 'app-researcher',
      appName: 'Researcher',
      runId: 'chat',
      sessionKey: 'app-chat:app-researcher:team:team-1',
      teamContext: TRIGGER,
    }
    const handler = getReportHandler(ctx, store)
    const res = await handler({ type: 'escalation', message: 'Skip or wait?' })

    // A member believing it is suspended reads the next unrelated wake as its answer.
    const text = res.content[0].text as string
    expect(text).toMatch(/stays open until the user answers/i)
    expect(text).toMatch(/still be woken for other work/i)
    expect(text).not.toMatch(/you will be\s+resumed/i)
  })

  it('a second escalation names the ones still unanswered', async () => {
    const { store, entries } = makeStore()
    const ctx: ReportToolContext = {
      appId: 'app-researcher',
      appName: 'Researcher',
      runId: 'chat',
      sessionKey: 'app-chat:app-researcher:team:team-1',
      teamContext: TRIGGER,
    }
    const handler = getReportHandler(ctx, store)
    await handler({ type: 'escalation', message: 'Which test account\nshould I use?' })
    const res = await handler({ type: 'escalation', message: 'Ship without the VDI?' })

    expect(entries).toHaveLength(2)
    const text = res.content[0].text as string
    // Multi-line questions are inlined so one quoted question cannot read as
    // several separate instructions.
    expect(text).toContain('1 earlier question(s) still unanswered: "Which test account should I use?"')
    expect(text).not.toContain('Ship without the VDI?')
  })

  it('the first escalation of an app names no others', async () => {
    const { store } = makeStore()
    const ctx: ReportToolContext = {
      appId: 'app-researcher',
      appName: 'Researcher',
      runId: 'chat',
      sessionKey: 'app-chat:app-researcher:team:team-1',
      teamContext: TRIGGER,
    }
    const handler = getReportHandler(ctx, store)
    const res = await handler({ type: 'escalation', message: 'Go?' })

    expect(res.content[0].text as string).not.toMatch(/still unanswered/i)
  })

  it('keeps the owner escalation usable when shared history recording fails', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    postActivity.mockImplementationOnce(() => { throw new Error('replica unavailable') })
    const { store, entries } = makeStore()
    const handler = getReportHandler({
      appId: 'app-researcher', appName: 'Researcher', runId: 'chat',
      sessionKey: 'app-chat:app-researcher:team:team-1', teamContext: TRIGGER,
    }, store)

    const res = await handler({ type: 'escalation', message: 'Continue?' })

    expect(entries).toHaveLength(1)
    expect(res.content[0].text).toMatch(/escalation sent to user/i)
    expect(log).toHaveBeenCalledWith(
      '[Runtime] Report could not be added to shared task history',
      expect.objectContaining({ appId: 'app-researcher', teamId: 'team-1', epochId: 'epoch-1' })
    )
    log.mockRestore()
  })

  it('refuses a final run report while collaborators remain but still permits progress and escalation', async () => {
    const { store, entries } = makeStore()
    let ready = false
    const handler = getReportHandler({
      appId: 'app-solo', appName: 'Solo', runId: 'run', sessionKey: 'run-session',
      canComplete: () => ready,
    }, store)
    expect((await handler({ type: 'run_complete', message: 'too early' })).isError).toBe(true)
    expect((await handler({ type: 'run_skipped', message: 'too early' })).isError).toBe(true)
    expect(entries).toHaveLength(0)
    await handler({ type: 'milestone', message: 'Checking evidence' })
    await handler({ type: 'escalation', message: 'Approve the next step?' })
    expect(entries.map(entry => entry.type)).toEqual(['milestone', 'escalation'])
    ready = true
    expect((await handler({ type: 'run_complete', message: 'reviewed' })).isError).not.toBe(true)
    expect(entries.at(-1)?.content.summary).toBe('reviewed')
    expect(entries).toHaveLength(3)
  })

  it('only announces and ends the turn for a saved question, even across a retry and a later failure', async () => {
    const { store, entries } = makeStore()
    const onEscalation = vi.fn()
    const handler = getReportHandler({
      appId: 'app-lead', appName: 'Lead', runId: 'chat', sessionKey: 'session', teamContext: TRIGGER, taskTitle: 'Review',
    }, store, undefined, onEscalation)
    const failWrite = () => { throw new Error('write failed') }
    store.insertEntry.mockImplementationOnce(failWrite)
    const question = { type: 'escalation', message: 'Approve?' }
    const reply = await handler(question)
    expect(reply.isError).toBe(true)
    expect(reply.content[0].text).toMatch(/retry/i)
    expect(reply.content[0].text).not.toContain('Recorded under')
    expect(capture).not.toHaveBeenCalled()
    expect(onEscalation).not.toHaveBeenCalled()
    expect(postActivity).not.toHaveBeenCalled()
    expect(notifyAppEvent).not.toHaveBeenCalled()
    expect(broadcastToAll).not.toHaveBeenCalled()
    expect(sendToRenderer).not.toHaveBeenCalled()

    await handler(question)
    store.insertEntry.mockImplementationOnce(failWrite)
    expect((await handler({ type: 'escalation', message: 'Also publish?' })).isError).toBe(true)
    expect(capture).toHaveBeenCalledTimes(1)
    expect(capture).toHaveBeenCalledWith(TRIGGER.correlationId, { kind: 'escalation', content: 'Approve?' })
    expect(onEscalation).toHaveBeenCalledTimes(1)
    expect(onEscalation).toHaveBeenCalledWith(entries[0].id)
  })

  it('returns the write failure instead of claiming the report was saved', async () => {
    const { store } = makeStore()
    const handler = getReportHandler({
      appId: 'app-solo', appName: 'Solo', runId: 'run', sessionKey: 'run-session',
    }, store, () => { throw new Error('write failed') })
    const result = await handler({ type: 'run_complete', message: 'result' })
    expect(result.isError).toBe(true)
    expect(result.content[0].text).toContain('write failed')
  })

  it('non-team turn → unchanged: a normal activity entry is written', async () => {
    const { store, entries } = makeStore()
    const ctx: ReportToolContext = {
      appId: 'app-solo',
      appName: 'Solo',
      runId: 'chat',
      sessionKey: 'app-chat:app-solo',
      // no teamContext
    }
    const handler = getReportHandler(ctx, store)
    const res = await handler({ type: 'run_complete', message: 'done' })

    expect(capture).not.toHaveBeenCalled()
    expect(entries).toHaveLength(1)
    expect(entries[0].content.summary).toBe('done')
    expect(entries[0].content.teamContext).toBeUndefined()
    expect(res.content[0].text).toMatch(/report saved/i)
  })

  it('asks each question over IM by entry identity without assigning numbers, while other reports stay off IM', async () => {
    deliverEscalationToIm.mockClear()
    const { store, entries } = makeStore()
    const ctx: ReportToolContext = { appId: 'app-solo', appName: 'Solo', runId: 'run-1', sessionKey: 'session-1' }
    const handler = getReportHandler(ctx, store)

    await handler({ type: 'escalation', message: 'Ship tonight?', choices: ['Yes', 'No'] })
    await handler({ type: 'run_complete', message: 'done' })
    await handler({ type: 'escalation', message: 'And the hotfix?' })
    await vi.waitFor(() => expect(deliverEscalationToIm).toHaveBeenCalledTimes(2))

    expect(entries.map(entry => entry.type)).toEqual(['escalation', 'run_complete', 'escalation'])
    expect(new Set(entries.map(entry => entry.id)).size).toBe(3)
    for (const entry of entries) expect(entry.content).not.toHaveProperty('number')
    expect(deliverEscalationToIm).toHaveBeenNthCalledWith(1, entries[0], 'Solo')
    expect(deliverEscalationToIm).toHaveBeenNthCalledWith(2, entries[2], 'Solo')
  })
})

