import { expect, type ElectronApplication, type Page } from '@playwright/test'
import { waitForHomePage, navigateToApps } from './helpers'

export async function selectTaskMember(page: Page, name: string) {
  const item = taskMemberRail(page).getByRole('button', { name: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}( · |$)`) })
  await item.click()
  await expect(item).toHaveAttribute('aria-pressed', 'true')
}

export function taskMemberRail(page: Page) {
  return page.getByRole('region', { name: 'Conversation' }).getByRole('group', { name: 'Team members', exact: true })
}

interface WorkbenchFixtureOptions {
  goalFreeCreation?: boolean
  temporaryParticipants?: boolean
  ownCount?: number
  remoteLead?: boolean
  withDecision?: boolean | 'other-tasks'
  historyFailure?: boolean
  readonlyKind?: 'im' | 'run'
  allowCreate?: boolean
  sendFailure?: boolean
  timestampAnomalies?: boolean
  provenanceMessages?: boolean
  collaborationJourney?: boolean
  remoteDecision?: boolean | 'with-check'
  failedTurn?: boolean | 'model' | 'reply'
  /** Several tasks stopped because own members' models are gone, beside a question and an unrelated stop. */
  stoppedModels?: { members: string[] }
  /** A dozen tasks stopped partway with nobody on them, one started by a teammate, beside one that teammate ended; ending one is recorded. */
  endable?: boolean | 'joined' | 'lost-receipt'
  legacyRecovery?: { ownedHere: boolean; ownerName: string | null; repairFailed?: boolean; repairDeferred?: boolean }
}

/** Deterministic IPC boundary fixture; all rendering and interaction use the built app. */
export async function openTeamWorkbench(app: ElectronApplication, page: Page, options: WorkbenchFixtureOptions = {}) {
  await waitForHomePage(page)
  await app.evaluate(({ ipcMain, BrowserWindow }, { ownCount: count = 2, remoteLead, withDecision: decision, historyFailure, readonlyKind, allowCreate, sendFailure, timestampAnomalies, provenanceMessages, collaborationJourney, remoteDecision, failedTurn, legacyRecovery, temporaryParticipants, goalFreeCreation, stoppedModels, endable }) => {
    const now = Date.now() - 60_000
    const roster = [
      { appId: 'lead', memberName: 'Lead', sameMachine: count > 0 && !remoteLead, isLead: true },
      { appId: 'research', memberName: 'Research', sameMachine: count > 1, isLead: false },
      { appId: 'remote', memberName: 'Remote Analyst', sameMachine: false, isLead: false },
    ].map(member => ({
      ...member,
      spaceId: 'halo-temp', role: 'Analyst', status: remoteDecision && member.appId === 'remote' ? 'waiting_user' : 'idle', presence: 'online', busy: [],
      ...(member.sameMachine ? {} : { owner: member.appId === 'remote' ? 'Taylor' : 'Teammate' }),
    }))
    const members = roster.map(member => ({ ...member, id: member.appId, teamId: 'render-team', origin: member.sameMachine ? 'local' : 'remote', ownerNodeId: member.sameMachine ? 'self' : 'remote-node' }))
    const team = { id: 'render-team', name: 'Workbench review', goal: 'A focused task workspace', status: 'idle', leadAppId: 'lead', owningSpaceId: 'halo-temp', hostNodeId: endable === 'joined' ? 'remote-node' : null, currentEpochId: null, collabMode: 'mesh' }
    if (temporaryParticipants) team.goal = ''
    const taskRoster = temporaryParticipants ? [
      { appId: 'temporary', memberName: 'Investigator', sameMachine: true, isLead: false, spaceId: 'halo-temp', role: 'Research', status: 'waiting_user', presence: 'online', busy: [] },
      { appId: 'temporary-remote', memberName: 'Remote Collaborator', sameMachine: false, isLead: false, spaceId: null, role: 'Review', status: 'idle', presence: 'online', busy: [], owner: 'Taylor' },
    ] : []
    const taskMembers = taskRoster.map(member => ({ ...member, teamId: team.id, epochId: 'epoch-0', parentAppId: 'lead', isTemporary: true, aiProvisioned: false, addedAt: now, origin: member.sameMachine ? 'local' : 'remote', ownerNodeId: member.sameMachine ? 'self' : 'peer' }))
    const tasks = ['Product research', 'Release notes'].map((label, index) => ({ epochId: `epoch-${index}`, workItemId: `work-${index}`, teamId: team.id, kind: 'native', label, readonly: false, startedAt: now, lastActivityAt: now + index, createdByMe: true, involvedMe: true, completed: false,
      ...(index === 0 ? { subtasks: { done: 1, open: 1 } } : { teamwork: true }) }))
    if (decision === 'other-tasks') tasks.push({ ...tasks[1], epochId: 'epoch-2', workItemId: 'work-2', label: 'Budget review' })
    if (remoteDecision) Object.assign(tasks[0], { waitingUser: true, waitingForMe: false, waitingMemberAppIds: ['remote'] })
    if (remoteDecision === 'with-check') {
      const weekAgo = now - 7 * 86_400_000
      Object.assign(tasks[0], { checkCount: 1, startedAt: weekAgo, lastActivityAt: weekAgo })
    }
    if (readonlyKind === 'im') Object.assign(tasks[0], { kind: 'im', readonly: true, memberAppId: 'lead' })
    if (readonlyKind === 'run') {
      const yesterday = now - 86_400_000
      for (const task of tasks) Object.assign(task, { kind: 'run', triggerType: 'schedule', memberAppId: 'lead', label: team.name })
      Object.assign(tasks[0], { summary: 'Product research' })
      Object.assign(tasks[0], { startedAt: yesterday, lastActivityAt: yesterday + 30000, completed: true, finishedAt: yesterday + 30000, subtasks: { done: 2, open: 0 } })
    }
    if (stoppedModels) {
      const stop = (label: string, appId: string, reason: string, index: number) => ({ ...tasks[1], epochId: `stopped-${index}`, workItemId: `stopped-${index}`, label, lastActivityAt: now - index * 60_000,
        canIgnoreFailure: roster.some(member => member.appId === appId && member.sameMachine),
        failure: { appId, activityId: `failed-${index}`, reason } })
      const owners = stoppedModels.members
      tasks.push(
        stop('Draft the launch plan', owners[0], 'model_not_found: gpt-4o', 1),
        stop('Price the competitors', owners[1 % owners.length], 'model_not_found: gpt-4o', 2),
        stop('Run the regression pass', owners[2 % owners.length], 'model_not_found: gpt-4o', 3),
        stop('Write the weekly report', 'research', 'Tool crashed while writing output/report.md', 4),
        stop('Review partner notes', 'remote', 'Partner review failed', 5),
      )
    }
    if (endable) {
      const stalled = (label: string, index: number, extra: object = {}) => ({ ...tasks[1], epochId: `stalled-${index}`, workItemId: `stalled-${index}`, label, lastActivityAt: now - index * 60_000, subtasks: { done: 1, open: 1 }, ...extra })
      tasks.push(stalled('Survey partner pricing', 0, { createdByMe: false, startedBy: 'Taylor' }))
      for (let index = 1; index < 12; index++) tasks.push(stalled(`Stalled draft ${index}`, index))
      tasks.push(stalled('Archive the old wiki', 12, { createdByMe: false, startedBy: 'Taylor', completed: true, finishedAt: now - 3_600_000, endedManually: true, endedBy: 'Taylor' }))
    }
    const activities = [
      ...Array.from({ length: 100 }, (_, index) => ({ id: `coord-${index}`, epochId: 'epoch-0', actorAppId: 'research', targetAppId: 'lead', subject: `Research update ${index + 1}`, body: `Evidence from source ${index + 1}. Ready for review.`, kind: 'message', status: 'sent', createdAt: now + index * 100 })),
      { id: 'unrelated', epochId: 'epoch-0', actorAppId: 'remote', targetAppId: 'research', subject: 'Unrelated coordination record', body: 'This must stay out of the Lead conversation.', kind: 'message', status: 'sent', createdAt: now + 11000 },
      { id: 'other-task', epochId: 'epoch-1', actorAppId: 'remote', targetAppId: 'lead', subject: 'Release notes coordination', body: 'Only visible in the second task.', kind: 'message', status: 'sent', createdAt: now + 12000 },
      ...(remoteDecision ? [{ id: 'decision-request:remote-1', epochId: 'epoch-0', actorAppId: 'remote', targetAppId: null, subject: 'Approve the evidence?', body: 'Should Taylor approve the collected evidence before publication?', kind: 'decision', status: 'escalation', createdAt: now + 13000, refId: 'remote-1' }] : []),
    ].map(activity => ({ ...activity, body: activity.body as string | null, teamId: team.id, refId: 'refId' in activity ? activity.refId : null }))
    if (decision === 'other-tasks') activities.splice(0, activities.length)
    // Keep both the initial handoff and the final response on the first activity page.
    if (collaborationJourney) activities.splice(1, 99)
    if (timestampAnomalies) {
      const timestamps: Array<{ id: string; value?: unknown }> = [
        { id: 'iso', value: new Date(now).toISOString() },
        { id: 'milliseconds', value: now + 1000 },
        { id: 'invalid', value: 'not-a-timestamp' },
        { id: 'missing' },
        { id: 'null', value: null },
        { id: 'overflow', value: 9e15 },
        { id: 'underflow', value: -9e15 },
      ]
      activities.splice(0, activities.length, ...timestamps.map(({ id, value }) => Object.assign({}, activities[0], {
        id: `timestamp-${id}`, subject: `Timestamp case ${id}`, body: `Preserved collaboration content: ${id}`,
        createdAt: value,
      })))
    }
    const work = [
      { id: 'work-open', teamId: team.id, epochId: 'epoch-0', title: 'Compare product capabilities', status: 'in_progress', assigneeAppId: 'research', note: 'Reviewing source evidence', createdAt: now, updatedAt: now },
      { id: 'work-done', teamId: team.id, epochId: 'epoch-0', title: 'Collect product documentation', status: 'done', assigneeAppId: 'remote', note: '', createdAt: now, updatedAt: now },
    ]
    if (readonlyKind === 'run') {
      Object.assign(work[0], { status: 'done', note: 'Research report published' })
      for (const activity of activities) if (activity.epochId === 'epoch-0') activity.createdAt -= 86_400_000
    }
    if (endable === true) {
      const finished = { ...tasks[1], epochId: 'final', workItemId: 'final', label: 'Publish pricing', completed: true, finishedAt: now, subtasks: { done: 1, open: 0 } }
      tasks.push(finished)
      for (const epochId of ['stalled-12', 'final']) {
        activities.push({ ...activities[0], epochId, id: `timeout-${epochId}`, kind: 'reply', status: 'timeout', subject: 'Timed out', body: 'Timed out', createdAt: now - 7_200_000 })
      }
      work.push({ ...work[1], id: 'publish', epochId: 'final', title: 'Publish pricing sheet' })
    }
    if (failedTurn === 'reply') {
      Object.assign(work[0], { status: 'done', updatedAt: now + 11000 })
      activities.push({ ...activities[0], id: 'lead-failed', actorAppId: 'lead', targetAppId: 'research', kind: 'reply', status: 'error', subject: 'Unknown error', createdAt: now + 14000 })
      Object.assign(tasks[0], { subtasks: { done: 2, open: 0 }, failure: { appId: 'lead', activityId: 'lead-failed', reason: 'Unknown error' }, lastActivityAt: now + 16000 })
    } else if (failedTurn) {
      activities.push({ ...activities[0], id: 'quota', kind: 'reply', status: 'error', subject: '429 rate limit', body: '429 rate limit', createdAt: now + 14000 })
      if (failedTurn === 'model') {
        Object.assign(tasks[0], { failure: { appId: 'research', activityId: 'quota', reason: '429 rate limit' } })
        if (temporaryParticipants) {
          const quota = activities[activities.length - 1]
          activities.push(
            { ...quota, id: 'lead-service', actorAppId: 'lead', targetAppId: 'research', subject: '503 service unavailable', body: '503 service unavailable' },
            { ...quota, id: 'remote-quota', actorAppId: 'remote' },
            { ...quota, id: 'temporary-quota', actorAppId: 'temporary-remote' })
        }
      } else {
        const report = { ...activities[0], id: 'lost-report', kind: 'message', status: 'undelivered', correlationId: 'report', createdAt: now + 14100 }
        activities.push(report, { ...report, id: 'received', body: null, actorAppId: 'lead', targetAppId: 'research', kind: 'reply', status: 'ok', createdAt: now + 16000 })
        Object.assign(work[0], { createdByAppId: 'lead', status: 'done', updatedAt: now + 15000 })
        Object.assign(tasks[0], { subtasks: { done: 2, open: 0 }, failure: { appId: 'research', activityId: 'quota', reason: '429 rate limit' }, lastActivityAt: now + 15000 })
      }
    }
    const findings = [{ id: 'finding-1', teamId: team.id, epochId: 'epoch-0', appId: 'research', ref: 'research-notes.md', content: 'Evidence and source links', createdAt: now }]
    const detail = { team, members, roster, edges: [], tasks: work, findings, activities, pendingEscalations: decision ? [{ entryId: 'decision-1', epochId: 'epoch-0', appId: 'lead', memberName: 'Lead', question: 'Approve the research scope?', entry: { id: 'decision-1', appId: 'lead', type: 'escalation', ts: now, content: { question: 'Approve the research scope?', choices: ['Approve scope', 'Revise scope'], teamContext: { teamId: team.id, epochId: 'epoch-0' } } } }] : [], checks: [] }
    const temporaryDecision = { id: 'temporary-decision', appId: 'temporary', type: 'escalation', ts: now, userResponse: undefined as any, content: { question: 'Approve this investigation?', choices: ['Approve investigation', 'Revise investigation'], teamContext: { teamId: team.id, epochId: 'epoch-0' } } }
    if (decision === 'other-tasks') {
      detail.pendingEscalations = tasks.slice(1).map(({ epochId, label }) => {
        const question = `Approve ${label}?`
        const entryId = `decision-${epochId}`
        return { entryId, epochId, appId: 'research', memberName: 'Research', question, entry: { id: entryId, appId: 'research', type: 'escalation', ts: now, content: { question, choices: ['Approve', 'Revise'], teamContext: { teamId: team.id, epochId } } } }
      })
    }
    if (temporaryParticipants) Object.assign(detail, { pendingEscalations: [{ entryId: temporaryDecision.id, appId: 'temporary', epochId: 'epoch-0', memberName: 'Investigator', question: temporaryDecision.content.question, entry: temporaryDecision }] })
    if (remoteDecision === 'with-check') Object.assign(detail, { checks: [
      { id: 'check-1', epochId: 'epoch-0', createdByMemberName: 'Lead', targetMemberName: 'Remote Analyst', instruction: 'Review outstanding evidence.', schedule: { kind: 'every', every: '2h' }, reachable: false, targetOwner: 'Taylor', runCount: 3, lastRunAt: now },
      { id: 'check-2', epochId: 'epoch-1', createdByMemberName: 'Lead', targetMemberName: 'Lead', instruction: 'Check release notes.', schedule: { kind: 'every', every: '1d' }, reachable: true, runCount: 0 },
    ] })
    if (legacyRecovery) Object.assign(detail, { legacyCoordinator: legacyRecovery })
    if (legacyRecovery?.repairDeferred) Object.assign(team, { coordinatorConversationId: 'source-conversation' })
    const apps = roster.filter(member => member.sameMachine).map(member => ({ id: member.appId, spaceId: 'halo-temp', status: 'active', permissions: { granted: [], denied: [] }, installedAt: now, userConfig: {}, userOverrides: {}, spec: { name: member.memberName, type: 'automation', version: '1.0.0', description: 'Renderer fixture', system_prompt: 'Fixture', subscription: [], config_schema: [] } }))
    const bind = (channel: string, handler: (...args: any[]) => unknown) => {
      ipcMain.removeHandler(channel)
      ipcMain.handle(channel, (_event, ...args) => handler(...args))
    }
    bind('app:list', () => ({ success: true, data: apps }))
    if (goalFreeCreation) {
      const captures: unknown[] = []
      ;(globalThis as any).goalFreeTeamCreationInputs = captures
      bind('team:create', ({ input }) => {
        captures.push(input)
        Object.assign(team, { name: input.name, goal: input.goal })
        return { success: true, data: team }
      })
    }
    bind('team:list', () => ({ success: true, data: [{ ...team, memberCount: roster.length, hasWaitingUser: false, updatedAt: now, localMembers: roster.filter(member => member.sameMachine), roster }] }))
    bind('team:get-detail', () => ({ success: true, data: provenanceMessages ? { ...detail, viewerNodeId: 'viewer' } : detail }))
    const dismissFailure = (activityId: string, subject: string) => {
      const failure = activities.find(row => row.id === activityId && row.status === 'error')
      if (!failure) throw new Error('Unexpected failure target')
      const { teamId, epochId } = failure
      Object.assign(failure, { failureIgnored: true })
      const next = activities.find(row => row.epochId === epochId && row.status === 'error' && !('failureIgnored' in row))
      Object.assign(tasks[0], { failure: next && { appId: next.actorAppId, activityId: next.id, reason: next.subject } })
      const activity = {
        id: `ignored-${activityId}`, teamId, epochId, actorAppId: failure.actorAppId, targetAppId: null,
        kind: 'decision', status: null, subject, body: null, refId: activityId, correlationId: `failure-ignored:${activityId}`, createdAt: now + 20000,
      }
      for (const win of BrowserWindow.getAllWindows()) win.webContents.send('team:blackboard', { teamId, epochId, kind: 'activity', activity })
    }
    if (failedTurn === 'model') bind('team:ignore-failure', ({ teamId, epochId, activityId }) => {
      if (teamId !== team.id || epochId !== 'epoch-0' || activityId !== 'quota') throw new Error('Unexpected failure target')
      return new Promise(resolve => {
        ;(globalThis as any).completeIgnore = (success: boolean) => {
          delete (globalThis as any).completeIgnore
          if (success) dismissFailure(activityId, '')
          resolve({ success })
        }
      })
    })
    if (stoppedModels) {
      Object.assign(tasks[0], { waitingUser: true, waitingForMe: true })
      let rejectOnce = true
      bind('team:ignore-failure', ({ teamId, epochId, activityId }) => {
        const task = tasks.find(row => row.epochId === epochId && row.teamId === teamId)
        if (!task || (task as any).failure?.activityId !== activityId) throw new Error('Unexpected failure target')
        if (activityId === 'failed-3' && rejectOnce) {
          rejectOnce = false
          return { success: false }
        }
        const failure = activityId === 'failed-2' ? { appId: 'lead', activityId: 'new-error', reason: 'New connection error' } : undefined
        Object.assign(task, { failure })
        const activity = { teamId, epochId, kind: 'decision', status: null, refId: activityId, correlationId: `failure-ignored:${activityId}` }
        for (const win of BrowserWindow.getAllWindows()) win.webContents.send('team:blackboard', { teamId, epochId, kind: 'activity', activity })
        return { success: true }
      })
    }
    const modelChecks: string[][] = (globalThis as any).modelChecks = []
    if (failedTurn === 'model') bind('team:check-models', ({ teamId, epochId, activityIds }) => {
      if (teamId !== team.id || epochId !== 'epoch-0') throw new Error('Unexpected model check')
      modelChecks.push([...activityIds].sort())
      return new Promise(resolve => {
        ;(globalThis as any).completeModelCheck = (verified: string[]) => {
          delete (globalThis as any).completeModelCheck
          for (const id of activityIds) if (verified.includes(id)) dismissFailure(id, 'Model connection verified')
          resolve({ success: true, data: activityIds.every((id: string) => verified.includes(id)) })
        }
      })
    })
    bind('team:list-conversations', (_teamId, query) => ({ success: true, data: query?.epochIds ? tasks.filter(task => query.epochIds.includes(task.epochId)) : tasks }))
    bind('team:list-native-tasks', (input = {}) => {
      const sourceOf = (kind: string) => kind === 'im' ? 'im' : kind === 'run' ? 'schedule' : undefined
      const available = tasks.filter(task => !input.sidebarExclude?.includes(task.epochId))
      const sources = ['schedule', 'im'].flatMap(source => {
        const count = available.filter(task => sourceOf(task.kind) === source).length
        return count ? [{ teamId: team.id, source, count, lastActivityAt: now, state: decision ? 'waiting' : 'idle' }] : []
      })
      const rows = input.epochIds ? tasks.filter(task => input.epochIds.includes(task.epochId))
        : input.sidebarCandidates ? available : available.filter(task => sourceOf(task.kind) === input.source?.source)
      return { success: true, data: {
        items: rows.map(task => ({ ...task, teamName: team.name, spaceId: team.owningSpaceId })),
        sources: input.sidebar && !input.source ? sources : undefined, nextCursor: null,
      } }
    })
    bind('team:list-epochs', () => ({ success: true, data: [] }))
    const reads = { board: 0, roster: 0 }
    ;(globalThis as any).workbenchReads = reads
    const rosterFor = (epochId: string) => ({ members: epochId === 'epoch-0' ? [...members, ...taskMembers] : members, roster: epochId === 'epoch-0' ? [...roster, ...taskRoster] : roster })
    bind('team:epoch-board', ({ epochId }) => {
      reads.board++
      return { success: true, data: { epoch: { id: epochId, teamId: team.id }, ...rosterFor(epochId), tasks: work.filter(row => row.epochId === epochId), findings: findings.filter(row => row.epochId === epochId), activities: activities.filter(row => row.epochId === epochId) } }
    })
    bind('team:epoch-roster', ({ epochId }) => { reads.roster++; return { success: true, data: rosterFor(epochId) } })
    bind('team:epoch-artifacts', ({ epochId }) => ({ success: true, data: epochId === 'epoch-0' ? [{ memberName: 'Research', artifacts: [{ name: 'research-notes.md', path: '/tmp/halo-render-fixture/research-notes.md' }] }] : [] }))
    let researchEngaged = false
    bind('team:chat-messages', ({ appId, epochId }) => {
      if (temporaryParticipants && epochId === 'epoch-0' && (appId === 'temporary' || appId === 'temporary-remote')) return { success: true, data: [
        { id: `${appId}-request`, role: 'user', content: 'Inspect this task only.', timestamp: new Date(now).toISOString(), metadata: { teamTriggerKind: 'human_message' } },
        { id: `${appId}-answer`, role: 'assistant', content: `${appId} evidence for Product research.`, timestamp: new Date(now + 100).toISOString(), metadata: { teamTriggerKind: 'human_message' } },
      ] }
      if (readonlyKind === 'run' && appId === 'lead') return { success: true, data: [
        { id: `report-${epochId}`, role: 'assistant', content: epochId === 'epoch-0' ? 'Yesterday’s research report.' : 'Today’s release report.',
          timestamp: new Date(epochId === 'epoch-0' ? now - 86_400_000 : now).toISOString(), metadata: { teamTriggerKind: 'run_start' } },
      ] }
      if (historyFailure && epochId === 'epoch-0' && appId === 'lead') { historyFailure = false; return { success: false, error: 'Fixture history unavailable' } }
      if (collaborationJourney && appId === 'research' && epochId === 'epoch-0') return { success: true, data: [
        { id: 'research-request', role: 'user', content: '[Team message from Lead] Investigate the product.', timestamp: new Date(now).toISOString(), metadata: { teamTriggerKind: 'message', correlationId: 'journey-request' } },
        { id: 'research-internal', role: 'assistant', content: 'Research completed before any human contacted me.', timestamp: new Date(now + 1000).toISOString(), metadata: { teamTriggerKind: 'message' } },
        ...(researchEngaged ? [
          { id: 'research-human', role: 'user', content: 'Explain your findings to me.', timestamp: new Date(now + 18000).toISOString(), metadata: { teamTriggerKind: 'human_message' } },
          { id: 'research-human-answer', role: 'assistant', content: 'Here is the explanation you requested.', timestamp: new Date(now + 19000).toISOString(), metadata: { teamTriggerKind: 'human_message' } },
          { id: 'research-system', role: 'user', content: '[System] Source validation finished.', timestamp: new Date(now + 20000).toISOString(), metadata: { teamTriggerKind: 'member_stopped' } },
          { id: 'research-followup', role: 'assistant', content: 'I have also validated those findings for you.', timestamp: new Date(now + 21000).toISOString(), metadata: { teamTriggerKind: 'member_stopped' } },
        ] : []),
      ] }
      return { success: true, data: appId === 'lead' && epochId === 'epoch-0' ? [
      { id: 'human-1', role: 'user', content: 'Please research this product.', timestamp: new Date(now - 2000).toISOString(), metadata: { teamTriggerKind: 'human_message' } },
      { id: 'assistant-1', role: 'assistant', content: 'I will coordinate the research.', timestamp: new Date(now - 1000).toISOString(), metadata: { teamTriggerKind: 'human_message' } },
      ...(collaborationJourney ? [
        { id: 'lead-reply-input', role: 'user', content: '[Team message from Research] The investigation is complete.', timestamp: new Date(now + 12000).toISOString(), metadata: { teamTriggerKind: 'message', correlationId: 'journey-reply' } },
        { id: 'lead-final', role: 'assistant', content: 'Final research conclusion after consulting Research.', timestamp: new Date(now + 12500).toISOString(), metadata: { teamTriggerKind: 'message' } },
      ] : []),
      ...(provenanceMessages ? [
        { id: 'stopped-system', role: 'user', content: '[System] A teammate stopped its work. Internal notification.\n' + 'The assigned review has stopped. '.repeat(6) + 'End of internal notification.', timestamp: new Date(now + 13000).toISOString(), metadata: { teamTriggerKind: 'member_stopped' } },
        { id: 'stopped-report', role: 'assistant', content: 'Internal response to the teammate stopping.', timestamp: new Date(now + 14000).toISOString() },
        { id: 'human-system-quote', role: 'user', content: '[System] This is my literal message, not a system event.', timestamp: new Date(now + 15000).toISOString(), metadata: { teamTriggerKind: 'human_message' } },
        { id: 'human-legacy-quote', role: 'user', content: '[System] This older human message has no origin metadata.', timestamp: new Date(now + 16000).toISOString() },
        { id: 'human-quote-answer', role: 'assistant', content: 'Your literal message is preserved.', timestamp: new Date(now + 17000).toISOString() },
        { id: 'incoming-unsigned', role: 'user', content: 'Check the source numbers.', timestamp: new Date(now + 18000).toISOString(), metadata: { teamTriggerKind: 'human_message', remoteTeamInput: true } },
        { id: 'incoming-named', role: 'user', content: 'Compare the totals.', timestamp: new Date(now + 19000).toISOString(), metadata: { teamTriggerKind: 'human_message', teamInputAuthor: { nodeId: 'other', displayName: 'Operator A' } } },
      ] : []),
    ] : [] }
    })
    bind('app:chat-session-state', () => ({ success: true, data: null }))
    const questions = detail.pendingEscalations.map(({ entry }) => entry)
    bind('app:respond-escalation', ({ appId, escalationId, response }) => {
      const entry = questions.find(item => item.appId === appId && item.id === escalationId)
      if (!entry || !detail.pendingEscalations.some(item => item.entryId === escalationId)) return { success: false, error: 'Unknown or resolved question' }
      Object.assign(entry, { userResponse: response })
      detail.pendingEscalations = detail.pendingEscalations.filter(item => item.entryId !== escalationId)
      return { success: true, data: entry }
    })
    if (temporaryParticipants || decision) bind('app:get-activity', ({ appId, options }) => ({ success: true, data: questions.filter(item => item.appId === appId && item.content.teamContext.epochId === options?.epochId) }))
    bind('app:chat-status', () => ({ success: true, data: { isGenerating: false } }))
    const notifyTasks = () => {
      for (const window of BrowserWindow.getAllWindows()) window.webContents.send('team:updated', { teamId: team.id, changed: ['conversations'] })
    }
    const submission = { opened: [] as string[], sent: [] as Array<{ appId: string; epochId: string; message: string }> }
    if (allowCreate) (globalThis as any).workbenchSubmission = submission
    bind('team:open-conversation', ({ title, memberAppId }) => {
      if (!allowCreate) throw new Error('Changing members must not create a conversation')
      if (memberAppId !== team.leadAppId) throw new Error('The first message must address the selected lead')
      const epochId = `created-${tasks.length}`
      submission.opened.push(epochId)
      tasks.push({ ...tasks[1], epochId, workItemId: epochId, label: title, lastActivityAt: Date.now() })
      notifyTasks()
      return { success: true, data: { epochId } }
    })
    bind('team:archive-conversation', ({ epochId, expectedEnd }) => {
      const task = tasks.find(item => item.epochId === epochId)
      if (!task) return { success: false, error: 'Unknown fixture task' }
      if (expectedEnd !== undefined) return { success: expectedEnd === Reflect.get(task, 'finishedAt') }
      Object.assign(task, { completed: true, finishedAt: Date.now(), endedManually: true, endedByMe: true })
      notifyTasks()
      if (endable === 'lost-receipt') return new Promise(resolve => {
        ;(globalThis as any).loseEndReceipt = () => resolve({ success: false, error: 'Task end failed: timeout' })
      })
      return { success: true }
    })
    bind('team:rename-conversation', ({ epochId, title }) => {
      const task = tasks.find(item => item.epochId === epochId)
      if (!task) return { success: false, error: 'Unknown fixture task' }
      task.label = title
      notifyTasks()
      return { success: true }
    })
    bind('app:chat-send', async ({ conversationId, appId, message }) => {
      const teamContext = tasks.find(task => conversationId === `app-chat:${appId}:team:${team.id}:${task.epochId}`)
      if (!teamContext) throw new Error('Unknown fixture team session')
      if (allowCreate) submission.sent.push({ appId, epochId: teamContext.epochId, message })
      if (collaborationJourney && appId === 'research' && teamContext.epochId === 'epoch-0' && message === 'Explain your findings to me.') {
        researchEngaged = true
        for (const window of BrowserWindow.getAllWindows()) window.webContents.send('team:member-history', { teamId: team.id, epochId: teamContext.epochId, appId })
      }
      if (sendFailure) {
        sendFailure = false
        // Release the rejection at a specific member selection, independent of renderer speed.
        await new Promise<void>(resolve => {
          ;(globalThis as any).pendingWorkbenchSend = { appId, message, epochId: teamContext.epochId, rejectSend: resolve }
        })
        return { success: false, error: 'Fixture send rejected' }
      }
      return { success: true, data: { conversationId } }
    })
  }, options)
  await page.evaluate(() => {
    localStorage.setItem('halo-locale', 'en')
    const preferences = JSON.parse(localStorage.getItem('halo-team-view-prefs') || '{"state":{}}')
    preferences.state = {
      ...preferences.state,
      defaultMemberByTeam: { ...preferences.state?.defaultMemberByTeam, 'render-team': 'lead' },
      memberByTask: { ...preferences.state?.memberByTask, 'render-team': {} },
      taskByTeam: { ...preferences.state?.taskByTeam, 'render-team': null },
    }
    localStorage.setItem('halo-team-view-prefs', JSON.stringify(preferences))
  })
  await page.reload()
  await navigateToApps(page)
  await page.getByRole('button', { name: /^Teams\b|^团队/ }).click()
  await page.getByRole('button', { name: /Workbench review/ }).click()
  await page.setViewportSize({ width: 1440, height: 1000 })
  // Opening task details also reads member histories; leave the first read to the conversation.
  if (options.legacyRecovery || options.stoppedModels || options.endable || options.historyFailure) return
  const taskRow = page.getByRole('button', { name: /Product research/ }).first()
  await expect(taskRow).toBeVisible()
  await taskRow.click()
  if (options.ownCount !== 0) {
    await expect(page.getByRole('region', { name: 'Task details', exact: true }).getByRole('heading', { name: 'Product research', exact: true })).toBeVisible()
  }
}

/**
 * Conversations live on the homepage; the team page only watches. Opens the seeded
 * team's task there and returns its room.
 */
export async function openTaskConversation(page: Page, label = 'Product research') {
  await page.getByRole('button', { name: 'Conversation', exact: true }).first().click()
  await openHomepageTeamGroup(page)
  await page.getByRole('button', { name: label, exact: true }).click()
  const room = page.getByRole('region', { name: 'Conversation', exact: true })
  await expect(room).toHaveCount(1)
  return room
}

/** The seeded team's group in the homepage list, opened: teams have a section of their own. */
export async function openHomepageTeamGroup(page: Page) {
  const section = page.getByRole('button', { name: 'Teams', exact: true })
  if (await section.getAttribute('aria-expanded') === 'false') await section.click()
  const group = page.getByRole('button', { name: 'Workbench review', exact: true })
  if (await group.getAttribute('aria-expanded') !== 'true') await group.click()
}
