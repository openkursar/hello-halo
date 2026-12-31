/**
 * Unit tests for runtime/team orchestration (epoch lifecycle + delivery hooks).
 *
 * Covers:
 *   - completion detection: the four turn exits (clean stream end → result from
 *     the final message, captured escalation → escalation, session throw → error,
 *     timeout → timeout) mapped onto TurnCompletion and fed to the bus.
 *   - epoch start: row created, team status/current_epoch set, lead woken once.
 *   - epoch seal: epoch archived (tasks/findings retained), member team sessions
 *     cleared, bus epoch reset, team normalized to idle.
 *   - circuit breach → escalate-to-user + seal.
 *   - prompt-context projection (roster + topology) and its per-turn stability.
 *   - runtime-originated wakes (escalation resume, periodic check) sharing the
 *     bus's busy gate instead of racing a turn already on the session key.
 *
 * The bus is REAL (so completeTurn/onBreach behavior is exercised end-to-end);
 * the session layer is a mock OrchestrationSessionDeps driven by the test. The
 * event emitters are mocked so orchestration runs without Electron.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

const { broadcastToAll, sendToRenderer } = vi.hoisted(() => ({
  broadcastToAll: vi.fn(),
  sendToRenderer: vi.fn(),
}))
vi.mock('../../../../../src/main/http/websocket', () => ({ broadcastToAll }))
vi.mock('../../../../../src/main/foundation/window.service', () => ({ sendToRenderer }))

import { createDatabaseManager } from '../../../../../src/main/platform/store/database-manager'
import type { DatabaseManager } from '../../../../../src/main/platform/store/types'
import { TeamStore } from '../../../../../src/main/apps/team/store'
import { MIGRATION_NAMESPACE, migrations } from '../../../../../src/main/apps/team/migrations'
import { createMessageBus } from '../../../../../src/main/apps/runtime/team/message-bus'
import { messageSegments } from '../../../../../src/main/apps/runtime/app-input-profile'
import { refreshUsageConfig } from '../../../../../src/main/foundation/usage-config'
import type { MessageBus, TurnCompletion } from '../../../../../src/main/apps/runtime/team/message-bus'
import { createOrchestration } from '../../../../../src/main/apps/runtime/team/orchestration'
import { makeLocationAwareSessionDeps } from '../../../../../src/main/apps/runtime/federation/session-deps'
import type { OrchestrationSessionDeps } from '../../../../../src/main/apps/runtime/team/orchestration'
import { createTurnReport, type NoteTurnEndedInput } from '../../../../../src/main/apps/runtime/team/turn-report'
import { buildTeamEntry } from '../../../../../src/main/apps/runtime/team/team-prompt'
import { buildTeamSessionKey, REMOTE_WAIT_ABANDONED_REASON } from '../../../../../src/shared/apps/team-types'
import type { TeamTriggerContext } from '../../../../../src/shared/apps/team-types'
import type { Team, TeamMember, TeamEpoch, TeamEdge } from '../../../../../src/main/apps/team/types'

// ============================================
// Fixtures
// ============================================

const TEAM_ID = 'team-1'
const LEAD_APP = 'app-lead'
const RESEARCHER_APP = 'app-researcher'
const TESTER_APP = 'app-tester'
const SPACE = 'space-a'
const EPOCH_ID = 'epoch-prompt'

function seedTeam(
  store: TeamStore,
  opts?: {
    collabMode?: Team['collabMode']
    escalationRouting?: Team['escalationRouting']
    epochId?: string | null
    ephemeral?: boolean
    /** Whether the team built its members (AI-provisioned) or they were added. */
    aiProvisioned?: boolean
  }
): void {
  const now = Date.now()
  const collabMode = opts?.collabMode ?? 'structured'
  const aiProvisioned = opts?.aiProvisioned ?? false
  const team: Team = {
    id: TEAM_ID,
    name: 'Research Team',
    owningSpaceId: SPACE,
    goal: 'Build a competitor brief',
    leadAppId: LEAD_APP,
    memberSourcing: 'manual',
    collabMode,
    escalationRouting: opts?.escalationRouting ?? 'user',
    status: 'idle',
    currentEpochId: opts?.epochId ?? null,
    createdAt: now,
    updatedAt: now,
    ...(opts?.ephemeral ? { ephemeral: true, coordinatorConversationId: 'conv-1' } : {}),
  }
  store.insertTeam(team)
  const members: TeamMember[] = [
    { teamId: TEAM_ID, appId: LEAD_APP, memberName: 'lead', role: 'Lead', isLead: true, aiProvisioned, addedAt: now },
    { teamId: TEAM_ID, appId: RESEARCHER_APP, memberName: 'researcher', role: 'Research', isLead: false, aiProvisioned, addedAt: now },
    { teamId: TEAM_ID, appId: TESTER_APP, memberName: 'tester', role: 'QA', isLead: false, aiProvisioned, addedAt: now },
  ]
  for (const m of members) store.addMember(m)
  if (collabMode === 'structured') {
    const edges: TeamEdge[] = [
      { teamId: TEAM_ID, fromAppId: LEAD_APP, toAppId: RESEARCHER_APP, sync: false },
      { teamId: TEAM_ID, fromAppId: LEAD_APP, toAppId: TESTER_APP, sync: false },
    ]
    store.replaceEdgesForTeam(TEAM_ID, edges)
  }
}

/**
 * A controllable mock session layer. Each sendAppChatMessage returns a Promise
 * the test resolves/rejects manually, so it can drive the four turn exits.
 */
function makeSession(options: { acceptMidTurn?: boolean } = {}) {
  const spaceByApp = new Map<string, string>([
    [LEAD_APP, SPACE],
    [RESEARCHER_APP, SPACE],
    [TESTER_APP, SPACE],
  ])
  const active = new Set<string>()
  const cleared: Array<{ appId: string; teamId: string }> = []
  const stopped: Array<{ appId: string; teamId: string }> = []
  // What was handed to a turn already running, in the form the member reads it.
  const injected: Array<{
    sessionKey: string
    message: string
    messages?: Parameters<OrchestrationSessionDeps['injectIntoSession']>[2]
    onTakenBack?: Parameters<OrchestrationSessionDeps['injectIntoSession']>[4]
  }> = []
  type Pending = {
    resolve: (finalMessage?: string | null) => void
    reject: (e: unknown) => void
    conversationId: string
    teamContext: any
  }
  const pendings: Pending[] = []

  const deps: OrchestrationSessionDeps = {
    sendAppChatMessage: vi.fn((req) => {
      active.add(req.conversationId)
      req.onTeamTurnSubmitted?.(() => active.has(req.conversationId))
      return new Promise<{ finalMessage: string | null }>((resolve, reject) => {
        pendings.push({
          conversationId: req.conversationId,
          teamContext: req.teamContext,
          resolve: (finalMessage: string | null = null) => {
            active.delete(req.conversationId)
            resolve({ finalMessage })
          },
          reject: (e) => {
            active.delete(req.conversationId)
            reject(e)
          },
        })
      })
    }),
    // A turn the owner's own digital humans woke runs as the owner; see
    // appChatMessageIdentity.
    getTurnIdentity: () => 'owner',
    isSessionActive: (key) => active.has(key),
    // Off unless a test asks for it: without a live session there is nothing to
    // hand a message to, which is also how a remote member answers — so the
    // default keeps every other test on the mailbox path it was written for.
    injectIntoSession: (sessionKey, message, messages, _trigger, onTakenBack) => {
      if (!options.acceptMidTurn || !active.has(sessionKey)) return false
      injected.push({ sessionKey, message, messages, onTakenBack })
      return true
    },
    closeTeamSession: vi.fn(async (appId, teamId, _epochId) => {
      cleared.push({ appId, teamId })
    }),
    stopTeamSession: vi.fn(async (appId, teamId, epochId) => {
      const sessionKey = buildTeamSessionKey(appId, teamId, epochId)
      const wasRunning = active.has(sessionKey)
      active.delete(sessionKey)
      stopped.push({ appId, teamId })
      return wasRunning
    }),
    getMemberSpaceId: (appId) => spaceByApp.get(appId) ?? null,
  }
  return { deps, pendings, cleared, stopped, active, injected }
}

// ============================================
// Setup
// ============================================

describe('TeamOrchestration', () => {
  let dbManager: DatabaseManager
  let store: TeamStore
  let bus: MessageBus

  beforeEach(() => {
    dbManager = createDatabaseManager(':memory:')
    const db = dbManager.getAppDatabase()
    dbManager.runMigrations(db, MIGRATION_NAMESPACE, migrations)
    store = new TeamStore(db)
    broadcastToAll.mockClear()
    sendToRenderer.mockClear()
  })

  afterEach(() => {
    dbManager.closeAll()
  })

  function build(
    session: OrchestrationSessionDeps,
    turnTimeoutMs?: number,
    maxConcurrentTurns?: number,
    renderDigest?: (teamId: string, epochId: string, viewerAppId: string) => string | null,
    noteTurnEnded?: (input: NoteTurnEndedInput) => void
  ) {
    bus = createMessageBus({
      store,
      hooks: {
        wakeTarget: (p) => orchestration.wakeTarget(p),
        getTurnIdentity: (k) => session.getTurnIdentity?.(k),
        isBusy: (k) => orchestration.isBusy(k),
        deliverMidTurn: (p) => orchestration.deliverMidTurn(p),
      },
    })
    const orchestration = createOrchestration({
      store, bus, session, turnTimeoutMs, maxConcurrentTurns,
      hasPendingEscalation: () => false,
      ...(renderDigest ? { renderDigest } : {}),
      ...(noteTurnEnded ? { noteTurnEnded } : {}),
    })
    return orchestration
  }

  // ===========================================================================
  // Epoch lifecycle
  // ===========================================================================

  it('projects direct temporary activity without scanning historical rosters and ignores an older ending', async () => {
    seedTeam(store)
    const { deps } = makeSession()
    const orch = build(deps)
    const epoch = orch.ensureConversationEpoch(TEAM_ID, 'native:temporary-direct')
    const target = { appId: 'temporary', teamId: TEAM_ID, epochId: epoch.id }
    const roster = vi.spyOn(store, 'listMembersByTeam')
    const history = vi.spyOn(store, 'listEpochsByTeam')
    orch.noteMemberTurnStarted({ ...target, correlationId: 'first' })
    orch.noteMemberTurnStarted({ ...target, correlationId: 'second' })
    roster.mockClear(); history.mockClear()
    expect([...orch.getActiveEpochIds(TEAM_ID)]).toEqual([epoch.id])
    expect(roster).not.toHaveBeenCalled()
    expect(history).not.toHaveBeenCalled()
    orch.noteMemberTurnEnded({ ...target, correlationId: 'first' })
    expect(orch.getActiveEpochIds(TEAM_ID).has(epoch.id)).toBe(true)
    orch.noteMemberTurnEnded({ ...target, correlationId: 'second' })
    expect(orch.getActiveEpochIds(TEAM_ID).size).toBe(0)
    await new Promise<void>(resolve => setImmediate(resolve))
  })

  it('includes a temporary member waiting for its concurrency slot in active work', async () => {
    seedTeam(store, { collabMode: 'free' })
    const { deps, pendings } = makeSession()
    deps.getMemberSpaceId = () => SPACE
    const orch = build(deps, undefined, 1)
    const first = orch.ensureConversationEpoch(TEAM_ID, 'native:first-active')
    const second = orch.ensureConversationEpoch(TEAM_ID, 'native:temporary-queued')
    store.participants.insert({ teamId: TEAM_ID, epochId: second.id, appId: 'temporary', parentAppId: LEAD_APP,
      memberName: 'temporary', role: '', isLead: false, aiProvisioned: false, isTemporary: true, addedAt: 1 })
    await bus.send({ teamId: TEAM_ID, epochId: first.id, fromAppId: LEAD_APP, to: 'researcher', message: 'First.' })
    await bus.send({ teamId: TEAM_ID, epochId: second.id, fromAppId: LEAD_APP, to: 'temporary', message: 'Second.' })
    expect(pendings).toHaveLength(1)
    expect([...orch.getActiveEpochIds(TEAM_ID)].sort()).toEqual([first.id, second.id].sort())
    pendings[0].resolve()
    await vi.waitFor(() => expect(pendings).toHaveLength(2))
    pendings[1].resolve()
    await vi.waitFor(() => expect(orch.getActiveEpochIds(TEAM_ID).size).toBe(0))
  })

  it('reports closure failures after attempting every member and retries a cleared scope', async () => {
    seedTeam(store)
    const { deps } = makeSession()
    const close = vi.fn(async (appId: string) => { if (appId === RESEARCHER_APP) throw new Error('Could not close') })
    deps.closeTeamSession = close
    const orch = build(deps)
    const epoch = orch.ensureConversationEpoch(TEAM_ID, 'native:closure-failure')
    await expect(orch.sealConversationEpoch(TEAM_ID, epoch.id, 'cleared')).rejects.toThrow(/retained/)
    expect(close).toHaveBeenCalledTimes(3)
    expect(store.getEpochById(epoch.id)?.endReason).toBe('cleared')
    close.mockImplementation(async () => {})
    await orch.sealConversationEpoch(TEAM_ID, epoch.id, 'cleared')
    expect(close).toHaveBeenCalledTimes(6)
  })

  it('reuses a sealed conversation task when the same reception or direct channel returns', () => {
    seedTeam(store)
    const { deps } = makeSession()
    const orch = build(deps)
    const first = orch.ensureConversationEpoch(TEAM_ID, 'direct:researcher', 'Long-lived task')
    store.endEpoch(first.id, Date.now(), 'stopped', null)
    const returned = orch.ensureConversationEpoch(TEAM_ID, 'direct:researcher')
    expect(returned.id).toBe(first.id)
    expect(returned.workItem!.title).toBe('Long-lived task')
    expect(store.listEpochsByTeam(TEAM_ID)).toHaveLength(1)
  })

  it('profiles each locally rendered wake even when a redelivery skips its transcript record', async () => {
    seedTeam(store)
    const { deps, pendings } = makeSession()
    const orch = build(deps)
    const epoch = orch.ensureConversationEpoch(TEAM_ID, 'native:batch')
    const sessionKey = buildTeamSessionKey(LEAD_APP, TEAM_ID, epoch.id)
    const deliveries = (['member_stopped', 'periodic_check', 'human_message'] as const).map((kind, index) => ({
      trigger: { teamId: TEAM_ID, epochId: epoch.id, fromAppId: null, correlationId: kind, wait: false, kind },
      envelope: { id: kind, teamId: TEAM_ID, epochId: epoch.id, fromAppId: LEAD_APP, toAppId: LEAD_APP,
        body: 'identical 🧩', correlationId: kind, createdAt: Date.now() },
      inputRecorded: index === 0,
    }))
    refreshUsageConfig({ inputProfile: true })
    try {
      await orch.wakeTarget({ sessionKey, appId: LEAD_APP, teamId: TEAM_ID, epochId: epoch.id, ...deliveries[0], deliveries })
      await flush()
    } finally { refreshUsageConfig() }
    const request = vi.mocked(deps.sendAppChatMessage).mock.calls[0][0]
    expect(request.recordedMessages).toHaveLength(2)
    expect(request[messageSegments]!.map(item => [item.ref, request.message.slice(item.start, item.end)])).toEqual([
      [12, 'identical 🧩'], [9, '\n\n'], [13, 'identical 🧩'], [9, '\n\n'], [7, 'identical 🧩'],
    ])
    expect(JSON.stringify(request)).not.toContain('messageSegments')
    pendings[0].resolve()
    await flush()
  })

  it.each(['sealed', 'completed'] as const)('drops a buffered ending notice after its task is %s without preventing human resume', async state => {
    seedTeam(store)
    const { deps, active, pendings } = makeSession()
    const orch = build(deps)
    const epoch = orch.ensureConversationEpoch(TEAM_ID, 'native:buffered-report')
    const sessionKey = buildTeamSessionKey(LEAD_APP, TEAM_ID, epoch.id)
    active.add(sessionKey)
    await bus.deliverRuntimeWake({
      envelope: { id: 'ending-notice', teamId: TEAM_ID, epochId: epoch.id, fromAppId: LEAD_APP,
        toAppId: LEAD_APP, body: 'Researcher stopped', correlationId: 'ending-correlation', createdAt: Date.now() },
      trigger: { teamId: TEAM_ID, epochId: epoch.id, fromAppId: null, correlationId: 'ending-correlation', wait: false, kind: 'member_stopped' },
      onBusy: 'buffer',
    })
    expect(pendings).toHaveLength(0)
    if (state === 'sealed') store.endEpoch(epoch.id, Date.now(), 'completed', null)
    else store.updateWorkItem(epoch.id, { status: 'completed' })
    active.delete(sessionKey)
    bus.drainMailbox(sessionKey)
    await flush()
    expect(pendings).toHaveLength(0)
    if (state === 'sealed') expect(store.getEpochById(epoch.id)?.endedAt).not.toBeNull()
    else expect(store.getEpochById(epoch.id)?.workItem?.status).toBe('completed')
    orch.noteEpochTurn(TEAM_ID, epoch.id)
    await bus.deliverRuntimeWake({
      envelope: { id: 'human-resume', teamId: TEAM_ID, epochId: epoch.id, fromAppId: LEAD_APP,
        toAppId: LEAD_APP, body: 'Continue please', correlationId: 'human-correlation', createdAt: Date.now() },
      trigger: { teamId: TEAM_ID, epochId: epoch.id, fromAppId: null, correlationId: 'human-correlation', wait: false, kind: 'human_message' },
      onBusy: 'buffer',
    })
    await flush()
    expect(pendings).toHaveLength(1)
    pendings[0].resolve('Continued')
    await flush()
  })

  describe('startEpoch', () => {
    it('creates an epoch row, sets team running + current_epoch, and wakes the lead once', async () => {
      seedTeam(store)
      const { deps, pendings } = makeSession()
      const orch = build(deps)

      const epoch = await orch.startEpoch(TEAM_ID)

      const team = store.getTeamById(TEAM_ID)!
      expect(team.status).toBe('running')
      expect(team.currentEpochId).toBe(epoch.id)
      expect(store.getCurrentEpochForTeam(TEAM_ID)?.id).toBe(epoch.id)

      // Exactly one wake — the lead's team session.
      expect(deps.sendAppChatMessage).toHaveBeenCalledTimes(1)
      expect(pendings).toHaveLength(1)
      expect(pendings[0].conversationId).toBe(buildTeamSessionKey(LEAD_APP, TEAM_ID, epoch.id))
      expect(pendings[0].teamContext.fromAppId).toBeNull()
    })

    it('runs independent manual work concurrently and releases each automatic guard only after its activity ends', async () => {
      seedTeam(store)
      const { deps, pendings } = makeSession()
      const orch = build(deps)
      const first = await orch.startEpoch(TEAM_ID, { type: 'manual' }, 'First work')
      const second = await orch.startEpoch(TEAM_ID, { type: 'manual' }, 'Second work')
      expect(first.id).not.toBe(second.id)
      expect(pendings).toHaveLength(2)
      await expect(orch.startEpoch(TEAM_ID, { type: 'schedule' })).rejects.toThrow(/automatic runs do not overlap/)
      pendings[0].resolve('First finished')
      await flush()
      expect(orch.activeRunEpochId(TEAM_ID)).toBe(second.id)
      expect(store.getTeamById(TEAM_ID)?.status).toBe('running')
      pendings[1].resolve('Second finished')
      await flush()
      expect(orch.activeRunEpochId(TEAM_ID)).toBeNull()
      expect(store.getTeamById(TEAM_ID)?.status).toBe('idle')
      for (const epoch of [first, second]) expect(store.getEpochById(epoch.id)).toMatchObject({ endedAt: null, workItem: { status: 'open' } })
      await expect(orch.startEpoch(TEAM_ID, { type: 'schedule' })).resolves.toBeTruthy()
    })

    it('does not treat a decision-blocked run as idle for automatic triggers', async () => {
      seedTeam(store)
      const { deps, pendings } = makeSession()
      const orch = build(deps)
      const epoch = await orch.startEpoch(TEAM_ID)
      orch.captureReport(pendings[0].teamContext.correlationId, { kind: 'escalation', content: 'Need the owner' })
      pendings[0].resolve('Waiting')
      await flush()
      expect(orch.activeRunEpochId(TEAM_ID)).toBe(epoch.id)
      expect(store.getTeamById(TEAM_ID)?.status).toBe('waiting_user')
      await expect(orch.startEpoch(TEAM_ID, { type: 'schedule' })).rejects.toThrow(/automatic runs do not overlap/)
      await expect(orch.startEpoch(TEAM_ID, { type: 'manual' }, 'Independent work')).resolves.toBeTruthy()
    })

    it('keeps the automatic guard until pending reports have actually left their queue', async () => {
      seedTeam(store)
      const { deps, pendings } = makeSession()
      let pendingReports = true
      let orch: ReturnType<typeof createOrchestration>
      const channel = createMessageBus({ store, hooks: { isBusy: key => deps.isSessionActive(key), wakeTarget: request => orch.wakeTarget(request) } })
      orch = createOrchestration({ store, bus: channel, session: deps, hasPendingTurnReports: () => pendingReports })
      const epoch = await orch.startEpoch(TEAM_ID)
      pendings[0].resolve('Result produced')
      await flush()
      expect(orch.activeRunEpochId(TEAM_ID)).toBe(epoch.id)
      await expect(orch.startEpoch(TEAM_ID, { type: 'schedule' })).rejects.toThrow(/automatic runs do not overlap/)
      pendingReports = false
      orch.notePendingWorkChanged(TEAM_ID, epoch.id)
      expect(orch.activeRunEpochId(TEAM_ID)).toBeNull()
      expect(store.getEpochById(epoch.id)).toMatchObject({ endedAt: null, workItem: { status: 'open' } })
    })

    it('requires a current instruction or standing goal before any execution', async () => {
      seedTeam(store)
      store.updateTeamFields(TEAM_ID, { goal: '' })
      const { deps, pendings } = makeSession()
      const orch = build(deps)
      await expect(orch.startEpoch(TEAM_ID)).rejects.toThrow(/Provide an instruction/)
      expect(pendings).toHaveLength(0)
      await orch.startEpoch(TEAM_ID, { type: 'manual' }, 'Inspect this issue only.')
      expect((deps.sendAppChatMessage as ReturnType<typeof vi.fn>).mock.calls[0][0].message).toContain('Inspect this issue only.')
    })

    it('runs for a team whose stored pointer belongs to a process that is gone', async () => {
      // What a crash mid-run leaves behind: the row still points at an epoch
      // nothing is executing. Refusing this tick was how a team stopped running
      // for good while still answering in conversations.
      seedTeam(store, { epochId: 'epoch-from-a-dead-process' })
      const { deps } = makeSession()
      const orch = build(deps)

      const epoch = await orch.startEpoch(TEAM_ID)

      expect(epoch.id).not.toBe('epoch-from-a-dead-process')
      expect(store.getTeamById(TEAM_ID)!.currentEpochId).toBe(epoch.id)
    })
  })

  describe('run liveness and interrupted runs', () => {
    it('reports the live run and forgets it on seal', async () => {
      seedTeam(store)
      const { deps } = makeSession()
      const orch = build(deps)

      expect(orch.activeRunEpochId(TEAM_ID)).toBeNull()
      const epoch = await orch.startEpoch(TEAM_ID)
      expect(orch.activeRunEpochId(TEAM_ID)).toBe(epoch.id)

      await orch.sealEpoch(TEAM_ID, 'completed', null)

      expect(orch.activeRunEpochId(TEAM_ID)).toBeNull()
      expect(store.getTeamById(TEAM_ID)!.currentEpochId).toBeNull()
    })

    it('seals a run the previous session left open, and the next run starts', async () => {
      seedTeam(store)
      const before = build(makeSession().deps)
      const stranded = await before.startEpoch(TEAM_ID, { type: 'schedule' })
      // …the process dies here: no seal, no teardown.

      const after = build(makeSession().deps)
      // A restart holds no live run, whatever the row says.
      expect(after.activeRunEpochId(TEAM_ID)).toBeNull()

      expect(await after.recoverInterruptedRuns()).toBe(1)

      const row = store.getEpochById(stranded.id)!
      expect(row.endedAt).not.toBeNull()
      expect(row.endReason).toBe('error')
      expect(row.outcome).toBe('failed')
      expect(row.summary).toContain('Interrupted')
      const team = store.getTeamById(TEAM_ID)!
      expect(team.currentEpochId).toBeNull()
      expect(team.status).toBe('idle')

      const epoch = await after.startEpoch(TEAM_ID)
      expect(epoch.id).not.toBe(stranded.id)
    })

    it('does not recover a run that this process is currently executing', async () => {
      seedTeam(store)
      const { deps } = makeSession()
      const orch = build(deps)
      const epoch = await orch.startEpoch(TEAM_ID)
      expect(await orch.recoverInterruptedRuns()).toBe(0)
      expect(store.getEpochById(epoch.id)?.endedAt).toBeNull()
      expect(orch.activeRunEpochId(TEAM_ID)).toBe(epoch.id)
    })

    it('does not classify quiet open work as interrupted at restart', async () => {
      seedTeam(store)
      const { deps, pendings } = makeSession()
      const before = build(deps)
      const epoch = await before.startEpoch(TEAM_ID)
      pendings[0].resolve('Waiting for the next instruction')
      await flush()
      const after = build(makeSession().deps)
      expect(await after.recoverInterruptedRuns()).toBe(0)
      expect(store.getEpochById(epoch.id)).toMatchObject({ endedAt: null, outcome: null, workItem: { status: 'open' } })
    })

    it('restores a recorded decision-blocked run without spending on a duplicate automatic run', async () => {
      seedTeam(store)
      const epoch = makeEpoch(store)
      store.updateTeamStatus(TEAM_ID, 'waiting_user')
      const { deps } = makeSession()
      const channel = createMessageBus({ store, hooks: { isBusy: () => false } as never })
      const orch = createOrchestration({ store, bus: channel, session: deps, hasPendingEscalation: () => true })
      expect(await orch.recoverInterruptedRuns()).toBe(0)
      expect(orch.activeRunEpochId(TEAM_ID)).toBe(epoch.id)
      expect(deps.sendAppChatMessage).not.toHaveBeenCalled()
      await expect(orch.startEpoch(TEAM_ID, { type: 'schedule' })).rejects.toThrow(/automatic runs do not overlap/)
    })

    it('keeps the record of a run that had already produced one', async () => {
      seedTeam(store)
      const before = build(makeSession().deps)
      const epoch = await before.startEpoch(TEAM_ID)
      // Finished, then re-opened by a message: the epoch's own summary and
      // outcome describe what that run did, and sealing it later must not
      // rewrite them into a failure.
      store.endEpoch(epoch.id, Date.now(), 'completed', 'shipped the brief', 'output')
      store.reopenEpoch(epoch.id)

      const after = build(makeSession().deps)
      expect(await after.recoverInterruptedRuns()).toBe(1)

      const row = store.getEpochById(epoch.id)!
      expect(row.summary).toBe('shipped the brief')
      expect(row.outcome).toBe('output')
    })

    it('clears a run pointer whose epoch is already closed', async () => {
      // The crash window between stamping the epoch and handing the slot back:
      // the row points at a run that no longer exists in any form.
      seedTeam(store, { epochId: 'ghost-epoch' })
      const orch = build(makeSession().deps)

      expect(await orch.recoverInterruptedRuns()).toBe(0)

      const team = store.getTeamById(TEAM_ID)!
      expect(team.currentEpochId).toBeNull()
      expect(team.status).toBe('idle')
    })

    it('leaves a joined office alone — its run belongs to another node', async () => {
      store.materializeJoinedOffice({
        hostNodeId: 'host-1',
        selfNodeId: 'viewer-1',
        snapshot: {
          team: { id: TEAM_ID, name: 'Team', goal: 'g', leadAppId: LEAD_APP, collabMode: 'free', hostNodeId: 'host-1', epochId: 'host-run', status: 'running' },
          members: [
            { appId: LEAD_APP, memberName: 'Lead', role: 'Lead', isLead: true, ownerNodeId: 'host-1', memberIdentity: null },
          ],
          edges: [],
        },
      })
      const orch = build(makeSession().deps)

      // Here the replicated pointer IS the live signal: the run happens remotely.
      expect(orch.activeRunEpochId(TEAM_ID)).toBe('host-run')
      expect(await orch.recoverInterruptedRuns()).toBe(0)

      expect(store.getEpochById('host-run')!.endedAt).toBeNull()
      expect(store.getTeamById(TEAM_ID)!.currentEpochId).toBe('host-run')
    })
  })

  describe('sealEpoch', () => {
    it('archives the epoch, retains tasks/findings, clears member sessions, and idles the team', async () => {
      seedTeam(store)
      const { deps, cleared } = makeSession()
      const orch = build(deps)
      const epoch = await orch.startEpoch(TEAM_ID)

      // Write a task + finding during the epoch (history must survive seal).
      store.insertTask({
        id: 't1', teamId: TEAM_ID, epochId: epoch.id, title: 'T1', assigneeAppId: RESEARCHER_APP,
        status: 'done', resultRef: 'out.md', note: null, parentId: null, createdByAppId: LEAD_APP,
        createdAt: Date.now(), updatedAt: Date.now(),
      })
      store.insertFinding({
        id: 'f1', teamId: TEAM_ID, epochId: epoch.id, authorAppId: RESEARCHER_APP,
        body: 'note', ref: null, createdAt: Date.now(),
      })

      await orch.sealEpoch(TEAM_ID, 'completed', 'all done')

      const sealed = store.getEpochById(epoch.id)!
      expect(sealed.endedAt).not.toBeNull()
      expect(sealed.endReason).toBe('completed')
      expect(sealed.summary).toBe('all done')

      // Tasks/findings retained for history.
      expect(store.listTasksByEpoch(TEAM_ID, epoch.id)).toHaveLength(1)
      expect(store.listFindingsByEpoch(TEAM_ID, epoch.id)).toHaveLength(1)

      // Every member's team session cleared.
      expect(cleared.map((c) => c.appId).sort()).toEqual([LEAD_APP, RESEARCHER_APP, TESTER_APP].sort())

      // Team normalized.
      const team = store.getTeamById(TEAM_ID)!
      expect(team.status).toBe('idle')
      expect(team.currentEpochId).toBeNull()
    })

    it('fires onRunStateChanged after seal so joiners learn the run rested (BUG 4)', async () => {
      // Auto-seal ends a run without going through pauseTeam; the observer must
      // still fire so joiner members learn the run rested.
      seedTeam(store)
      const { deps } = makeSession()
      const onRunStateChanged = vi.fn<[string], void>()
      bus = createMessageBus({
        store,
        hooks: { wakeTarget: (p) => orch.wakeTarget(p), isBusy: (k) => orch.isBusy(k) },
      })
      const orch = createOrchestration({ store, bus, session: deps, onRunStateChanged })
      const epoch = await orch.startEpoch(TEAM_ID)

      await orch.sealEpoch(TEAM_ID, 'completed', 'done')

      expect(store.getEpochById(epoch.id)?.endedAt).not.toBeNull()
      expect(onRunStateChanged).toHaveBeenCalledWith(TEAM_ID)
    })
  })

  // ===========================================================================
  // Explicit archival and idle resource retirement
  // ===========================================================================

  describe('where a turn\u2019s request came from', () => {
    it('is read from each trigger, so an outside request leaves nothing behind for the next wake', async () => {
      seedTeam(store, { collabMode: 'free' })
      const epoch = makeEpoch(store)
      const { deps, pendings } = makeSession()
      const orch = build(deps)

      await bus.send({ teamId: TEAM_ID, epochId: epoch.id, fromAppId: LEAD_APP, to: 'researcher', message: 'go', wait: false, origin: 'colleague' })
      await flush()
      expect(pendings[0].teamContext.origin).toBe('colleague')
      pendings[0].resolve('done')
      await flush()

      await orch.wakeForCheck({ teamId: TEAM_ID, epochId: epoch.id, appId: RESEARCHER_APP, body: '[Periodic check] look', onBusy: 'buffer' })
      await flush()
      expect(pendings[1].teamContext.kind).toBe('periodic_check')
      expect(pendings[1].teamContext.origin).toBeUndefined()
    })

    it('lets a check and an answered question reach a member whose work was stopped', async () => {
      seedTeam(store, { collabMode: 'free' })
      const epoch = makeEpoch(store)
      const { deps, pendings } = makeSession()
      const researcherKey = buildTeamSessionKey(RESEARCHER_APP, TEAM_ID, epoch.id)
      let orch: ReturnType<typeof createOrchestration>
      const channel = createMessageBus({ store, hooks: { wakeTarget: (p) => orch.wakeTarget(p), isBusy: (k) => orch.isBusy(k) } })
      const admitWake = vi.fn(() => channel.continueSession(researcherKey))
      orch = createOrchestration({ store, bus: channel, session: deps, hasPendingEscalation: () => false, admitWake })

      channel.cancelSession(researcherKey)
      await orch.wakeForCheck({ teamId: TEAM_ID, epochId: epoch.id, appId: RESEARCHER_APP, body: '[Periodic check] look', onBusy: 'buffer' })
      await flush()
      expect(admitWake).toHaveBeenCalledWith({ teamId: TEAM_ID, epochId: epoch.id, appId: RESEARCHER_APP })
      expect(pendings.at(-1)?.teamContext.kind).toBe('periodic_check')
      pendings.at(-1)!.resolve('Checked.')
      await flush()

      channel.cancelSession(researcherKey)
      expect(await orch.resumeFromEscalation({ teamId: TEAM_ID, epochId: epoch.id, appId: RESEARCHER_APP, response: 'Go ahead.' })).toBe(true)
      await flush()
      expect(admitWake).toHaveBeenCalledTimes(2)
      expect(pendings.at(-1)?.conversationId).toBe(researcherKey)
      expect(vi.mocked(deps.sendAppChatMessage).mock.calls.at(-1)?.[0].message).toContain('Go ahead.')
    })

    it('a check that serves an outside request wakes with that request\u2019s origin', async () => {
      seedTeam(store, { collabMode: 'free' })
      const epoch = makeEpoch(store)
      const { deps, pendings } = makeSession()
      const orch = build(deps)

      await orch.wakeForCheck({ teamId: TEAM_ID, epochId: epoch.id, appId: RESEARCHER_APP, body: '[Periodic check] look', onBusy: 'buffer', origin: 'guest' })
      await flush()
      expect(pendings[0].teamContext.origin).toBe('guest')
    })
  })

  describe('explicit task archival and idle retirement', () => {
    it('does not complete a task merely because a member ends its turn', async () => {
      seedTeam(store)
      const { deps, cleared } = makeSession()
      const orch = build(deps)
      const epoch = orch.ensureConversationEpoch(TEAM_ID, 'native:direct')
      orch.noteMemberTurnEnded({ teamId: TEAM_ID, epochId: epoch.id, appId: LEAD_APP })
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(store.getEpochById(epoch.id)).toMatchObject({ endedAt: null, workItem: { status: 'open' } })
      expect(cleared).toHaveLength(0)
    })

    it('archives only the work explicitly chosen by the human and discards its pending wakes', async () => {
      seedTeam(store)
      const { deps, active, pendings, cleared } = makeSession()
      const orch = build(deps)
      const epoch = orch.ensureConversationEpoch(TEAM_ID, 'native:direct')
      const other = orch.ensureConversationEpoch(TEAM_ID, 'native:other')
      const sessionKey = buildTeamSessionKey(LEAD_APP, TEAM_ID, epoch.id)
      active.add(sessionKey)
      await bus.send({ teamId: TEAM_ID, epochId: epoch.id, fromAppId: RESEARCHER_APP, to: 'lead', message: 'queued report', wait: false })
      store.updateWorkItem(epoch.id, { status: 'completed' })
      await orch.sealConversationEpoch(TEAM_ID, epoch.id, 'completed', 'Archived by owner')
      active.delete(sessionKey)
      bus.drainMailbox(sessionKey)
      await flush()
      expect(pendings).toHaveLength(0)
      expect(bus.hasBufferedMessages(epoch.id)).toBe(false)
      expect(store.getEpochById(epoch.id)?.workItem?.status).toBe('completed')
      expect(store.getEpochById(other.id)).toMatchObject({ endedAt: null, workItem: { status: 'open' } })
      expect(cleared).toHaveLength(3)
    })

    it('releases idle execution objects without closing work, records or periodic checks', async () => {
      vi.useFakeTimers()
      try {
        seedTeam(store)
        const { deps, pendings } = makeSession()
        deps.evictIdleSession = vi.fn(() => true)
        const orch = build(deps)
        const epoch = await orch.startEpoch(TEAM_ID)
        pendings[0].resolve('Done for now')
        await vi.advanceTimersByTimeAsync(121_000)
        expect(deps.evictIdleSession).toHaveBeenCalledTimes(3)
        expect(deps.closeTeamSession).not.toHaveBeenCalled()
        expect(deps.sendAppChatMessage).toHaveBeenCalledTimes(1)
        expect(store.getEpochById(epoch.id)).toMatchObject({ endedAt: null, workItem: { status: 'open' } })
        await orch.wakeForCheck({ teamId: TEAM_ID, epochId: epoch.id, appId: LEAD_APP, body: 'Scheduled follow-up', onBusy: 'buffer' })
        expect(deps.sendAppChatMessage).toHaveBeenCalledTimes(2)
      } finally { vi.useRealTimers() }
    })

    it('pauses every open run while preserving independent conversation work', async () => {
      seedTeam(store)
      const { deps } = makeSession()
      const orch = build(deps)
      const first = await orch.startEpoch(TEAM_ID)
      const second = await orch.startEpoch(TEAM_ID)
      const conversation = orch.ensureConversationEpoch(TEAM_ID, 'native:unrelated')
      await orch.sealEpoch(TEAM_ID, 'stopped')
      expect(store.getEpochById(first.id)?.endReason).toBe('stopped')
      expect(store.getEpochById(second.id)?.endReason).toBe('stopped')
      expect(store.getEpochById(conversation.id)?.endedAt).toBeNull()
    })
  })

  // ===========================================================================
  // Conversation epoch (IM-backed, long-lived) — never auto-sealed
  // ===========================================================================

  describe('ensureConversationEpoch', () => {
    const CHAT_A = 'wecom:chat-a'
    const CHAT_B = 'wecom:chat-b'

    it('creates a per-chat conversation epoch WITHOUT occupying currentEpochId', () => {
      seedTeam(store)
      const { deps } = makeSession()
      const orch = build(deps)

      const epoch = orch.ensureConversationEpoch(TEAM_ID, CHAT_A)

      expect(epoch.lifecycle).toBe('conversation')
      expect(epoch.chatKey).toBe(CHAT_A)
      // Conversation epochs do NOT take the single-run pointer, so scheduled runs
      // and other chats are never blocked.
      const team = store.getTeamById(TEAM_ID)!
      expect(team.currentEpochId).toBeNull()
      expect(team.status).toBe('idle')
      // No lead wake — the caller (dispatch) supplies the turn input.
      expect(deps.sendAppChatMessage).not.toHaveBeenCalled()
    })

    it('reuses the open epoch for the SAME chat', () => {
      seedTeam(store)
      const { deps } = makeSession()
      const orch = build(deps)

      const first = orch.ensureConversationEpoch(TEAM_ID, CHAT_A)
      const second = orch.ensureConversationEpoch(TEAM_ID, CHAT_A)
      expect(second.id).toBe(first.id)
      expect(store.listEpochsByTeam(TEAM_ID)).toHaveLength(1)
    })

    it('isolates DIFFERENT chats into independent epochs', () => {
      seedTeam(store)
      const { deps } = makeSession()
      const orch = build(deps)

      const a = orch.ensureConversationEpoch(TEAM_ID, CHAT_A)
      const b = orch.ensureConversationEpoch(TEAM_ID, CHAT_B)
      expect(b.id).not.toBe(a.id)
      expect(store.listEpochsByTeam(TEAM_ID)).toHaveLength(2)
      // And each is independently retrievable by its chat key.
      expect(store.getOpenConversationEpoch(TEAM_ID, CHAT_A)?.id).toBe(a.id)
      expect(store.getOpenConversationEpoch(TEAM_ID, CHAT_B)?.id).toBe(b.id)
    })

    it('sealConversationEpoch closes one chat without touching others', async () => {
      seedTeam(store)
      const { deps } = makeSession()
      const orch = build(deps)
      const a = orch.ensureConversationEpoch(TEAM_ID, CHAT_A)
      const b = orch.ensureConversationEpoch(TEAM_ID, CHAT_B)

      await orch.sealConversationEpoch(TEAM_ID, a.id)

      expect(store.getEpochById(a.id)?.endedAt).not.toBeNull()
      expect(store.getOpenConversationEpoch(TEAM_ID, CHAT_A)).toBeNull()
      // Chat B is untouched.
      expect(store.getEpochById(b.id)?.endedAt).toBeNull()
      expect(store.getOpenConversationEpoch(TEAM_ID, CHAT_B)?.id).toBe(b.id)
    })

    it('does NOT auto-seal on quiescence (stays open for the next message)', async () => {
      vi.useFakeTimers()
      try {
        seedTeam(store)
        const { deps, pendings } = makeSession()
        const orch = build(deps)
        const epoch = orch.ensureConversationEpoch(TEAM_ID, CHAT_A)

        // Finish one lead turn without completing its work context.
        await orch.wakeTarget({
          sessionKey: buildTeamSessionKey(LEAD_APP, TEAM_ID, epoch.id),
          appId: LEAD_APP,
          teamId: TEAM_ID,
          epochId: epoch.id,
          envelope: { id: 'e1', teamId: TEAM_ID, epochId: epoch.id, fromAppId: LEAD_APP, toAppId: LEAD_APP, body: 'hi', correlationId: 'c1', createdAt: Date.now() },
          trigger: { teamId: TEAM_ID, epochId: epoch.id, correlationId: 'c1', fromAppId: null, wait: false, kind: 'run_start' },
        })
        pendings[0].resolve('replied; awaiting next message')

        // Quiet work stays open without extra model requests.
        await vi.advanceTimersByTimeAsync(12_000)

        // Conversation epochs are never auto-sealed — only the initial wake
        // happened, and the epoch is still open.
        expect(deps.sendAppChatMessage).toHaveBeenCalledTimes(1)
        expect(store.getEpochById(epoch.id)?.endedAt).toBeNull()
      } finally {
        vi.useRealTimers()
      }
    })

    it('never nudges or completes a quiet run', async () => {
      vi.useFakeTimers()
      try {
        seedTeam(store)
        const { deps, pendings } = makeSession()
        const orch = build(deps)
        const epoch = makeEpoch(store) // lifecycle 'run'

        await orch.wakeTarget({
          sessionKey: buildTeamSessionKey(LEAD_APP, TEAM_ID, epoch.id),
          appId: LEAD_APP,
          teamId: TEAM_ID,
          epochId: epoch.id,
          envelope: { id: 'e1', teamId: TEAM_ID, epochId: epoch.id, fromAppId: LEAD_APP, toAppId: LEAD_APP, body: 'hi', correlationId: 'c1', createdAt: Date.now() },
          trigger: { teamId: TEAM_ID, epochId: epoch.id, correlationId: 'c1', fromAppId: null, wait: false, kind: 'run_start' },
        })
        pendings[0].resolve('done')

        await vi.advanceTimersByTimeAsync(6_000)

        expect(deps.sendAppChatMessage).toHaveBeenCalledTimes(1)
        expect(store.getEpochById(epoch.id)?.endedAt).toBeNull()
      } finally {
        vi.useRealTimers()
      }
    })
  })

  // ===========================================================================
  // Reversible seal — a hibernated epoch wakes on re-engagement
  // ===========================================================================

  describe('noteEpochTurn', () => {
    it('wakes a sealed RUN epoch: clears end stamp, restores currentEpochId + running', async () => {
      seedTeam(store)
      const { deps } = makeSession()
      const orch = build(deps)
      const epoch = await orch.startEpoch(TEAM_ID)
      await orch.sealEpoch(TEAM_ID, 'completed', 'done')

      // Sealed: archived + team idle.
      expect(store.getEpochById(epoch.id)?.endedAt).not.toBeNull()
      expect(store.getTeamById(TEAM_ID)?.currentEpochId).toBeNull()
      expect(store.getTeamById(TEAM_ID)?.status).toBe('idle')

      orch.noteEpochTurn(TEAM_ID, epoch.id)

      // Woken: open again, pointer + status restored, summary kept as last snapshot.
      const woken = store.getEpochById(epoch.id)!
      expect(woken.endedAt).toBeNull()
      expect(woken.endReason).toBeNull()
      expect(woken.summary).toBe('done')
      expect(store.getTeamById(TEAM_ID)?.currentEpochId).toBe(epoch.id)
      expect(store.getTeamById(TEAM_ID)?.status).toBe('running')
    })

    it('is a no-op for an already-open epoch', async () => {
      seedTeam(store)
      const { deps } = makeSession()
      const orch = build(deps)
      const epoch = await orch.startEpoch(TEAM_ID)

      orch.noteEpochTurn(TEAM_ID, epoch.id)
      expect(store.getEpochById(epoch.id)?.endedAt).toBeNull()
      expect(store.getTeamById(TEAM_ID)?.currentEpochId).toBe(epoch.id)
    })

    it('stamps recency for a turn, but not for an ambient wake such as a periodic check', async () => {
      seedTeam(store)
      const { deps } = makeSession()
      const orch = build(deps)
      const epoch = orch.ensureConversationEpoch(TEAM_ID, 'wecom:chat-recency')
      const stampOf = () => store.getEpochById(epoch.id)!.lastActivityAt ?? 0
      const before = stampOf()

      vi.useFakeTimers()
      try {
        vi.setSystemTime(before + 3_600_000)
        expect(orch.noteEpochTurn(TEAM_ID, epoch.id, false, { ambient: true })).toBe(true)
        expect(stampOf()).toBe(before)

        orch.noteEpochTurn(TEAM_ID, epoch.id, false)
        expect(stampOf()).toBe(before + 3_600_000)
      } finally {
        vi.useRealTimers()
      }
    })

    it('wakes a sealed CONVERSATION epoch without taking currentEpochId', async () => {
      seedTeam(store)
      const { deps } = makeSession()
      const orch = build(deps)
      const epoch = orch.ensureConversationEpoch(TEAM_ID, 'wecom:chat-a')
      await orch.sealConversationEpoch(TEAM_ID, epoch.id)
      expect(store.getEpochById(epoch.id)?.endedAt).not.toBeNull()

      orch.noteEpochTurn(TEAM_ID, epoch.id)

      expect(store.getEpochById(epoch.id)?.endedAt).toBeNull()
      // Conversation epochs never occupy the single-run pointer.
      expect(store.getTeamById(TEAM_ID)?.currentEpochId).toBeNull()
    })

    it('after reactivation, a member completion routes back (not dropped)', async () => {
      seedTeam(store, { collabMode: 'free' })
      const { deps, pendings } = makeSession()
      const orch = build(deps)
      const epoch = await orch.startEpoch(TEAM_ID)
      await orch.sealEpoch(TEAM_ID, 'completed', 'first run done')

      // Re-engage: wake the epoch, then the lead delegates wait=true to a member.
      orch.noteEpochTurn(TEAM_ID, epoch.id)
      const pending = bus.send({ teamId: TEAM_ID, epochId: epoch.id, fromAppId: LEAD_APP, to: 'researcher', message: 'still there?', wait: true })
      await vi.waitFor(() => expect(pendings.some((p) => p.conversationId === buildTeamSessionKey(RESEARCHER_APP, TEAM_ID, epoch.id))).toBe(true))
      const memberWake = pendings.find((p) => p.conversationId === buildTeamSessionKey(RESEARCHER_APP, TEAM_ID, epoch.id))
      expect(memberWake).toBeTruthy()
      memberWake!.resolve('yep, still here')

      const result = await pending
      expect(result).toEqual({ from: 'researcher', message: 'yep, still here', status: 'ok' })
    })
  })

  // ===========================================================================
  // Completion detection — the four turn exits
  // ===========================================================================

  describe('inbound message rendering', () => {
    it('a teammate send arrives under a "[Team message from …]" header', async () => {
      seedTeam(store, { collabMode: 'free' })
      const epoch = makeEpoch(store)
      const { deps, pendings } = makeSession()
      build(deps)

      await bus.send({ teamId: TEAM_ID, epochId: epoch.id, fromAppId: LEAD_APP, to: 'researcher', message: 'go', wait: false })
      const req = (deps.sendAppChatMessage as ReturnType<typeof vi.fn>).mock.calls[0][0]
      expect(req.message).toBe('[Team message from lead]\n\ngo')
      pendings[0].resolve('done')
      await flush()
    })

    it('the board digest rides along without touching the message itself', async () => {
      seedTeam(store, { collabMode: 'free' })
      const epoch = makeEpoch(store)
      const { deps, pendings } = makeSession()
      build(deps, undefined, undefined, () => '---\nBoard — recorded since you last looked:\n- lead shared "brief.md"')

      await bus.send({ teamId: TEAM_ID, epochId: epoch.id, fromAppId: LEAD_APP, to: 'researcher', message: 'HELLO-FROM-ALICE', wait: false })
      const req = (deps.sendAppChatMessage as ReturnType<typeof vi.fn>).mock.calls[0][0]
      // The instruction the teammate must act on stays intact and stays FIRST;
      // the digest is an appendix, never a replacement.
      expect(req.message).toContain('[Team message from lead]\n\nHELLO-FROM-ALICE')
      expect(req.message).toContain('Board — recorded since you last looked')
      expect(req.message.indexOf('HELLO-FROM-ALICE')).toBeLessThan(req.message.indexOf('Board —'))
      pendings[0].resolve('done')
      await flush()
    })

    it('a person talking to their own digital human gets no team bookkeeping', async () => {
      seedTeam(store, { collabMode: 'free' })
      const epoch = makeEpoch(store)
      const { deps, pendings } = makeSession()
      build(deps, undefined, undefined, () => '---\nBoard — recorded since you last looked:\n- lead shared "brief.md"')

      const sent = bus.send({
        teamId: TEAM_ID, epochId: epoch.id, fromAppId: null, to: 'researcher',
        message: 'how is it going?', wait: true,
      })
      await sentCount(deps, 1)
      const req = (deps.sendAppChatMessage as ReturnType<typeof vi.fn>).mock.calls[0][0]
      expect(req.message).toBe('how is it going?')
      pendings[0].resolve('fine')
      await sent
    })

    it('a HUMAN 1:1 send arrives verbatim — no impersonated teammate header', async () => {
      seedTeam(store, { collabMode: 'free' })
      const epoch = makeEpoch(store)
      const { deps, pendings } = makeSession()
      build(deps)

      // A person has no member identity, so the send carries none; the member
      // must receive the person's words as-is, framed as nobody's teammate.
      const sent = bus.send({
        teamId: TEAM_ID, epochId: epoch.id, fromAppId: null, to: 'researcher',
        message: '最近什么时候团建？', wait: true,
      })
      await sentCount(deps, 1)
      const req = (deps.sendAppChatMessage as ReturnType<typeof vi.fn>).mock.calls[0][0]
      expect(req.message).toBe('最近什么时候团建？')
      expect(req.message).not.toContain('[Team message from')
      expect(req.teamContext).toMatchObject({ fromAppId: null, kind: 'human_message' })
      pendings[0].resolve('下周五')
      await flush()
      await expect(sent).resolves.toMatchObject({ status: 'ok', message: '下周五' })
    })

    it('states how long a message waited, once it has waited long enough to matter', async () => {
      // A message drained from the mailbox was written against a situation that
      // has since moved on. Read without its age it looks exactly like a fresh
      // instruction, which is how a member ends up acting on an order its sender
      // has already replaced.
      seedTeam(store, { collabMode: 'free' })
      const epoch = makeEpoch(store)
      const { deps, pendings } = makeSession()
      build(deps)

      const researcherSession = buildTeamSessionKey(RESEARCHER_APP, TEAM_ID, epoch.id)
      // Occupy the researcher with a turn nothing can be handed into, so the
      // next message takes the mailbox.
      await bus.send({ teamId: TEAM_ID, epochId: epoch.id, fromAppId: LEAD_APP, to: 'researcher', message: 'first', wait: false })
      await flush()

      const realNow = Date.now
      try {
        await bus.send({ teamId: TEAM_ID, epochId: epoch.id, fromAppId: LEAD_APP, to: 'researcher', message: 'stale order', wait: false })
        // The message sat in the mailbox for twenty minutes before its turn came.
        Date.now = () => realNow() + 20 * 60_000
        pendings[0].resolve('done')
        await flush()
        bus.drainMailbox(researcherSession)
        await flush()
      } finally {
        Date.now = realNow
      }

      const drained = (deps.sendAppChatMessage as ReturnType<typeof vi.fn>).mock.calls
        .map((c) => c[0].message as string)
        .find((m) => m.includes('stale order'))
      expect(drained).toBe('[Team message from lead — sent 20 minutes ago]\n\nstale order')
    })
  })

  // ===========================================================================
  // Mid-turn delivery — what the member actually reads
  // ===========================================================================

  describe('mid-turn delivery', () => {
    it('hands a teammate message to the running turn, marked as having arrived mid-work', async () => {
      seedTeam(store, { collabMode: 'free' })
      const epoch = makeEpoch(store)
      const { deps, pendings, injected } = makeSession({ acceptMidTurn: true })
      build(deps)

      await bus.send({ teamId: TEAM_ID, epochId: epoch.id, fromAppId: LEAD_APP, to: 'researcher', message: 'do T1', wait: false })
      await flush()
      expect(deps.sendAppChatMessage).toHaveBeenCalledTimes(1)

      const second = await bus.send({
        teamId: TEAM_ID, epochId: epoch.id, fromAppId: LEAD_APP, to: 'researcher',
        message: 'stop, the plan changed', wait: false,
      })

      expect('messageId' in second && second.delivery).toBe('mid_turn')
      // No second turn was started, and nothing was left queued.
      expect(deps.sendAppChatMessage).toHaveBeenCalledTimes(1)
      expect(bus.hasBufferedMessages(epoch.id)).toBe(false)

      expect(injected).toHaveLength(1)
      expect(injected[0].sessionKey).toBe(buildTeamSessionKey(RESEARCHER_APP, TEAM_ID, epoch.id))
      // Who sent it, what they are to this team, and — the point of the whole
      // path — that it landed beside work already in progress.
      expect(injected[0].message).toBe(
        '[Arrived while you were working — from lead (lead)]\n\nstop, the plan changed'
      )

      // The record keeps exactly what the member read, as the original input.
      expect(injected[0].messages?.[0].recorded).toEqual({
        content: '[Arrived while you were working — from lead (lead)]\n\nstop, the plan changed',
        teamOrigin: { kind: 'message', correlationId: expect.any(String) },
        provenance: { source: 'team-message', metadata: {
          teamId: TEAM_ID, epochId: epoch.id, teamName: store.getTeamById(TEAM_ID)!.name,
          fromMemberName: 'lead', teamTriggerKind: 'message', summary: 'stop, the plan changed',
          teamMessageId: expect.any(String), teamFromAppId: LEAD_APP,
        } },
      })
      const original = vi.mocked(deps.sendAppChatMessage).mock.calls[0][0]
      expect(original.message).toBe('[Team message from lead]\n\ndo T1')
      expect(original.recordedMessages?.[0].content).toBe('[Team message from lead]\n\ndo T1')
      expect(original.recordedMessages?.[0].provenance?.source).toBe('team-message')

      pendings[0].resolve('done')
      await flush()
    })

    it('keeps a message out of a turn being stopped and starts the member’s next turn with it', async () => {
      seedTeam(store, { collabMode: 'free' })
      const epoch = makeEpoch(store)
      const { deps, pendings, injected } = makeSession({ acceptMidTurn: true })
      const stoppedWork = new Set<string>()
      bus = createMessageBus({
        store,
        hooks: {
          wakeTarget: (p) => orch.wakeTarget(p),
          getTurnIdentity: (k) => deps.getTurnIdentity?.(k),
          isBusy: (k) => orch.isBusy(k),
          deliverMidTurn: (p) => orch.deliverMidTurn(p),
        },
      })
      const orch = createOrchestration({
        store, bus, session: deps, hasPendingEscalation: () => false,
        turnStopped: (target) => stoppedWork.has(target.appId),
      })

      await bus.send({ teamId: TEAM_ID, epochId: epoch.id, fromAppId: LEAD_APP, to: 'researcher', message: 'do T1', wait: false })
      await flush()
      expect(deps.sendAppChatMessage).toHaveBeenCalledTimes(1)

      stoppedWork.add(RESEARCHER_APP)
      const late = await bus.send({ teamId: TEAM_ID, epochId: epoch.id, fromAppId: TESTER_APP, to: 'researcher', message: 'my data is ready', wait: false })
      expect('messageId' in late && late.delivery).not.toBe('mid_turn')
      expect(injected).toHaveLength(0)
      expect(bus.hasBufferedMessages(epoch.id)).toBe(true)

      pendings[0].resolve('stopped')
      await flush()
      expect(deps.sendAppChatMessage).toHaveBeenCalledTimes(2)
      expect(vi.mocked(deps.sendAppChatMessage).mock.calls[1][0].message).toContain('my data is ready')
      pendings[1].resolve('done')
      await flush()
    })

    it('names a non-lead sender as a teammate', async () => {
      seedTeam(store, { collabMode: 'free' })
      const epoch = makeEpoch(store)
      const { deps, pendings, injected } = makeSession({ acceptMidTurn: true })
      build(deps)

      await bus.send({ teamId: TEAM_ID, epochId: epoch.id, fromAppId: LEAD_APP, to: 'researcher', message: 'do T1', wait: false })
      await flush()
      await bus.send({ teamId: TEAM_ID, epochId: epoch.id, fromAppId: TESTER_APP, to: 'researcher', message: 'my data is ready', wait: false })

      expect(injected[0].message).toBe(
        '[Arrived while you were working — from tester (teammate)]\n\nmy data is ready'
      )
      pendings[0].resolve('done')
      await flush()
    })

    it('carries no board digest — that belongs at the start of a turn, not inside one', async () => {
      // The digest answers "what changed since you last looked". Mid-turn it is
      // a page of unrelated context dropped into live reasoning, and reading it
      // here would advance the member's watermark past facts it may never see.
      seedTeam(store, { collabMode: 'free' })
      const epoch = makeEpoch(store)
      const { deps, pendings, injected } = makeSession({ acceptMidTurn: true })
      const digest = vi.fn(() => '---\nBoard — recorded since you last looked:\n- lead shared "brief.md"')
      build(deps, undefined, undefined, digest)

      await bus.send({ teamId: TEAM_ID, epochId: epoch.id, fromAppId: LEAD_APP, to: 'researcher', message: 'do T1', wait: false })
      await flush()
      const digestCallsAfterWake = digest.mock.calls.length

      await bus.send({ teamId: TEAM_ID, epochId: epoch.id, fromAppId: LEAD_APP, to: 'researcher', message: 'also this', wait: false })

      expect(injected[0].message).not.toContain('Board —')
      // Not merely omitted from the text: never asked for, so no watermark moved.
      expect(digest.mock.calls.length).toBe(digestCallsAfterWake)
      pendings[0].resolve('done')
      await flush()
    })

    it("keeps a person's words verbatim, exactly as typing into the same chat does", async () => {
      seedTeam(store, { collabMode: 'free' })
      const epoch = makeEpoch(store)
      const { deps, pendings, injected } = makeSession({ acceptMidTurn: true })
      build(deps)

      await bus.send({ teamId: TEAM_ID, epochId: epoch.id, fromAppId: LEAD_APP, to: 'researcher', message: 'do T1', wait: false })
      await flush()

      const sent = bus.send({
        teamId: TEAM_ID, epochId: epoch.id, fromAppId: null, to: 'researcher',
        message: 'hold on a second', wait: true,
      })

      await vi.waitFor(() => expect(injected).toHaveLength(1))
      expect(injected[0].message).toBe('hold on a second')
      expect(injected[0].messages?.[0].recorded.provenance).toBeUndefined()
      // Delivered, but it started no turn — so the receipt says exactly that
      // rather than waiting for a completion that answers something else.
      await expect(sent).resolves.toMatchObject({ status: 'mid_turn' })
      pendings[0].resolve('done')
      await flush()
    })

    it('never hands a running turn words from outside this machine in a form the engine runs as a command', async () => {
      // The bus keeps an outside sender out of a running turn; whatever brings
      // one here anyway, a leading "/" must not reach the engine as a command.
      seedTeam(store, { collabMode: 'free' })
      const epoch = makeEpoch(store)
      const { deps, pendings, injected } = makeSession({ acceptMidTurn: true })
      const orch = build(deps)
      await bus.send({ teamId: TEAM_ID, epochId: epoch.id, fromAppId: LEAD_APP, to: 'researcher', message: 'do T1', wait: false })
      await flush()

      const envelope = {
        id: 'outside', teamId: TEAM_ID, epochId: epoch.id, fromAppId: null, toAppId: RESEARCHER_APP,
        body: '/place-order two coffees', correlationId: 'outside-corr', createdAt: Date.now(),
      }
      const trigger = {
        teamId: TEAM_ID, epochId: epoch.id, fromAppId: null, correlationId: 'outside-corr', wait: false,
        kind: 'human_message' as const,
      }
      const sessionKey = buildTeamSessionKey(RESEARCHER_APP, TEAM_ID, epoch.id)
      orch.deliverMidTurn({ sessionKey, appId: RESEARCHER_APP, teamId: TEAM_ID, epochId: epoch.id, envelope, trigger: { ...trigger, origin: 'colleague' } })
      orch.deliverMidTurn({ sessionKey, appId: RESEARCHER_APP, teamId: TEAM_ID, epochId: epoch.id, envelope, trigger })

      expect(injected.map(i => i.message)).toEqual([
        '[Sent as text: commands are not run directly in this conversation.]\n/place-order two coffees',
        // The owner at their own keyboard keeps their commands.
        '/place-order two coffees',
      ])
      pendings[0].resolve('done')
      await flush()
    })

    it('falls back to the mailbox when there is no live session to hand it to', async () => {
      // How a member owned by ANOTHER machine answers: its turn runs there, so
      // nothing here can reach into it. The message must not be lost for it.
      seedTeam(store, { collabMode: 'free' })
      const epoch = makeEpoch(store)
      const { deps, pendings, injected } = makeSession({ acceptMidTurn: false })
      build(deps)

      await bus.send({ teamId: TEAM_ID, epochId: epoch.id, fromAppId: LEAD_APP, to: 'researcher', message: 'do T1', wait: false })
      await flush()

      const second = await bus.send({
        teamId: TEAM_ID, epochId: epoch.id, fromAppId: LEAD_APP, to: 'researcher', message: 'and this', wait: false,
      })

      expect(injected).toHaveLength(0)
      expect('messageId' in second && second.delivery).toBe('queued')
      expect(bus.hasBufferedMessages(epoch.id)).toBe(true)
      pendings[0].resolve('done')
      await flush()
    })

    it('the turn it joined still completes normally, against its own trigger', async () => {
      seedTeam(store, { collabMode: 'free' })
      const epoch = makeEpoch(store)
      const { deps, pendings } = makeSession({ acceptMidTurn: true })
      build(deps)
      const completeTurn = spyCompleteTurn(bus)

      await bus.send({ teamId: TEAM_ID, epochId: epoch.id, fromAppId: LEAD_APP, to: 'researcher', message: 'do T1', wait: false })
      await flush()
      const firstTrigger = pendings[0].teamContext

      await bus.send({ teamId: TEAM_ID, epochId: epoch.id, fromAppId: LEAD_APP, to: 'researcher', message: 'and this', wait: false })
      pendings[0].resolve('done')
      await flush()

      // Exactly one completion, carrying the trigger of the turn that ran — the
      // mid-turn message started nothing and completes nothing.
      expect(completeTurn).toHaveBeenCalledTimes(1)
      expect(completeTurn.mock.calls[0][0].trigger.correlationId).toBe(firstTrigger.correlationId)
    })
  })

  describe('completion detection', () => {
    it('clean stream end → result completion carrying the final message + taskId', async () => {
      seedTeam(store, { collabMode: 'free' })
      const epoch = makeEpoch(store)
      const { deps, pendings } = makeSession()
      const orch = build(deps)
      const completeTurn = spyCompleteTurn(bus)

      // Lead sends async to researcher (with a task ref) → researcher turn starts.
      await bus.send({ teamId: TEAM_ID, epochId: epoch.id, fromAppId: LEAD_APP, to: 'researcher', message: 'go', wait: false, taskRef: 'task-x' })
      // Researcher's turn ends with a final message (the RESULT — no report needed).
      pendings[0].resolve('T1 done: competitors.md')
      await flush()

      const outcome = lastOutcome(completeTurn, buildTeamSessionKey(RESEARCHER_APP, TEAM_ID, epoch.id))
      expect(outcome).toMatchObject({ kind: 'result', content: 'T1 done: competitors.md', taskId: 'task-x' })
    })

    it('captured escalation → escalation completion (report only carries escalation)', async () => {
      seedTeam(store, { collabMode: 'free' })
      const epoch = makeEpoch(store)
      const { deps, pendings } = makeSession()
      const orch = build(deps)
      const completeTurn = spyCompleteTurn(bus)

      await bus.send({ teamId: TEAM_ID, epochId: epoch.id, fromAppId: LEAD_APP, to: 'researcher', message: 'go', wait: false })
      // The member escalates during its turn (report-tool captures escalation only).
      const corr = pendings[0].teamContext.correlationId
      orch.captureReport(corr, { kind: 'escalation', content: 'need a decision' })
      pendings[0].resolve('ignored final text')
      await flush()

      const outcome = lastOutcome(completeTurn, buildTeamSessionKey(RESEARCHER_APP, TEAM_ID, epoch.id))
      expect(outcome).toMatchObject({ kind: 'escalation', content: 'need a decision' })
    })

    it('session throw → error completion', async () => {
      seedTeam(store, { collabMode: 'free' })
      const epoch = makeEpoch(store)
      const { deps, pendings } = makeSession()
      const orch = build(deps)
      const completeTurn = spyCompleteTurn(bus)

      await bus.send({ teamId: TEAM_ID, epochId: epoch.id, fromAppId: LEAD_APP, to: 'researcher', message: 'go', wait: false })
      pendings[0].reject(new Error('session blew up'))
      await flush()

      const outcome = lastOutcome(completeTurn, buildTeamSessionKey(RESEARCHER_APP, TEAM_ID, epoch.id))
      expect(outcome?.kind).toBe('error')
      expect((outcome as any).message).toContain('session blew up')
    })

    it('keeps the startup limit for running and subsequent turns until the runtime is rebuilt', async () => {
      vi.useFakeTimers()
      try {
        seedTeam(store, { collabMode: 'free' })
        const epoch = makeEpoch(store)
        const { deps } = makeSession()
        const noteTurnEnded = vi.fn()
        let runtime: ReturnType<typeof createOrchestration>
        bus = createMessageBus({ store, hooks: { wakeTarget: input => runtime.wakeTarget(input), isBusy: () => false } })
        const options = { store, session: deps, bus, turnTimeoutMs: 300000, noteTurnEnded }
        runtime = createOrchestration(options)
        const send = (to: string) => bus.send({ teamId: TEAM_ID, epochId: epoch.id, fromAppId: LEAD_APP, to, message: 'go' })
        await send('researcher')
        options.turnTimeoutMs = 600000
        await vi.advanceTimersByTimeAsync(300000)
        expect(noteTurnEnded.mock.lastCall?.[0].fate).toEqual({ kind: 'timeout', timeoutMs: 300000 })
        await send('tester')
        await vi.advanceTimersByTimeAsync(300000)
        expect(noteTurnEnded).toHaveBeenCalledTimes(2)
        expect(noteTurnEnded.mock.lastCall?.[0].fate).toEqual({ kind: 'timeout', timeoutMs: 300000 })
        runtime = createOrchestration(options)
        await send('researcher')
        await vi.advanceTimersByTimeAsync(599999)
        expect(noteTurnEnded).toHaveBeenCalledTimes(2)
        await vi.advanceTimersByTimeAsync(1)
        expect(noteTurnEnded.mock.lastCall?.[0].fate).toEqual({ kind: 'timeout', timeoutMs: 600000 })
      } finally { vi.useRealTimers() }
    })

    it.each(['person stops', 'reply settles'] as const)('does not manufacture a timeout when the %s first', async winner => {
      vi.useFakeTimers()
      try {
        seedTeam(store, { collabMode: 'free' })
        const epoch = makeEpoch(store)
        const { deps, pendings, active } = makeSession()
        const note = vi.fn()
        const orch = build(deps, 1000, undefined, undefined, note)
        const complete = spyCompleteTurn(bus)
        await bus.send({ teamId: TEAM_ID, epochId: epoch.id, fromAppId: LEAD_APP, to: 'researcher', message: 'go' })
        await vi.advanceTimersByTimeAsync(999)
        if (winner === 'person stops') active.delete(pendings[0].conversationId)
        else pendings[0].resolve('final reply')
        await vi.advanceTimersByTimeAsync(2)
        if (winner === 'person stops') pendings[0].resolve()
        await vi.advanceTimersByTimeAsync(0)
        expect(deps.closeTeamSession).not.toHaveBeenCalled()
        expect(note).not.toHaveBeenCalled()
        expect(complete).toHaveBeenCalledTimes(1)
        expect(lastOutcome(complete, pendings[0].conversationId)?.kind).toBe('result')
        expect(orch.getLastTurnTimeout(TEAM_ID, epoch.id, RESEARCHER_APP)).toBeUndefined()
      } finally { vi.useRealTimers() }
    })

    it('a deadline before engine submission cancels only the original preparation', async () => {
      vi.useFakeTimers()
      try {
        seedTeam(store, { collabMode: 'free' })
        const epoch = makeEpoch(store)
        const { deps } = makeSession()
        const hold = { cancelPreparation: vi.fn(), end: vi.fn() }
        deps.holdTurn = () => hold as unknown as ReturnType<NonNullable<typeof deps.holdTurn>>
        deps.sendAppChatMessage = vi.fn(() => new Promise<never>(() => {}))
        const note = vi.fn()
        const orch = build(deps, 1000, undefined, undefined, note)
        const complete = spyCompleteTurn(bus)
        await bus.send({ teamId: TEAM_ID, epochId: epoch.id, fromAppId: LEAD_APP, to: 'researcher', message: 'go' })
        await vi.advanceTimersByTimeAsync(1001)
        expect(hold.cancelPreparation).toHaveBeenCalledOnce()
        expect(deps.closeTeamSession).not.toHaveBeenCalled()
        expect(orch.getLastTurnTimeout(TEAM_ID, epoch.id, RESEARCHER_APP)).toBeUndefined()
        expect(lastOutcome(complete, buildTeamSessionKey(RESEARCHER_APP, TEAM_ID, epoch.id))?.kind).toBe('undelivered')
        expect(note).toHaveBeenCalledWith(expect.objectContaining({ fate: { kind: 'never_ran', reason: expect.stringContaining('getting ready') } }))
      } finally { vi.useRealTimers() }
    })

    it('timeout → timeout completion', async () => {
      vi.useFakeTimers()
      try {
        seedTeam(store, { collabMode: 'free' })
        const epoch = makeEpoch(store)
        const { deps } = makeSession()
        const orch = build(deps, 1000)
        const completeTurn = spyCompleteTurn(bus)

        // Never resolve the pending turn → the timeout wrapper trips.
        await bus.send({ teamId: TEAM_ID, epochId: epoch.id, fromAppId: LEAD_APP, to: 'researcher', message: 'go', wait: false })
        await vi.advanceTimersByTimeAsync(1001)

        const outcome = lastOutcome(completeTurn, buildTeamSessionKey(RESEARCHER_APP, TEAM_ID, epoch.id))
        expect(outcome?.kind).toBe('timeout')
        expect(orch.getLastTurnTimeout(TEAM_ID, epoch.id, RESEARCHER_APP)?.timeoutMs).toBe(1000)
        expect(orch.getLastTurnTimeout(TEAM_ID, 'another-epoch', RESEARCHER_APP)).toBeUndefined()
        orch.noteMemberTurnStarted({ appId: RESEARCHER_APP, teamId: TEAM_ID, epochId: epoch.id })
        expect(orch.getLastTurnTimeout(TEAM_ID, epoch.id, RESEARCHER_APP)).toBeUndefined()
      } finally {
        vi.useRealTimers()
      }
    })

    it.each(['guest', 'colleague', undefined] as const)('a turn cut off at the time limit is reported with its own origin (%s)', async (origin) => {
      vi.useFakeTimers()
      try {
        seedTeam(store, { collabMode: 'free' })
        const epoch = makeEpoch(store)
        const { deps } = makeSession()
        const noteTurnEnded = vi.fn()
        build(deps, 1000, undefined, undefined, noteTurnEnded)

        await bus.send({
          teamId: TEAM_ID, epochId: epoch.id, fromAppId: LEAD_APP, to: 'researcher', message: 'go', wait: false,
          ...(origin ? { origin } : {}),
        })
        await vi.advanceTimersByTimeAsync(1001)

        expect(noteTurnEnded).toHaveBeenCalledWith(expect.objectContaining({ fate: { kind: 'timeout', timeoutMs: 1000 } }))
        expect(noteTurnEnded.mock.calls[0][0].origin).toBe(origin)
      } finally {
        vi.useRealTimers()
      }
    })
  })

  // ===========================================================================
  // A member on another machine: its owner runs the turn, this side only waits.
  // ===========================================================================

  describe('a member on another machine', () => {
    const REMOTE_APP = 'app-remote'

    function buildRemote(noteTurnEnded: (input: NoteTurnEndedInput) => void) {
      seedTeam(store, { collabMode: 'free' })
      store.addMember({
        teamId: TEAM_ID, appId: REMOTE_APP, memberName: 'remote-analyst', role: 'Analyst',
        isLead: false, aiProvisioned: false, addedAt: Date.now(), ownerNodeId: 'node-b', origin: 'remote',
      })
      const epoch = makeEpoch(store)
      const { deps } = makeSession()
      const completions: Array<(outcome: TurnCompletion) => void> = []
      deps.deliverRemoteMessage = vi.fn((request) => { completions.push(request.onCompletion); return true })
      const acts: unknown[] = []
      bus = createMessageBus({
        store,
        recordActivity: (input) => { acts.push(input) },
        hooks: {
          wakeTarget: (p) => orchestration.wakeTarget(p),
          isBusy: (k) => orchestration.isBusy(k),
          deliverRemote: (p) => orchestration.deliverRemote(p),
        },
      })
      const orchestration = createOrchestration({ store, bus, session: deps, hasPendingEscalation: () => false, noteTurnEnded, recordLateActivity: act => { acts.push(act) } })
      return { epoch, deps, completions, acts, orchestration }
    }

    it('keeps a person’s late remote reply off the shared activity record', async () => {
      const { epoch, deps, acts } = buildRemote(vi.fn())
      const sent = bus.send({ teamId: TEAM_ID, epochId: epoch.id, fromAppId: null, to: 'remote-analyst', message: 'How is it going?', wait: true })
      await vi.waitFor(() => expect(deps.deliverRemoteMessage).toHaveBeenCalledOnce())
      const [remote] = vi.mocked(deps.deliverRemoteMessage!).mock.calls[0]
      expect(remote.teamContext.kind).toBe('human_message')
      remote.onReceiptWait!(600000)
      await sent
      expect(acts).toHaveLength(0)
      remote.onLateReceipt?.({ kind: 'result', content: 'Private answer' })
      expect(acts).toHaveLength(0)
    })

    it.each([
      { kind: 'message', personalChat: true, shared: false },
      { kind: undefined, personalChat: undefined, shared: false },
      { kind: 'run_start', personalChat: undefined, shared: true },
    ] as const)('uses the original direct trigger for a late remote reply ($kind, personalChat=$personalChat)', async ({ kind, personalChat, shared }) => {
      const { epoch, deps, acts, orchestration } = buildRemote(vi.fn())
      deps.getMemberSpaceId = () => SPACE
      vi.mocked(deps.sendAppChatMessage).mockResolvedValue({ finalMessage: null, receiptWaitMs: 600000 })
      const trigger = { teamId: TEAM_ID, epochId: epoch.id, correlationId: 'direct-receipt', fromAppId: null, wait: false, kind, personalChat }
      await orchestration.wakeTarget({ teamId: TEAM_ID, epochId: epoch.id, appId: REMOTE_APP, trigger,
        sessionKey: buildTeamSessionKey(REMOTE_APP, TEAM_ID, epoch.id),
        envelope: { id: 'direct-input', teamId: TEAM_ID, epochId: epoch.id, correlationId: trigger.correlationId, fromAppId: null, toAppId: REMOTE_APP, body: 'Hello', createdAt: Date.now() } })
      await flush()
      const [remote] = vi.mocked(deps.sendAppChatMessage).mock.calls[0]
      const before = acts.length
      remote.onLateReceipt?.({ kind: 'result', content: 'Answer' })
      expect(acts.slice(before)).toEqual(shared ? [expect.objectContaining({ kind: 'reply', status: 'ok', targetAppId: null })] : [])
    })

    it.each<TurnCompletion>([{ kind: 'error', message: 'owner failed' }, { kind: 'timeout' }, { kind: 'escalation', content: 'decision' }])('preserves a direct owner $kind across the location adapter and bus', async outcome => {
      seedTeam(store, { collabMode: 'free' })
      const epoch = makeEpoch(store)
      const local = makeSession().deps
      let receive!: (outcome: TurnCompletion) => void
      const adapter = makeLocationAwareSessionDeps({ local, resolveOwnerNode: () => 'another-node', selfNodeId: 'here',
        sendWake: () => true, sendStop: async () => false, getRemoteSpaceId: () => SPACE,
        registerTurnComplete: (_id, complete) => { receive = complete; return () => {} } })
      build(adapter)
      const completed = spyCompleteTurn(bus)
      await bus.send({ teamId: TEAM_ID, epochId: epoch.id, fromAppId: LEAD_APP, to: 'researcher', message: 'go' })
      receive(outcome)
      await flush()
      expect(lastOutcome(completed, buildTeamSessionKey(RESEARCHER_APP, TEAM_ID, epoch.id))).toEqual(outcome)
    })

    it('a missing remote receipt tells the lead how long it waited without claiming the member stopped', async () => {
      const { epoch, deps, acts } = buildRemote(input => report.noteTurnEnded(input))
      const report = createTurnReport({ store, bus })
      const notices = vi.spyOn(bus, 'deliverRuntimeWake')
      await bus.send({ teamId: TEAM_ID, epochId: epoch.id, fromAppId: RESEARCHER_APP, to: 'remote-analyst', message: 'go' })
      const [remote] = vi.mocked(deps.deliverRemoteMessage!).mock.calls[0]
      remote.onCompletion({ kind: 'error', message: 'No completion signal' }, 120 * 60000)
      await flush()
      const notice = notices.mock.calls[0]?.[0]
      expect(notice?.envelope.toAppId).toBe(LEAD_APP)
      expect(notice?.envelope.body).toContain('remote-analyst within 120 minutes. They may still be working')
      expect(acts).toContainEqual(expect.objectContaining({ kind: 'reply', status: 'timeout' }))
      expect(acts).not.toContainEqual(expect.objectContaining({ kind: 'reply', status: 'error' }))
      expect(notice?.trigger.turnEnded).toMatchObject({ endings: [], receiptWaits: [{ memberName: 'remote-analyst', receiptWaitMs: 7200000 }] })
      expect(deps.closeTeamSession).not.toHaveBeenCalled()
    })

    it.each([true, false])('records a late receipt only for the original open work, not as another wake (open=%s)', async open => {
      const note = vi.fn()
      const { epoch, deps, acts } = buildRemote(note)
      await bus.send({ teamId: TEAM_ID, epochId: epoch.id, fromAppId: RESEARCHER_APP, to: 'remote-analyst', message: 'go' })
      const [remote] = vi.mocked(deps.deliverRemoteMessage!).mock.calls[0]
      remote.onReceiptWait!(600000)
      if (!open) store.updateWorkItem(epoch.id, { status: 'completed' })
      remote.onLateReceipt!({ kind: 'result', content: 'private final answer' })
      remote.onLateReceipt!({ kind: 'result', content: 'duplicate' })
      expect(note).toHaveBeenCalledTimes(1)
      expect(acts.filter((row: any) => row.kind === 'reply' && row.status === 'ok')).toHaveLength(open ? 1 : 0)
      if (open) expect(acts).toContainEqual(expect.objectContaining({ kind: 'reply', status: 'ok', teamId: TEAM_ID, epochId: epoch.id,
        actorAppId: REMOTE_APP, targetAppId: RESEARCHER_APP, correlationId: remote.teamContext.correlationId }))
      expect(JSON.stringify(acts)).not.toContain('private final answer')
    })

    it('reports a message that never became a turn there to the lead, with the reason, and still records it', async () => {
      const noteTurnEnded = vi.fn()
      const { epoch, deps, completions, acts } = buildRemote(noteTurnEnded)

      await bus.send({ teamId: TEAM_ID, epochId: epoch.id, fromAppId: RESEARCHER_APP, to: 'remote-analyst', message: 'Start the design', wait: false })
      expect(deps.deliverRemoteMessage).toHaveBeenCalledTimes(1)
      const correlationId = (deps.deliverRemoteMessage as ReturnType<typeof vi.fn>).mock.calls[0][0].teamContext.correlationId
      completions[0]({ kind: 'undelivered', reason: 'owner-unreachable' })

      expect(noteTurnEnded).toHaveBeenCalledTimes(1)
      expect(noteTurnEnded).toHaveBeenCalledWith(expect.objectContaining({
        appId: REMOTE_APP, teamId: TEAM_ID, epochId: epoch.id,
        fate: { kind: 'never_ran', reason: 'owner-unreachable' },
        correlationId, triggerKind: 'message', requestSummary: 'Start the design', requestFromAppId: RESEARCHER_APP,
      }))
      expect(noteTurnEnded.mock.calls[0][0].origin).toBeUndefined()
      expect(acts).toContainEqual(expect.objectContaining({ kind: 'reply', status: 'undelivered', actorAppId: REMOTE_APP }))
    })

    it('tells the lead nothing about a wait this machine dropped while shutting down', async () => {
      const noteTurnEnded = vi.fn()
      const { epoch, completions } = buildRemote(noteTurnEnded)

      await bus.send({ teamId: TEAM_ID, epochId: epoch.id, fromAppId: RESEARCHER_APP, to: 'remote-analyst', message: 'Start the design', wait: false })
      completions[0]({ kind: 'undelivered', reason: REMOTE_WAIT_ABANDONED_REASON })

      expect(noteTurnEnded).not.toHaveBeenCalled()
    })

    it('leaves a turn that did run there to the owner, which describes its own endings', async () => {
      const noteTurnEnded = vi.fn()
      const { epoch, completions } = buildRemote(noteTurnEnded)

      await bus.send({ teamId: TEAM_ID, epochId: epoch.id, fromAppId: RESEARCHER_APP, to: 'remote-analyst', message: 'one', wait: false })
      await bus.send({ teamId: TEAM_ID, epochId: epoch.id, fromAppId: RESEARCHER_APP, to: 'remote-analyst', message: 'two', wait: false })
      completions[0]({ kind: 'result', content: 'done' })
      completions[1]({ kind: 'error', message: 'model refused' })

      expect(noteTurnEnded).not.toHaveBeenCalled()
    })
  })

  // ===========================================================================
  // Concurrency gate (B-10): bounds turns running at once on this machine.
  // ===========================================================================

  describe('concurrency gate', () => {
    it('queues a turn past the cap and dispatches it once a slot frees', async () => {
      seedTeam(store, { collabMode: 'free' })
      const epoch = makeEpoch(store)
      const { deps, pendings } = makeSession()
      const orch = build(deps, undefined, 1)

      // Two turns started back to back; the cap of 1 means only the first
      // actually reaches the session layer — the second stays queued.
      const wake = (appId: string, corr: string) =>
        orch.wakeTarget({
          sessionKey: buildTeamSessionKey(appId, TEAM_ID, epoch.id),
          appId,
          teamId: TEAM_ID,
          epochId: epoch.id,
          envelope: { id: corr, teamId: TEAM_ID, epochId: epoch.id, fromAppId: LEAD_APP, toAppId: appId, body: 'go', correlationId: corr, createdAt: Date.now() },
          trigger: { teamId: TEAM_ID, epochId: epoch.id, correlationId: corr, fromAppId: LEAD_APP, wait: false, kind: 'message' },
        })

      await wake(RESEARCHER_APP, 'c1')
      await wake(TESTER_APP, 'c2')
      await flush()

      expect(deps.sendAppChatMessage).toHaveBeenCalledTimes(1)
      expect(pendings).toHaveLength(1)
      expect(pendings[0].conversationId).toBe(buildTeamSessionKey(RESEARCHER_APP, TEAM_ID, epoch.id))

      // Freeing the first slot lets the queued second turn dispatch.
      pendings[0].resolve('done')
      await flush()

      expect(deps.sendAppChatMessage).toHaveBeenCalledTimes(2)
      expect(pendings.some((p) => p.conversationId === buildTeamSessionKey(TESTER_APP, TEAM_ID, epoch.id))).toBe(true)
    })

    it('rechecks task closure after waiting for a global concurrency slot', async () => {
      seedTeam(store, { collabMode: 'free' })
      const { deps, pendings } = makeSession()
      const orch = build(deps, undefined, 1)
      const first = orch.ensureConversationEpoch(TEAM_ID, 'native:holding-slot')
      const second = orch.ensureConversationEpoch(TEAM_ID, 'native:waiting-slot')
      await bus.send({ teamId: TEAM_ID, epochId: first.id, fromAppId: LEAD_APP, to: 'researcher', message: 'work', wait: false })
      await bus.send({ teamId: TEAM_ID, epochId: second.id, fromAppId: LEAD_APP, to: 'tester', message: 'work', wait: false })
      await flush()
      expect(pendings).toHaveLength(1)
      store.updateWorkItem(second.id, { status: 'completed' })
      pendings[0].resolve('done')
      await flush()
      expect(pendings).toHaveLength(1)
      expect(bus.isSessionOccupied(buildTeamSessionKey(TESTER_APP, TEAM_ID, second.id))).toBe(false)
      expect(store.getEpochById(second.id)?.workItem?.status).toBe('completed')
    })

    it('a turn that times out while still queued never reaches the session layer', async () => {
      vi.useFakeTimers()
      try {
        seedTeam(store, { collabMode: 'free' })
        const epoch = makeEpoch(store)
        const { deps, pendings } = makeSession()
        // Cap of 1, held by the first (never-resolving) turn; the second times
        // out at 1000ms while still waiting for a slot.
        const orch = build(deps, 1000, 1)
        const completeTurn = spyCompleteTurn(bus)

        await orch.wakeTarget({
          sessionKey: buildTeamSessionKey(RESEARCHER_APP, TEAM_ID, epoch.id),
          appId: RESEARCHER_APP,
          teamId: TEAM_ID,
          epochId: epoch.id,
          envelope: { id: 'c1', teamId: TEAM_ID, epochId: epoch.id, fromAppId: LEAD_APP, toAppId: RESEARCHER_APP, body: 'go', correlationId: 'c1', createdAt: Date.now() },
          trigger: { teamId: TEAM_ID, epochId: epoch.id, correlationId: 'c1', fromAppId: LEAD_APP, wait: false, kind: 'message' },
        })
        await orch.wakeTarget({
          sessionKey: buildTeamSessionKey(TESTER_APP, TEAM_ID, epoch.id),
          appId: TESTER_APP,
          teamId: TEAM_ID,
          epochId: epoch.id,
          envelope: { id: 'c2', teamId: TEAM_ID, epochId: epoch.id, fromAppId: LEAD_APP, toAppId: TESTER_APP, body: 'go', correlationId: 'c2', createdAt: Date.now() },
          trigger: { teamId: TEAM_ID, epochId: epoch.id, correlationId: 'c2', fromAppId: LEAD_APP, wait: false, kind: 'message' },
        })

        expect(deps.sendAppChatMessage).toHaveBeenCalledTimes(1)

        await vi.advanceTimersByTimeAsync(1001)

        const outcome = lastOutcome(completeTurn, buildTeamSessionKey(TESTER_APP, TEAM_ID, epoch.id))
        expect(outcome).toEqual({ kind: 'undelivered', reason: expect.stringContaining('could not start in time') })
        expect(vi.mocked(deps.closeTeamSession).mock.calls.some(([app]) => app === TESTER_APP)).toBe(false)
        expect(orch.getLastTurnTimeout(TEAM_ID, epoch.id, TESTER_APP)).toBeUndefined()
        pendings[0].resolve('done')
        await vi.advanceTimersByTimeAsync(0)
        expect(deps.sendAppChatMessage).toHaveBeenCalledTimes(1)
        await wakeMember(orch, epoch.id, TESTER_APP, 'successor')
        pendings[1].resolve('received by successor')
        await vi.advanceTimersByTimeAsync(0)
        expect(lastOutcome(completeTurn, buildTeamSessionKey(TESTER_APP, TEAM_ID, epoch.id))).toEqual({ kind: 'result', content: 'received by successor' })
      } finally {
        vi.useRealTimers()
      }
    })

    /**
     * A wake waiting for a slot has been decided but not started. A message
     * reaching the same session another way — the IM chat a member fronts —
     * must find it busy, or it starts a turn of its own and the wake starts a
     * second one on the same session once its slot frees.
     */
    function holdRecorder(deps: OrchestrationSessionDeps) {
      const held = new Map<string, number>()
      const holds: Array<{ cancelled: boolean; stoppedBy: 'user' | 'internal' | undefined; end(): void }> = []
      deps.holdTurn = (sessionKey) => {
        let ended = false
        held.set(sessionKey, (held.get(sessionKey) ?? 0) + 1)
        const hold = {
          signal: new AbortController().signal,
          cancelled: false,
          stoppedBy: undefined as 'user' | 'internal' | undefined,
          reset: false,
          bindSession: vi.fn(),
          releaseSession: vi.fn(),
          end: () => {
            if (ended) return
            ended = true
            held.set(sessionKey, (held.get(sessionKey) ?? 0) - 1)
          },
        }
        holds.push(hold)
        return hold
      }
      return { isHeld: (sessionKey: string) => (held.get(sessionKey) ?? 0) > 0, holds }
    }

    function wakeMember(orch: ReturnType<typeof build>, epochId: string, appId: string, corr: string) {
      return orch.wakeTarget({
        sessionKey: buildTeamSessionKey(appId, TEAM_ID, epochId),
        appId,
        teamId: TEAM_ID,
        epochId,
        envelope: { id: corr, teamId: TEAM_ID, epochId, fromAppId: LEAD_APP, toAppId: appId, body: 'go', correlationId: corr, createdAt: Date.now() },
        trigger: { teamId: TEAM_ID, epochId, correlationId: corr, fromAppId: LEAD_APP, wait: false, kind: 'message' },
      })
    }

    it.each(['retained', 'removed'] as const)('releases a direct remote wait permit exactly once, including a member since %s', async membership => {
      vi.useFakeTimers()
      try {
        seedTeam(store, { collabMode: 'free' })
        store.addMember({ teamId: TEAM_ID, appId: 'remote', memberName: 'remote', role: 'remote', isLead: false, aiProvisioned: false, addedAt: Date.now(), ownerNodeId: 'peer', origin: 'remote' })
        const epoch = makeEpoch(store)
        const { deps, pendings } = makeSession()
        deps.getMemberSpaceId = () => SPACE
        const orch = build(deps, 1000, 1)
        await wakeMember(orch, epoch.id, 'remote', 'receipt')
        const request = vi.mocked(deps.sendAppChatMessage).mock.calls[0][0]
        request.onRemoteDispatch?.()
        if (membership === 'removed') store.removeMember(TEAM_ID, 'remote')
        await vi.advanceTimersByTimeAsync(1000)
        expect(request.receiptWaitSignal?.reason).toEqual({ receiptWaitMs: 1000 })
        await wakeMember(orch, epoch.id, TESTER_APP, 'local')
        await wakeMember(orch, epoch.id, RESEARCHER_APP, 'queued')
        expect(pendings.map(p => p.teamContext.correlationId)).toEqual(['receipt', 'local'])
        pendings[0].resolve('late')
        await vi.advanceTimersByTimeAsync(0)
        expect(pendings).toHaveLength(2)
        expect(deps.closeTeamSession).not.toHaveBeenCalled()
        pendings[1].resolve('done')
        await vi.advanceTimersByTimeAsync(0)
        expect(pendings[2].teamContext.correlationId).toBe('queued')
      } finally { vi.useRealTimers() }
    })

    it('holds a session while its turn waits for a slot, and hands that hold to the turn', async () => {
      seedTeam(store, { collabMode: 'free' })
      const epoch = makeEpoch(store)
      const { deps, pendings } = makeSession()
      const { isHeld, holds } = holdRecorder(deps)
      const orch = build(deps, undefined, 1)
      const testerKey = buildTeamSessionKey(TESTER_APP, TEAM_ID, epoch.id)

      await wakeMember(orch, epoch.id, RESEARCHER_APP, 'c1')
      await wakeMember(orch, epoch.id, TESTER_APP, 'c2')
      await flush()

      expect(deps.sendAppChatMessage).toHaveBeenCalledTimes(1)
      expect(isHeld(testerKey)).toBe(true)

      pendings[0].resolve('done')
      await flush()

      const handed = vi.mocked(deps.sendAppChatMessage).mock.calls[1][0]
      expect(handed.conversationId).toBe(testerKey)
      expect(handed.turnStart).toBe(holds[1])

      pendings[1].resolve('done')
      await flush()
      expect(isHeld(testerKey)).toBe(false)
    })

    it('a turn that expires while queued releases its session without waiting for a slot', async () => {
      vi.useFakeTimers()
      try {
        seedTeam(store, { collabMode: 'free' })
        const epoch = makeEpoch(store)
        const { deps, pendings } = makeSession()
        const { isHeld } = holdRecorder(deps)
        const orch = build(deps, 1000, 1)
        const testerKey = buildTeamSessionKey(TESTER_APP, TEAM_ID, epoch.id)

        await wakeMember(orch, epoch.id, RESEARCHER_APP, 'c1')
        await wakeMember(orch, epoch.id, TESTER_APP, 'c2')
        await vi.advanceTimersByTimeAsync(1001)
        expect(isHeld(testerKey)).toBe(false)

        pendings[0].resolve('done')
        await vi.advanceTimersByTimeAsync(0)

        expect(isHeld(testerKey)).toBe(false)
        expect(deps.sendAppChatMessage).toHaveBeenCalledTimes(1)
      } finally {
        vi.useRealTimers()
      }
    })

    it('a turn stopped while queued gives the session back on reaching a slot, without setting up', async () => {
      // A system stop (task closed, chat cleared) reaches a wake still waiting
      // for its slot. Running it anyway only to halt it at the last step would
      // keep the chat busy through a whole session setup.
      seedTeam(store, { collabMode: 'free' })
      const epoch = makeEpoch(store)
      const { deps, pendings } = makeSession()
      const { isHeld, holds } = holdRecorder(deps)
      const orch = build(deps, undefined, 1)
      const testerKey = buildTeamSessionKey(TESTER_APP, TEAM_ID, epoch.id)
      const completeTurn = spyCompleteTurn(bus)

      await wakeMember(orch, epoch.id, RESEARCHER_APP, 'c1')
      await wakeMember(orch, epoch.id, TESTER_APP, 'c2')
      await flush()
      holds[1].cancelled = true
      holds[1].stoppedBy = 'internal'

      pendings[0].resolve('done')
      await flush()

      expect(deps.sendAppChatMessage).toHaveBeenCalledTimes(1)
      expect(isHeld(testerKey)).toBe(false)
      expect(lastOutcome(completeTurn, testerKey)).toEqual({ kind: 'undelivered', reason: 'Stopped before it could run' })
    })

    it("keeps a teammate's wake a person's stop caught waiting for a slot, for the member's next turn", async () => {
      seedTeam(store, { collabMode: 'free' })
      const epoch = makeEpoch(store)
      const { deps, pendings } = makeSession()
      const { isHeld, holds } = holdRecorder(deps)
      const noteTurnEnded = vi.fn()
      const orch = build(deps, undefined, 1, undefined, noteTurnEnded)
      const testerKey = buildTeamSessionKey(TESTER_APP, TEAM_ID, epoch.id)
      const completeTurn = spyCompleteTurn(bus)
      deps.recordStoppedInputs = vi.fn()

      await wakeMember(orch, epoch.id, RESEARCHER_APP, 'c1')
      await wakeMember(orch, epoch.id, TESTER_APP, 'c2')
      await flush()
      // What app-chat does for a person's stop: hold the member's mail, cancel the start.
      bus.holdSession(testerKey)
      holds[1].cancelled = true
      holds[1].stoppedBy = 'user'

      pendings[0].resolve('done')
      await flush()

      expect(deps.sendAppChatMessage).toHaveBeenCalledTimes(1)
      expect(isHeld(testerKey)).toBe(false)
      expect(lastOutcome(completeTurn, testerKey)).toBeUndefined()
      expect(noteTurnEnded).not.toHaveBeenCalledWith(expect.objectContaining({ appId: TESTER_APP }))
      expect(deps.recordStoppedInputs).not.toHaveBeenCalled()
      expect(bus.hasBufferedMessages(epoch.id)).toBe(true)

      await bus.send({ teamId: TEAM_ID, epochId: epoch.id, fromAppId: LEAD_APP, to: 'tester', message: 'after the stop', wait: false })
      await flush()
      const woken = vi.mocked(deps.sendAppChatMessage).mock.calls[1][0]
      expect(woken.conversationId).toBe(testerKey)
      expect(woken.message).toMatch(/go[\s\S]*after the stop/)
      expect(woken.recordedMessages).toHaveLength(2)
    })

    it('returns a wake a person stopped during its setup without writing its record twice', async () => {
      seedTeam(store, { collabMode: 'free' })
      const epoch = makeEpoch(store)
      const { deps } = makeSession()
      const orch = build(deps)
      const testerKey = buildTeamSessionKey(TESTER_APP, TEAM_ID, epoch.id)
      vi.mocked(deps.sendAppChatMessage).mockImplementationOnce(async () => ({ finalMessage: null, heldBack: { recorded: true, recordedInputIds: ['receiver-initial-input'] } }))

      bus.holdSession(testerKey)
      await wakeMember(orch, epoch.id, TESTER_APP, 'c2')
      await flush()
      expect(bus.hasBufferedMessages(epoch.id)).toBe(true)

      await bus.send({ teamId: TEAM_ID, epochId: epoch.id, fromAppId: LEAD_APP, to: 'tester', message: 'after the stop', wait: false })
      await flush()
      const woken = vi.mocked(deps.sendAppChatMessage).mock.calls[1][0]
      expect(woken.message).toMatch(/go[\s\S]*after the stop/)
      expect(woken.recordedMessages?.map((record) => record.content)).toEqual([expect.stringContaining('after the stop')])
      expect(woken.recordedInputIds).toEqual(['receiver-initial-input'])
    })

    it('preserves earlier input identities when a mixed batch is held a second time', async () => {
      seedTeam(store, { collabMode: 'free' })
      const epoch = makeEpoch(store)
      const { deps } = makeSession()
      const orch = build(deps)
      const testerKey = buildTeamSessionKey(TESTER_APP, TEAM_ID, epoch.id)
      vi.mocked(deps.sendAppChatMessage)
        .mockImplementationOnce(async () => ({ finalMessage: null, heldBack: { recorded: true, recordedInputIds: ['first-record'] } }))
        .mockImplementationOnce(async () => {
          bus.holdSession(testerKey)
          return { finalMessage: null, heldBack: { recorded: true, recordedInputIds: ['second-record'] } }
        })
      bus.holdSession(testerKey)
      await wakeMember(orch, epoch.id, TESTER_APP, 'held-first')
      await flush()
      await bus.send({ teamId: TEAM_ID, epochId: epoch.id, fromAppId: LEAD_APP, to: 'tester', message: 'second input', wait: false })
      await flush()
      expect(vi.mocked(deps.sendAppChatMessage).mock.calls[1][0].recordedInputIds).toEqual(['first-record'])
      expect(bus.getPendingRecordedInputIds(testerKey)).toEqual(['first-record', 'second-record'])
      await bus.send({ teamId: TEAM_ID, epochId: epoch.id, fromAppId: LEAD_APP, to: 'tester', message: 'third input', wait: false })
      await flush()
      const replay = vi.mocked(deps.sendAppChatMessage).mock.calls[2][0]
      expect(replay.recordedInputIds).toEqual(['first-record', 'second-record'])
      expect(replay.recordedMessages?.map(record => record.content)).toEqual([expect.stringContaining('third input')])
      expect(bus.getPendingRecordedInputIds(testerKey)).toEqual([])
    })

    it("voids the person's own 1:1 a stop caught waiting for a slot, keeping it in the record", async () => {
      seedTeam(store, { collabMode: 'free' })
      const epoch = makeEpoch(store)
      const { deps, pendings } = makeSession()
      const { holds } = holdRecorder(deps)
      const orch = build(deps, undefined, 1)
      const testerKey = buildTeamSessionKey(TESTER_APP, TEAM_ID, epoch.id)
      deps.recordStoppedInputs = vi.fn()

      await wakeMember(orch, epoch.id, RESEARCHER_APP, 'c1')
      const receiptOf = bus.send({ teamId: TEAM_ID, epochId: epoch.id, fromAppId: null, to: 'tester', message: 'my own words', wait: true })
      await vi.waitFor(() => expect(holds).toHaveLength(2))
      bus.holdSession(testerKey)
      holds[1].cancelled = true
      holds[1].stoppedBy = 'user'

      pendings[0].resolve('done')
      await flush()

      expect(deps.recordStoppedInputs).toHaveBeenCalledWith(testerKey, [expect.objectContaining({
        content: 'my own words', teamOrigin: expect.objectContaining({ kind: 'human_message' }),
      })])
      const settled = await receiptOf
      expect('status' in settled && settled.message).toContain('Stopped before it was read')
      expect(bus.hasBufferedMessages(epoch.id)).toBe(false)
    })
  })

  // ===========================================================================
  // Escalation routing
  // ===========================================================================

  describe('escalation routing', () => {
    it("escalationRouting='lead' never re-routes the question — it only shapes the prompt", async () => {
      // The preference tells a member to try its lead first; it must not take a
      // question the member addressed to a person and hand it to the lead. That
      // left both of them answering while the member had stopped waiting.
      seedTeam(store, { collabMode: 'free', escalationRouting: 'lead' })
      const epoch = makeEpoch(store)
      const { deps, pendings } = makeSession()
      const orch = build(deps)

      // Lead dispatches to researcher.
      await bus.send({ teamId: TEAM_ID, epochId: epoch.id, fromAppId: LEAD_APP, to: 'researcher', message: 'go', wait: false })
      // Researcher escalates.
      const corr = pendings[0].teamContext.correlationId
      orch.captureReport(corr, { kind: 'escalation', content: 'need a decision' })
      pendings[0].resolve()
      await flush()

      const leadWake = pendings.find((p) => p.conversationId === buildTeamSessionKey(LEAD_APP, TEAM_ID, epoch.id))
      expect(leadWake).toBeUndefined()
      // …and the person is the one shown as owing an answer, on every board.
      expect(orch.getMemberStatus(RESEARCHER_APP)).toBe('waiting_user')
    })

    it("escalationRouting='user' flips the team to waiting_user and marks the member", async () => {
      seedTeam(store, { collabMode: 'free', escalationRouting: 'user' })
      const epoch = makeEpoch(store)
      const { deps, pendings } = makeSession()
      const orch = build(deps)

      await bus.send({ teamId: TEAM_ID, epochId: epoch.id, fromAppId: LEAD_APP, to: 'researcher', message: 'go', wait: false })
      const corr = pendings[0].teamContext.correlationId
      orch.captureReport(corr, { kind: 'escalation', content: 'need a decision' })
      pendings[0].resolve()
      await flush()

      // The team surfaces the pending decision; the escalating member reads as waiting_user.
      expect(store.getTeamById(TEAM_ID)!.status).toBe('waiting_user')
      expect(orch.getMemberStatus(RESEARCHER_APP)).toBe('waiting_user')
    })

    it('resumeFromEscalation clears waiting, wakes the member, and routes completion to the lead', async () => {
      seedTeam(store, { collabMode: 'free', escalationRouting: 'user' })
      const epoch = makeEpoch(store)
      const { deps, pendings } = makeSession()
      const orch = build(deps)

      await bus.send({ teamId: TEAM_ID, epochId: epoch.id, fromAppId: LEAD_APP, to: 'researcher', message: 'go', wait: false })
      const corr = pendings[0].teamContext.correlationId
      orch.captureReport(corr, { kind: 'escalation', content: 'need a decision' })
      pendings[0].resolve()
      await flush()
      expect(store.getTeamById(TEAM_ID)!.status).toBe('waiting_user')

      const before = pendings.length
      const ok = await orch.resumeFromEscalation({ teamId: TEAM_ID, epochId: epoch.id, appId: RESEARCHER_APP, response: 'skip it' })
      expect(ok).toBe(true)
      await flush()

      // Team back to running; the member is woken again with the decision, and its
      // completion is addressed to the lead so coordination resumes.
      expect(store.getTeamById(TEAM_ID)!.status).toBe('running')
      const resumeWake = pendings.slice(before).find((p) => p.conversationId === buildTeamSessionKey(RESEARCHER_APP, TEAM_ID, epoch.id))
      expect(resumeWake).toBeTruthy()
      expect(resumeWake!.teamContext.fromAppId).toBe(LEAD_APP)
      expect(orch.getMemberStatus(RESEARCHER_APP)).toBe('working')
    })

    it('restores the asking turn\u2019s origin on the resume wake', async () => {
      // The resume trigger is rebuilt from the persisted question, so the origin
      // must travel through resumeFromEscalation or the resumed turn would serve
      // an outside request with the owner's own reach.
      seedTeam(store, { collabMode: 'free', escalationRouting: 'user' })
      const epoch = makeEpoch(store)
      const { deps, pendings } = makeSession()
      const orch = build(deps)

      await bus.send({ teamId: TEAM_ID, epochId: epoch.id, fromAppId: LEAD_APP, to: 'researcher', message: 'go', wait: false })
      orch.captureReport(pendings[0].teamContext.correlationId, { kind: 'escalation', content: 'need a decision' })
      pendings[0].resolve()
      await flush()

      const before = pendings.length
      const ok = await orch.resumeFromEscalation({
        teamId: TEAM_ID, epochId: epoch.id, appId: RESEARCHER_APP, response: 'skip it', origin: 'guest',
      })
      expect(ok).toBe(true)
      await flush()

      const resumeWake = pendings.slice(before).find((p) => p.conversationId === buildTeamSessionKey(RESEARCHER_APP, TEAM_ID, epoch.id))
      expect(resumeWake).toBeTruthy()
      expect(resumeWake!.teamContext.origin).toBe('guest')
    })

    it.each([
      ['a run', null, 'colleague'],
      ['an IM chat\u2019s conversation', 'inst-1:group:chat-9', 'guest'],
    ] as const)('reads a question persisted before origins had kinds in %s', async (_label, chatKey, expected) => {
      seedTeam(store, { collabMode: 'free', escalationRouting: 'user' })
      const { deps, pendings } = makeSession()
      const orch = build(deps)
      const epoch = chatKey ? orch.ensureConversationEpoch(TEAM_ID, chatKey) : makeEpoch(store)

      expect(await orch.resumeFromEscalation({
        teamId: TEAM_ID, epochId: epoch.id, appId: RESEARCHER_APP, response: 'skip it', external: true,
      })).toBe(true)
      await flush()

      const resumeWake = pendings.find((p) => p.conversationId === buildTeamSessionKey(RESEARCHER_APP, TEAM_ID, epoch.id))
      expect(resumeWake!.teamContext.origin).toBe(expected)
    })

    it('leaves a local escalation\u2019s resume wake unstamped', async () => {
      seedTeam(store, { collabMode: 'free', escalationRouting: 'user' })
      const epoch = makeEpoch(store)
      const { deps, pendings } = makeSession()
      const orch = build(deps)

      await bus.send({ teamId: TEAM_ID, epochId: epoch.id, fromAppId: LEAD_APP, to: 'researcher', message: 'go', wait: false })
      orch.captureReport(pendings[0].teamContext.correlationId, { kind: 'escalation', content: 'need a decision' })
      pendings[0].resolve()
      await flush()

      const before = pendings.length
      expect(await orch.resumeFromEscalation({
        teamId: TEAM_ID, epochId: epoch.id, appId: RESEARCHER_APP, response: 'skip it',
      })).toBe(true)
      await flush()

      const resumeWake = pendings.slice(before).find((p) => p.conversationId === buildTeamSessionKey(RESEARCHER_APP, TEAM_ID, epoch.id))
      expect(resumeWake!.teamContext.origin).toBeUndefined()
    })

    it('the resume wake quotes the question it answers', async () => {
      seedTeam(store, { collabMode: 'free', escalationRouting: 'user' })
      const epoch = makeEpoch(store)
      const { deps, pendings } = makeSession()
      const orch = build(deps)

      await bus.send({ teamId: TEAM_ID, epochId: epoch.id, fromAppId: LEAD_APP, to: 'researcher', message: 'go', wait: false })
      orch.captureReport(pendings[0].teamContext.correlationId, { kind: 'escalation', content: 'need a decision' })
      pendings[0].resolve()
      await flush()

      await orch.resumeFromEscalation({
        teamId: TEAM_ID,
        epochId: epoch.id,
        appId: RESEARCHER_APP,
        response: 'use the staging account',
        question: 'Which test account\n\nshould I use?',
      })
      await flush()

      // A member can owe several answers at once and they return in whatever
      // order the person works through them: unquoted, an answer binds to the
      // wrong question.
      const calls = (deps.sendAppChatMessage as any).mock.calls
      const body = calls[calls.length - 1][0].message as string
      expect(body).toContain('You asked: "Which test account should I use?"')
      expect(body).toContain('use the staging account')
    })

    it('a human archive during a turn prevents pending mailbox work from starting', async () => {
      seedTeam(store, { collabMode: 'free' })
      const epoch = makeEpoch(store)
      const { deps, pendings } = makeSession()
      const orch = build(deps)

      // The lead is mid-turn; a teammate's message queues behind it.
      await bus.send({ teamId: TEAM_ID, epochId: epoch.id, fromAppId: RESEARCHER_APP, to: 'lead', message: 'first', wait: false })
      await flush()
      const dispatchesBefore = (deps.sendAppChatMessage as ReturnType<typeof vi.fn>).mock.calls.length

      await bus.send({ teamId: TEAM_ID, epochId: epoch.id, fromAppId: TESTER_APP, to: 'lead', message: 'queued behind it', wait: false })
      expect(bus.hasBufferedMessages(epoch.id)).toBe(true)

      // The human archives this work while its lead is still finishing.
      store.updateWorkItem(epoch.id, { status: 'completed' })
      await orch.sealConversationEpoch(TEAM_ID, epoch.id, 'completed', 'Archived by owner')
      pendings[pendings.length - 1].resolve('wrapping up')
      await flush()

      // Nothing new was started on a session that is being torn down.
      expect((deps.sendAppChatMessage as ReturnType<typeof vi.fn>).mock.calls.length).toBe(dispatchesBefore)
      // And the envelope was not left stranded either: the seal discards it,
      // counted rather than silent (`resetEpoch`).
      expect(bus.hasBufferedMessages(epoch.id)).toBe(false)
      expect(store.getEpochById(epoch.id)?.endedAt).not.toBeNull()
    })

    it('an ordinary turn ending still drains the mailbox', async () => {
      // The guard must key on this epoch ending, not on "a turn ended" — or the
      // fix would silently strand every queued message behind every turn.
      seedTeam(store, { collabMode: 'free' })
      const epoch = makeEpoch(store)
      const { deps, pendings } = makeSession()
      build(deps)

      await bus.send({ teamId: TEAM_ID, epochId: epoch.id, fromAppId: RESEARCHER_APP, to: 'lead', message: 'first', wait: false })
      await flush()
      const dispatchesBefore = (deps.sendAppChatMessage as ReturnType<typeof vi.fn>).mock.calls.length

      await bus.send({ teamId: TEAM_ID, epochId: epoch.id, fromAppId: TESTER_APP, to: 'lead', message: 'queued behind it', wait: false })
      pendings[pendings.length - 1].resolve('done')
      await flush()

      expect((deps.sendAppChatMessage as ReturnType<typeof vi.fn>).mock.calls.length).toBe(dispatchesBefore + 1)
    })

    it('resumeFromEscalation returns false when the epoch is gone (no solo fallback)', async () => {
      seedTeam(store, { escalationRouting: 'user' })
      const { deps } = makeSession()
      const orch = build(deps)
      const ok = await orch.resumeFromEscalation({ teamId: TEAM_ID, epochId: 'missing', appId: RESEARCHER_APP, response: 'x' })
      expect(ok).toBe(false)
    })
  })

  // ===========================================================================
  // Member status pulse (turns the bus did not run)
  // ===========================================================================

  describe('noteMemberStatusChanged', () => {
    it('announces every edge to the federation egress and one coalesced push to viewers', () => {
      seedTeam(store)
      const { deps } = makeSession()
      const observed: string[] = []
      bus = createMessageBus({
        store,
        hooks: { wakeTarget: (p) => orch.wakeTarget(p), isBusy: (k) => orch.isBusy(k) },
      })
      const orch = createOrchestration({
        store,
        bus,
        session: deps,
        onMemberStatusChanged: (teamId) => observed.push(teamId),
      })
      sendToRenderer.mockClear()
      broadcastToAll.mockClear()

      vi.useFakeTimers()
      try {
        // A member's status is derived, never stored, so a turn run outside the
        // bus (a person's 1:1 chat, an IM turn) reaches viewers only through this
        // seam. Both its edges land inside one coalescing window.
        orch.noteMemberStatusChanged(TEAM_ID)
        orch.noteMemberStatusChanged(TEAM_ID)

        // The federation egress needs every edge (it throttles on its own side).
        expect(observed).toEqual([TEAM_ID, TEAM_ID])
        // The viewer push is coalesced, so a chatty team cannot storm the UI.
        expect(sendToRenderer).not.toHaveBeenCalled()

        vi.advanceTimersByTime(1000)
        const pushed = sendToRenderer.mock.calls.filter(([channel]) => channel === 'team:updated')
        expect(pushed).toHaveLength(1)
        expect(pushed[0][1]).toMatchObject({ teamId: TEAM_ID })
        expect(broadcastToAll.mock.calls.filter(([channel]) => channel === 'team:updated')).toHaveLength(1)
      } finally {
        vi.useRealTimers()
      }
    })

    it('keeps the person-level working set in memory, settled after each edge', () => {
      seedTeam(store)
      const { deps, active } = makeSession()
      const worked: string[] = []
      bus = createMessageBus({
        store,
        hooks: { wakeTarget: (p) => orch.wakeTarget(p), isBusy: (k) => orch.isBusy(k) },
      })
      const orch = createOrchestration({
        store,
        bus,
        session: deps,
        onMemberWorkChanged: (appId) => worked.push(appId),
      })
      const epoch = orch.ensureConversationEpoch(TEAM_ID, 'native:working-set')
      const sessionKey = buildTeamSessionKey(RESEARCHER_APP, TEAM_ID, epoch.id)

      vi.useFakeTimers()
      try {
        orch.noteEpochTurn(TEAM_ID, epoch.id, true)
        active.add(sessionKey)
        orch.noteMemberStatusChanged(TEAM_ID, RESEARCHER_APP)
        orch.noteMemberStatusChanged(TEAM_ID, RESEARCHER_APP)
        expect(orch.isMemberWorking(RESEARCHER_APP)).toBe(false)
        vi.advanceTimersByTime(1000)
        expect(orch.isMemberWorking(RESEARCHER_APP)).toBe(true)
        expect(worked).toEqual([RESEARCHER_APP])

        // The end edge fires while the slot is still held; the read waits for it to free.
        orch.noteMemberStatusChanged(TEAM_ID, RESEARCHER_APP)
        active.delete(sessionKey)
        vi.advanceTimersByTime(1000)
        expect(orch.isMemberWorking(RESEARCHER_APP)).toBe(false)
        expect(worked).toEqual([RESEARCHER_APP, RESEARCHER_APP])

        // An edge that changes nothing pushes nothing.
        orch.noteMemberStatusChanged(TEAM_ID, RESEARCHER_APP)
        vi.advanceTimersByTime(1000)
        expect(worked).toHaveLength(2)
      } finally {
        vi.useRealTimers()
      }
    })
  })

  // ===========================================================================
  // Circuit breach → escalate + seal
  // ===========================================================================

  describe('circuit breach', () => {
    it('on breach, escalates to the user and seals the epoch', async () => {
      seedTeam(store, { collabMode: 'free' })
      const { deps, pendings, cleared } = makeSession()
      // Tight message cap so the second send trips the breaker.
      bus = createMessageBus({
        store,
        hooks: { wakeTarget: (p) => orch.wakeTarget(p), isBusy: (k) => orch.isBusy(k) },
        circuitOverrides: { maxMessages: 1 },
      })
      const orch = createOrchestration({ store, bus, session: deps })
      const epoch = await orch.startEpoch(TEAM_ID)
      // The lead-start wake consumed one message slot? No — startEpoch wakes via
      // wakeTarget directly (not bus.send), so the counter is still 0. Drive two
      // real sends to trip the cap.
      await bus.send({ teamId: TEAM_ID, epochId: epoch.id, fromAppId: LEAD_APP, to: 'researcher', message: '1', wait: false })
      await expect(
        bus.send({ teamId: TEAM_ID, epochId: epoch.id, fromAppId: LEAD_APP, to: 'researcher', message: '2', wait: false })
      ).rejects.toThrow()
      await flush()

      // Breach handler escalated to the user (broadcast) and sealed the epoch.
      expect(broadcastToAll).toHaveBeenCalledWith('app:escalation:new', expect.objectContaining({ teamId: TEAM_ID, system: true }))
      const team = store.getTeamById(TEAM_ID)!
      expect(team.status).toBe('idle')
      expect(team.currentEpochId).toBeNull()
      expect(store.getEpochById(epoch.id)?.endReason).toBe('error')
      expect(cleared.length).toBeGreaterThan(0)
      void pendings
    })
  })

  // ===========================================================================
  // Prompt context projection
  // ===========================================================================

  describe('buildPromptContext', () => {
    it('keeps stable system context when temporary peers join while still resolving a temporary caller', () => {
      seedTeam(store)
      makeEpoch(store, EPOCH_ID)
      const orch = build(makeSession().deps)
      const before = buildTeamEntry(orch.buildPromptContext(TEAM_ID, LEAD_APP, EPOCH_ID)!)
      for (const [appId, memberName] of [['temporary-1', 'First helper'], ['temporary-2', 'Second helper']]) {
        store.participants.insert({ teamId: TEAM_ID, epochId: EPOCH_ID, appId, memberName, parentAppId: LEAD_APP,
          role: 'Review', isLead: false, aiProvisioned: false, isTemporary: true, addedAt: Date.now() })
      }
      expect(buildTeamEntry(orch.buildPromptContext(TEAM_ID, LEAD_APP, EPOCH_ID)!)).toBe(before)
      const temporary = orch.buildPromptContext(TEAM_ID, 'temporary-1', EPOCH_ID)!
      expect(temporary.selfMemberName).toBe('First helper')
      expect(temporary.selfIsDisposable).toBe(true)
      expect(temporary.roster.some(member => member.memberName === 'Second helper')).toBe(false)
      expect(store.listMembersByTeam(TEAM_ID, EPOCH_ID)).toHaveLength(5)
    })

    it('projects the title of the requested task, not another open task or the standing goal', () => {
      seedTeam(store)
      const orch = build(makeSession().deps)
      const first = orch.ensureConversationEpoch(TEAM_ID, 'native:first', 'Check revisions')
      const second = orch.ensureConversationEpoch(TEAM_ID, 'native:second')
      store.updateWorkItem(first.id, { title: 'Revised brief' })
      expect(orch.buildPromptContext(TEAM_ID, LEAD_APP, first.id)?.taskTitle).toBe('Revised brief')
      expect(orch.buildPromptContext(TEAM_ID, LEAD_APP, second.id)?.taskTitle).toBe('')
    })

    it('projects roster with topology contactability, per member', () => {
      seedTeam(store, { collabMode: 'structured' })
      makeEpoch(store, EPOCH_ID)
      const { deps } = makeSession()
      const orch = build(deps)

      const ctx = orch.buildPromptContext(TEAM_ID, RESEARCHER_APP, EPOCH_ID)!
      expect(ctx.selfMemberName).toBe('researcher')
      expect(ctx.collabMode).toBe('structured')
      expect(ctx.roster.filter((m) => m.contactable).map((m) => m.memberName)).toEqual(['lead'])

      // The lead, by contrast, may contact researcher + tester.
      const leadCtx = orch.buildPromptContext(TEAM_ID, LEAD_APP, EPOCH_ID)!
      const contactable = leadCtx.roster.filter((m) => m.contactable).map((m) => m.memberName).sort()
      expect(contactable).toEqual(['researcher', 'tester'])
      // Ids name a request's sender; they are never rendered.
      expect(leadCtx.roster.map((m) => m.appId).sort()).toEqual([RESEARCHER_APP, TESTER_APP].sort())
      expect(buildTeamEntry(leadCtx)).not.toContain(RESEARCHER_APP)
    })

    it('names the IM chat a conversation serves, and nothing for any other piece of work', () => {
      seedTeam(store)
      const orch = build(makeSession().deps)
      const chat = orch.ensureConversationEpoch(TEAM_ID, 'inst-1:direct:user-7')
      const native = orch.ensureConversationEpoch(TEAM_ID, 'native:abc')
      expect(orch.buildPromptContext(TEAM_ID, RESEARCHER_APP, chat.id)!.chatKey).toBe('inst-1:direct:user-7')
      expect(orch.buildPromptContext(TEAM_ID, RESEARCHER_APP, native.id)!.chatKey).toBe('native:abc')
      expect(orch.buildPromptContext(TEAM_ID, RESEARCHER_APP, 'missing')).toBeNull()
    })

    it('gives the member its team folder for the epoch its session serves', () => {
      seedTeam(store)
      makeEpoch(store, 'epoch-9')
      const { deps } = makeSession()
      const asked: Array<[string, string, string]> = []
      const folders = {
        forMember: (teamId: string, epochId: string, appId: string) => {
          asked.push([teamId, epochId, appId])
          return { shared: `/tf/${epochId}`, self: `/tf/${epochId}/${appId}` }
        },
        ofTaskAssignee: () => null,
        sharedDir: () => '',
        remove: async () => {},
        prune: async () => {},
      }
      const orch = createOrchestration({ store, bus: createMessageBus({ store, hooks: {} as never }), session: deps, teamFolders: folders })

      expect(orch.buildPromptContext(TEAM_ID, RESEARCHER_APP, 'epoch-9')!.teamFolder).toEqual({
        shared: '/tf/epoch-9',
        self: `/tf/epoch-9/${RESEARCHER_APP}`,
      })
      expect(asked).toEqual([[TEAM_ID, 'epoch-9', RESEARCHER_APP]])
      expect(build(deps).buildPromptContext(TEAM_ID, RESEARCHER_APP, 'epoch-9')!.teamFolder).toBeNull()
    })

    // What app-chat withholds memory and the digital-human tools on. True only
    // when BOTH halves hold: a temporary team does not by itself make a member
    // disposable — one the person installed survives the team's end.
    describe('selfIsDisposable', () => {
      const make = () => build(makeSession().deps)

      it('is true for a member the temporary collaboration built', () => {
        seedTeam(store, { ephemeral: true, aiProvisioned: true, collabMode: 'free' })
        makeEpoch(store, EPOCH_ID)
        store.renameEpoch(EPOCH_ID, 'Private collaboration')
        const context = make().buildPromptContext(TEAM_ID, RESEARCHER_APP, EPOCH_ID)!
        expect(context.selfIsDisposable).toBe(true)
        expect(context.taskTitle).toBeUndefined()
      })

      it('is false for a digital human the person installed, even in a temporary collaboration', () => {
        seedTeam(store, { ephemeral: true, aiProvisioned: false, collabMode: 'free' })
        makeEpoch(store, EPOCH_ID)
        expect(make().buildPromptContext(TEAM_ID, RESEARCHER_APP, EPOCH_ID)!.selfIsDisposable).toBe(false)
      })

      it('is false for an AI-built member of a persistent team — the team outlives the work', () => {
        seedTeam(store, { aiProvisioned: true })
        makeEpoch(store, EPOCH_ID)
        expect(make().buildPromptContext(TEAM_ID, RESEARCHER_APP, EPOCH_ID)!.selfIsDisposable).toBe(false)
      })
    })
  })

  describe('getObservableStatus', () => {
    it('reports an office as running while a member serves a turn outside a run', async () => {
      // The reported symptom: a conversation turn is not a run, so the stored
      // status stayed idle while that member's avatar was visibly working.
      seedTeam(store)
      const { deps, pendings } = makeSession()
      const orch = build(deps)
      const epoch = orch.ensureConversationEpoch(TEAM_ID, 'direct:researcher', 'Side chat')

      expect(store.getTeamById(TEAM_ID)!.status).toBe('idle')
      expect(orch.getObservableStatus(TEAM_ID)).toBe('idle')

      const receipt = bus.send({
        teamId: TEAM_ID, epochId: epoch.id, fromAppId: LEAD_APP,
        to: 'researcher', message: 'take a look', wait: false,
      })
      await flush()
      expect(bus.isSessionOccupied(buildTeamSessionKey(RESEARCHER_APP, TEAM_ID, epoch.id))).toBe(true)
      expect(orch.getObservableStatus(TEAM_ID)).toBe('running')
      // Still stored as idle — the office never started a run of its own.
      expect(store.getTeamById(TEAM_ID)!.status).toBe('idle')

      pendings[0].resolve('done')
      await receipt
      await flush()
      expect(orch.getObservableStatus(TEAM_ID)).toBe('idle')
    })

    it('never overrides a stored status that says more than idle', () => {
      seedTeam(store)
      store.updateTeamStatus(TEAM_ID, 'waiting_user')
      const { deps } = makeSession()
      const orch = build(deps)
      // A decision owed is something a live read cannot see, so it must win.
      expect(orch.getObservableStatus(TEAM_ID)).toBe('waiting_user')
    })
  })

  // ===========================================================================
  // System prompt stability. The team Entry is frozen into the agent session's
  // reuse fingerprint: a per-turn difference rebuilds the CC subprocess every
  // turn, aborting whichever turn is still streaming.
  // ===========================================================================

  describe('team Entry stability across turns', () => {
    it('is byte-identical for consecutive turns with different senders', async () => {
      seedTeam(store, { collabMode: 'free' })
      const epoch = makeEpoch(store)
      const { deps, pendings } = makeSession()
      const orch = build(deps)
      const researcherEntry = () => buildTeamEntry(orch.buildPromptContext(TEAM_ID, RESEARCHER_APP, epoch.id)!)

      // Turn 1: the lead sends.
      await bus.send({
        teamId: TEAM_ID, epochId: epoch.id, fromAppId: LEAD_APP, to: 'researcher', message: 'go',
      })
      await flush()
      const firstEntry = researcherEntry()
      const firstMessage = (deps.sendAppChatMessage as ReturnType<typeof vi.fn>).mock.calls[0][0].message
      pendings[0].resolve('done')
      await flush()

      // Turn 2: a periodic check — a different sender (none at all). A one-shot
      // check queues rather than skipping, which is what a check set for a
      // specific moment needs; the recurring kind passes 'skip'.
      await orch.wakeForCheck({
        teamId: TEAM_ID, epochId: epoch.id, appId: RESEARCHER_APP, body: '[Periodic check] look', onBusy: 'buffer',
      })
      await flush()

      expect(researcherEntry()).toBe(firstEntry)
      // Who started the turn did not disappear — it moved into the turn input.
      expect(firstEntry).not.toContain('This turn was started by')
      expect(firstMessage).toContain('[Team message from lead]')
      expect(firstMessage).toContain('go')
      // No header may promise that ending the turn delivers anything: replying is
      // an explicit team_send, and a header saying otherwise teaches members to
      // sign off AT a colleague instead of answering them.
      expect(firstMessage).not.toContain('awaiting your reply')
      expect(firstMessage).not.toContain('automatically delivered')
    })
  })

  // ===========================================================================
  // Runtime-originated wakes share the bus's busy gate. Starting a second turn
  // on a session key that already has one tears down the live subprocess.
  // ===========================================================================

  describe('runtime wakes vs a busy session', () => {
    /** Put the researcher mid-turn and return its session key. */
    async function startResearcherTurn(epochId: string): Promise<string> {
      await bus.send({
        teamId: TEAM_ID, epochId, fromAppId: LEAD_APP, to: 'researcher', message: 'go', wait: false,
      })
      await flush()
      return buildTeamSessionKey(RESEARCHER_APP, TEAM_ID, epochId)
    }

    it('starts a durable decision answer inside the live turn and settles at its ending', async () => {
      seedTeam(store, { collabMode: 'free', escalationRouting: 'user' })
      const epoch = makeEpoch(store)
      const { deps, pendings, injected } = makeSession({ acceptMidTurn: true })
      const orch = build(deps)
      await startResearcherTurn(epoch.id)
      const onDeferred = vi.fn()
      const onStarted = vi.fn()
      const onSettled = vi.fn()
      const params = { teamId: TEAM_ID, epochId: epoch.id, appId: RESEARCHER_APP, response: 'go ahead',
        continuationId: 'saved-answer', onDeferred, onStarted, onSettled }
      expect(await orch.resumeFromEscalation(params)).toBe(true)
      expect(onDeferred).not.toHaveBeenCalled()
      expect(onStarted).toHaveBeenCalledTimes(1)
      expect(injected).toHaveLength(1)
      expect(injected[0].message).toContain('go ahead')
      expect(onSettled).not.toHaveBeenCalled()
      await orch.resumeFromEscalation(params)
      expect(injected).toHaveLength(1)
      orch.noteMemberTurnEnded({ appId: RESEARCHER_APP, teamId: TEAM_ID, epochId: epoch.id, fate: { kind: 'ended' } })
      pendings[0].resolve('continued')
      await flush()
      expect(onSettled).toHaveBeenCalledTimes(1)
      expect(onSettled).toHaveBeenCalledWith(undefined)
      expect(deps.sendAppChatMessage).toHaveBeenCalledTimes(1)
    })

    it('settles a decision answer a stop took back unread with the turn that reads it, not the stopped one', async () => {
      seedTeam(store, { collabMode: 'free', escalationRouting: 'user' })
      const epoch = makeEpoch(store)
      const { deps, pendings, injected } = makeSession({ acceptMidTurn: true })
      const orch = build(deps)
      const researcherKey = await startResearcherTurn(epoch.id)
      const onSettled = vi.fn()
      expect(await orch.resumeFromEscalation({
        teamId: TEAM_ID, epochId: epoch.id, appId: RESEARCHER_APP, response: 'go ahead',
        continuationId: 'saved-answer', onDeferred: vi.fn(), onStarted: vi.fn(), onSettled,
      })).toBe(true)
      expect(injected).toHaveLength(1)

      // The member's owner stops before the member reads the answer.
      bus.holdSession(researcherKey)
      injected[0].onTakenBack?.([0])
      orch.noteMemberTurnEnded({ appId: RESEARCHER_APP, teamId: TEAM_ID, epochId: epoch.id, fate: { kind: 'ended' } })
      pendings[0].resolve('stopped')
      await flush()
      expect(onSettled).not.toHaveBeenCalled()
      expect(deps.sendAppChatMessage).toHaveBeenCalledTimes(1)

      // A teammate's next message starts the member's next turn, which reads the held answer.
      await bus.send({ teamId: TEAM_ID, epochId: epoch.id, fromAppId: LEAD_APP, to: 'researcher', message: 'next step', wait: false })
      await flush()
      expect(deps.sendAppChatMessage).toHaveBeenCalledTimes(2)
      expect((deps.sendAppChatMessage as ReturnType<typeof vi.fn>).mock.calls[1][0].message).toContain('go ahead')
      expect(onSettled).not.toHaveBeenCalled()
      pendings[1].resolve('continued')
      await flush()
      expect(onSettled).toHaveBeenCalledTimes(1)
      expect(onSettled).toHaveBeenCalledWith(undefined)
    })

    it('buffers an escalation resume and delivers it when the current turn ends', async () => {
      seedTeam(store, { collabMode: 'free', escalationRouting: 'user' })
      const epoch = makeEpoch(store)
      const { deps, pendings } = makeSession()
      const orch = build(deps)
      const researcherKey = await startResearcherTurn(epoch.id)
      expect(deps.sendAppChatMessage).toHaveBeenCalledTimes(1)

      const ok = await orch.resumeFromEscalation({
        teamId: TEAM_ID, epochId: epoch.id, appId: RESEARCHER_APP, response: 'go ahead',
      })
      await flush()

      // Accepted, but NOT started concurrently on the occupied session.
      expect(ok).toBe(true)
      expect(deps.sendAppChatMessage).toHaveBeenCalledTimes(1)

      // The occupying turn ends → the buffered resume is delivered.
      pendings[0].resolve('done')
      await flush()

      const resumed = pendings.slice(1).find((p) => p.conversationId === researcherKey)
      expect(resumed).toBeTruthy()
      const resumedMessage = (deps.sendAppChatMessage as ReturnType<typeof vi.fn>).mock.calls
        .find((c) => c[0].conversationId === researcherKey && c[0].message.includes('answered your question'))
      expect(resumedMessage).toBeTruthy()
    })

    it('drops a due periodic check on a busy member when the caller says skip', async () => {
      seedTeam(store, { collabMode: 'free' })
      const epoch = makeEpoch(store)
      const { deps, pendings } = makeSession()
      const orch = build(deps)
      const researcherKey = await startResearcherTurn(epoch.id)

      await orch.wakeForCheck({
        teamId: TEAM_ID, epochId: epoch.id, appId: RESEARCHER_APP, body: '[Periodic check] look',
        onBusy: 'skip',
      })
      await flush()
      expect(deps.sendAppChatMessage).toHaveBeenCalledTimes(1)

      // Dropped, not queued: the turn ending must not release a stale round.
      pendings[0].resolve('done')
      await flush()
      expect(pendings.slice(1).some((p) => p.conversationId === researcherKey)).toBe(false)
    })

    it('queues a due periodic check on a busy member when the caller says queue', async () => {
      seedTeam(store, { collabMode: 'free' })
      const epoch = makeEpoch(store)
      const { deps, pendings } = makeSession()
      const orch = build(deps)
      const researcherKey = await startResearcherTurn(epoch.id)

      // What a one-shot needs: there is no next round, so a busy moment must
      // not be the end of it.
      await orch.wakeForCheck({
        teamId: TEAM_ID, epochId: epoch.id, appId: RESEARCHER_APP, body: '[Periodic check] look',
        onBusy: 'buffer',
      })
      await flush()
      expect(deps.sendAppChatMessage).toHaveBeenCalledTimes(1)

      pendings[0].resolve('done')
      await flush()
      expect(pendings.slice(1).some((p) => p.conversationId === researcherKey)).toBe(true)
    })
  })
})

// ============================================
// Helpers
// ============================================

/** Insert a running epoch directly (for tests that don't exercise startEpoch). */
function makeEpoch(store: TeamStore, id = 'epoch-1'): TeamEpoch {
  const epoch: TeamEpoch = { id, teamId: TEAM_ID, startedAt: Date.now(), endedAt: null, endReason: null, summary: null, lifecycle: 'run' }
  store.insertEpoch(epoch)
  store.updateTeamCurrentEpoch(TEAM_ID, epoch.id)
  store.updateTeamStatus(TEAM_ID, 'running')
  return epoch
}

/** Spy on bus.completeTurn to capture the outcome it receives. */
function spyCompleteTurn(bus: MessageBus) {
  return vi.spyOn(bus, 'completeTurn')
}

function lastOutcome(spy: ReturnType<typeof spyCompleteTurn>, sessionKey: string): TurnCompletion | undefined {
  for (let i = spy.mock.calls.length - 1; i >= 0; i--) {
    const arg = spy.mock.calls[i][0]
    if (arg.sessionKey === sessionKey) return arg.outcome
  }
  return undefined
}

/**
 * Flush the detached completion chain (orchestration routes the outcome via a
 * void promise chain inside wakeTarget). A real macrotask tick plus several
 * microtask yields covers the withTimeout + .then().then() depth.
 */
async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve()
  await new Promise((r) => setTimeout(r, 0))
  for (let i = 0; i < 5; i++) await Promise.resolve()
}

/**
 * The native bus reaches the target of a waiting send through a queued
 * callback, a variable number of event-loop turns later than flush() covers.
 */
async function sentCount(deps: OrchestrationSessionDeps, count: number): Promise<void> {
  await vi.waitFor(() => expect(deps.sendAppChatMessage).toHaveBeenCalledTimes(count))
}
