/**
 * Unit tests for the publish gate in the team tools: what happens when a member
 * publishes a file reference.
 *
 * This is the seam where a wrong ref used to be accepted silently and only fail
 * hours later on a teammate's machine, so the assertions are about the board as
 * much as the reply — a refusal must leave NOTHING behind.
 *
 * Proven:
 *   - a valid ref is published and the receipt names the ref teammates will use;
 *   - an absolute path inside the work dir is stored in its portable relative
 *     form, so it still resolves on another machine;
 *   - a file outside the work dir, and a missing file, are refused — and no
 *     finding row is written;
 *   - a name another member already published is refused: two rows carrying one
 *     name are indistinguishable to every later reader, and this is the last
 *     moment anyone can still tell them apart;
 *   - republishing your OWN name is an update, not a collision, and a lead may
 *     attach a member's file to that member's task without tripping the gate;
 *   - a refused resultRef leaves the task status untouched too (no half-applied
 *     update that shows work as delivered without its deliverable);
 *   - a finding with content and no ref is unaffected by the gate;
 *   - a file in the caller's team folder is published as a `team:` ref, and a
 *     teammate's team-folder file is refused with nothing written;
 *   - two members publishing the same file name from their team folders do not
 *     collide, while the same name in the working directory still does.
 *
 * The shared parser, blackboard, store and filesystem are real.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, realpathSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

vi.mock('../../../../../src/main/http/websocket', () => ({ broadcastToAll: vi.fn() }))
vi.mock('../../../../../src/main/foundation/window.service', () => ({ sendToRenderer: vi.fn() }))
vi.mock('../../../../../src/main/services/agent/resolved-sdk', async () =>
  import('../../../../../src/main/services/agent/mcp/sdk-server'))

import { createDatabaseManager } from '../../../../../src/main/platform/store/database-manager'
import type { DatabaseManager } from '../../../../../src/main/platform/store/types'
import { TeamStore } from '../../../../../src/main/apps/team/store'
import { createParticipantService } from '../../../../../src/main/apps/team/participant-service'
import { MIGRATION_NAMESPACE, migrations } from '../../../../../src/main/apps/team/migrations'
import { createBlackboard } from '../../../../../src/main/apps/runtime/team/blackboard'
import { createTeamMcpServer } from '../../../../../src/main/apps/runtime/team/team-tools'
import type { TeamMcpContext } from '../../../../../src/main/apps/runtime/team/team-tools'
import type { MessageBus } from '../../../../../src/main/apps/runtime/team/message-bus'
import type { Team, TeamEpoch } from '../../../../../src/main/apps/team/types'
import { TEAM_TOOL_NAMES } from '../../../../../src/shared/apps/team-types'

const TEAM_ID = 'team-1'
const EPOCH_ID = 'epoch-1'
const APP_ID = 'app-writer'
const PEER_APP_ID = 'app-analyst'

type ToolReply = { content: Array<{ type: 'text'; text: string }>; isError?: boolean }

describe('team tools publish gate', () => {
  let dbManager: DatabaseManager
  let store: TeamStore
  let workDir: string
  let outside: string
  let teamShared: string
  let teamSelf: string
  let call: (toolName: string, input: Record<string, unknown>) => Promise<ToolReply>

  beforeEach(() => {
    dbManager = createDatabaseManager(':memory:')
    const db = dbManager.getAppDatabase()
    dbManager.runMigrations(db, MIGRATION_NAMESPACE, migrations)
    store = new TeamStore(db)

    const now = Date.now()
    const team: Team = {
      id: TEAM_ID,
      name: 'Team',
      owningSpaceId: 'space-a',
      goal: 'g',
      leadAppId: APP_ID,
      memberSourcing: 'manual',
      collabMode: 'free',
      escalationRouting: 'user',
      status: 'running',
      currentEpochId: EPOCH_ID,
      createdAt: now,
      updatedAt: now,
    }
    store.insertTeam(team)
    store.addMember({
      teamId: TEAM_ID,
      appId: APP_ID,
      memberName: 'writer',
      role: 'Writer',
      isLead: true,
      aiProvisioned: false,
      addedAt: now,
    })
    store.addMember({
      teamId: TEAM_ID,
      appId: PEER_APP_ID,
      memberName: 'analyst',
      role: 'Analyst',
      isLead: false,
      aiProvisioned: false,
      addedAt: now,
    })
    const epoch: TeamEpoch = {
      id: EPOCH_ID,
      teamId: TEAM_ID,
      startedAt: now,
      endedAt: null,
      endReason: null,
      summary: null,
      lifecycle: 'run',
    }
    store.insertEpoch(epoch)

    const root = realpathSync(mkdtempSync(join(tmpdir(), 'halo-publish-gate-')))
    workDir = join(root, 'project')
    outside = join(root, 'elsewhere')
    mkdirSync(workDir)
    mkdirSync(outside)
    teamShared = join(root, 'team-work', 'abc123def456')
    teamSelf = join(teamShared, 'writer')
    mkdirSync(teamSelf, { recursive: true })
    mkdirSync(join(teamShared, 'analyst'), { recursive: true })

    const ctx: TeamMcpContext = {
      teamId: TEAM_ID,
      epochId: EPOCH_ID,
      callerAppId: APP_ID,
      collabMode: 'free',
      selfIsLead: true,
      bus: {} as MessageBus,
      blackboard: createBlackboard({ store }),
      participants: createParticipantService({ store, getRuntime: () => null }),
      callerWorkDir: workDir,
      callerTeamFolder: { shared: teamShared, self: teamSelf },
      teamFolders: {
        ofTaskAssignee: (_teamId, _epochId, taskId) =>
          store.getTaskById(taskId)?.assigneeAppId === PEER_APP_ID ? join(teamShared, 'analyst') : null,
      },
      }
    const server = createTeamMcpServer(ctx)
    call = async (toolName, input) => {
      const result = await server.instance.callTool(toolName, input)
      if (!result) throw new Error(`tool not registered: ${toolName}`)
      return result as ToolReply
    }
  })

  afterEach(() => {
    dbManager.closeAll()
    rmSync(workDir, { recursive: true, force: true })
    rmSync(teamShared, { recursive: true, force: true })
  })

  const findings = () => store.listFindingsByEpoch(TEAM_ID, EPOCH_ID)

  function seedTask(assigneeAppId: string | null = APP_ID, taskId = 'task-1'): string {
    const now = Date.now()
    store.insertTask({
      id: taskId,
      teamId: TEAM_ID,
      epochId: EPOCH_ID,
      title: 'Write the design',
      assigneeAppId,
      status: 'in_progress',
      resultRef: null,
      note: null,
      parentId: null,
      createdByAppId: APP_ID,
      createdAt: now,
      updatedAt: now,
    })
    return taskId
  }

  /** A ref another member already put on the board. */
  function peerPublished(ref: string): void {
    store.insertFinding({
      id: `finding-peer-${ref}`,
      teamId: TEAM_ID,
      epochId: EPOCH_ID,
      authorAppId: PEER_APP_ID,
      body: null,
      ref,
      createdAt: Date.now(),
    })
  }

  describe('team_post_finding', () => {
    it('publishes an existing file and names the ref teammates will use', async () => {
      mkdirSync(join(workDir, 'docs'))
      writeFileSync(join(workDir, 'docs', 'design.md'), 'hello')

      const res = await call(TEAM_TOOL_NAMES.postFinding, { ref: 'docs/design.md' })
      expect(res.isError).toBeUndefined()
      expect(res.content[0].text).toContain('docs/design.md')
      expect(res.content[0].text).toContain(TEAM_TOOL_NAMES.readArtifact)
      expect(findings()[0]?.ref).toBe('docs/design.md')
    })

    it('stores an absolute path in its portable relative form', async () => {
      writeFileSync(join(workDir, 'notes.md'), 'hello')

      const res = await call(TEAM_TOOL_NAMES.postFinding, { ref: join(workDir, 'notes.md') })
      expect(res.isError).toBeUndefined()
      // What lands on the board must mean the same thing on a teammate's machine.
      expect(findings()[0]?.ref).toBe('notes.md')
    })

    it('refuses a file outside the work dir and writes nothing', async () => {
      writeFileSync(join(outside, 'secret.md'), 'hello')

      const res = await call(TEAM_TOOL_NAMES.postFinding, { ref: join(outside, 'secret.md') })
      expect(res.isError).toBe(true)
      expect(res.content[0].text).toContain('Nothing was published')
      expect(res.content[0].text).toContain(workDir)
      expect(findings()).toHaveLength(0)
    })

    it('refuses a ref whose file does not exist and writes nothing', async () => {
      const res = await call(TEAM_TOOL_NAMES.postFinding, { ref: 'docs/design.md' })
      expect(res.isError).toBe(true)
      expect(res.content[0].text).toContain('does not exist')
      expect(findings()).toHaveLength(0)
    })

    it('refuses a name another member already published and writes nothing', async () => {
      writeFileSync(join(workDir, 'report.md'), 'mine')
      peerPublished('report.md')

      const res = await call(TEAM_TOOL_NAMES.postFinding, { ref: 'report.md' })
      expect(res.isError).toBe(true)
      expect(res.content[0].text).toContain('Nothing was published')
      // A rename is the only move available to this agent, so the refusal has to
      // name the holder and offer it.
      expect(res.content[0].text).toContain('analyst')
      expect(res.content[0].text).toContain('Rename')
      expect(findings()).toHaveLength(1) // only the peer's row
    })

    it('collides on the STORED form, so an absolute path cannot slip past', async () => {
      writeFileSync(join(workDir, 'report.md'), 'mine')
      peerPublished('report.md')

      const res = await call(TEAM_TOOL_NAMES.postFinding, { ref: join(workDir, 'report.md') })
      expect(res.isError).toBe(true)
      expect(findings()).toHaveLength(1)
    })

    it('lets a member republish its own ref (an update, not a collision)', async () => {
      writeFileSync(join(workDir, 'notes.md'), 'v1')

      expect((await call(TEAM_TOOL_NAMES.postFinding, { ref: 'notes.md' })).isError).toBeUndefined()
      const second = await call(TEAM_TOOL_NAMES.postFinding, { ref: 'notes.md', content: 'v2 is up' })
      expect(second.isError).toBeUndefined()
      expect(findings()).toHaveLength(2)
    })

    it('leaves a content-only finding untouched', async () => {
      const res = await call(TEAM_TOOL_NAMES.postFinding, { content: 'competitor dropped prices' })
      expect(res.isError).toBeUndefined()
      expect(findings()[0]?.body).toBe('competitor dropped prices')
      expect(findings()[0]?.ref).toBeNull()
    })
  })

  describe('team folder', () => {
    it('publishes a file from the caller\u2019s team folder as a team ref', async () => {
      writeFileSync(join(teamSelf, 'review.md'), 'two nits')

      const res = await call(TEAM_TOOL_NAMES.postFinding, { ref: join(teamSelf, 'review.md') })
      expect(res.isError).toBeUndefined()
      expect(res.content[0].text).toContain('team:writer/review.md')
      expect(findings()[0]?.ref).toBe('team:writer/review.md')
    })

    it('refuses a teammate\u2019s team-folder file and writes nothing', async () => {
      writeFileSync(join(teamShared, 'analyst', 'draft.md'), 'not mine')

      const res = await call(TEAM_TOOL_NAMES.postFinding, { ref: 'team:analyst/draft.md' })
      expect(res.isError).toBe(true)
      expect(res.content[0].text).toContain('Nothing was published')
      expect(res.content[0].text).toContain(teamSelf)
      expect(findings()).toHaveLength(0)
    })

    it('does not collide with a teammate who used the same file name', async () => {
      writeFileSync(join(teamSelf, 'report.md'), 'mine')
      peerPublished('team:analyst/report.md')

      const res = await call(TEAM_TOOL_NAMES.postFinding, { ref: 'team:writer/report.md' })
      expect(res.isError).toBeUndefined()
      expect(findings().map((f) => f.ref).sort()).toEqual(['team:analyst/report.md', 'team:writer/report.md'])
    })

    it('attaches a team-folder file to a task as resultRef', async () => {
      const taskId = seedTask()
      writeFileSync(join(teamSelf, 'design-review.md'), 'ok')

      const res = await call(TEAM_TOOL_NAMES.updateTask, { taskId, status: 'done', resultRef: 'team:writer/design-review.md' })
      expect(res.isError).toBeUndefined()
      expect(store.getTaskById(taskId)?.resultRef).toBe('team:writer/design-review.md')
    })

    it('lets the lead attach a member\u2019s scratch file to that member\u2019s task', async () => {
      const taskId = seedTask(PEER_APP_ID, 'task-peer')
      writeFileSync(join(teamShared, 'analyst', 'findings.md'), 'the analyst\u2019s work')

      const res = await call(TEAM_TOOL_NAMES.updateTask, { taskId, status: 'done', resultRef: 'team:analyst/findings.md' })
      expect(res.isError).toBeUndefined()
      expect(store.getTaskById(taskId)?.resultRef).toBe('team:analyst/findings.md')
    })

    it('still refuses that file on another member\u2019s task or as the lead\u2019s own finding', async () => {
      const own = seedTask(APP_ID, 'task-own')
      writeFileSync(join(teamShared, 'analyst', 'findings.md'), 'x')

      const onOwnTask = await call(TEAM_TOOL_NAMES.updateTask, { taskId: own, status: 'done', resultRef: 'team:analyst/findings.md' })
      expect(onOwnTask.isError).toBe(true)
      expect(store.getTaskById(own)?.status).toBe('in_progress')
      const asFinding = await call(TEAM_TOOL_NAMES.postFinding, { ref: 'team:analyst/findings.md' })
      expect(asFinding.isError).toBe(true)
      expect(findings()).toHaveLength(0)
    })

    it('names both places when a file is outside them', async () => {
      writeFileSync(join(outside, 'secret.md'), 'hello')

      const res = await call(TEAM_TOOL_NAMES.postFinding, { ref: join(outside, 'secret.md') })
      expect(res.isError).toBe(true)
      expect(res.content[0].text).toContain(workDir)
      expect(res.content[0].text).toContain(teamSelf)
    })
  })

  describe('team_update_task', () => {
    it('uses the same full ID for assignee validation, status, activity and receipt', async () => {
      const taskId = seedTask(PEER_APP_ID, 'abcdef12-1234-4567-8888-010203040506')
      writeFileSync(join(teamShared, 'analyst', 'review.md'), 'review')
      const res = await call(TEAM_TOOL_NAMES.updateTask, { taskId: 'ABCDEF12', status: 'done', resultRef: 'team:analyst/review.md' })
      expect(res.isError).toBeUndefined()
      expect(res.content[0].text).toContain(taskId)
      expect(store.getTaskById(taskId)).toMatchObject({ status: 'done', resultRef: 'team:analyst/review.md' })
      expect(store.listActivityByEpoch(TEAM_ID, EPOCH_ID)).toMatchObject([{ kind: 'task_update', refId: taskId, status: 'done' }])
    })

    it('refuses ambiguous prefixes without a write, then accepts an exact ID', async () => {
      const first = seedTask(APP_ID, 'abcdef12-1234-4567-8888-010203040506')
      const second = seedTask(APP_ID, 'abcdef12-1234-4567-8888-010203040507')
      const update = (taskId: string) => call(TEAM_TOOL_NAMES.updateTask, { taskId, status: 'done' })
      const res = await update('abcdef12')
      expect(res.isError).toBe(true)
      expect(res.content[0].text).toContain('team_read_board')
      expect(store.listActivityByEpoch(TEAM_ID, EPOCH_ID)).toEqual([])
      expect((await update(first)).isError).toBeUndefined()
      expect(store.getTaskById(second)?.status).toBe('in_progress')
    })

    it('never updates another conversation or a closed board', async () => {
      const epoch = store.getEpochById(EPOCH_ID)!
      store.insertEpoch({ ...epoch, id: 'elsewhere' })
      const foreign = '12345678-1234-4567-8888-010203040506'
      const local = seedTask(APP_ID, 'abcdef12-1234-4567-8888-010203040506')
      store.insertTask({ ...store.getTaskById(local)!, id: foreign, epochId: 'elsewhere' })
      const update = (taskId: string) => call(TEAM_TOOL_NAMES.updateTask, { taskId, status: 'done' })
      expect((await update(foreign)).isError).toBe(true)
      expect((await update('12345678')).isError).toBe(true)
      store.endEpoch(EPOCH_ID, Date.now(), 'completed', null)
      expect((await update(local)).isError).toBe(true)
      expect((await update('abcdef12')).isError).toBe(true)
      expect(store.getTaskById(foreign)?.status).toBe('in_progress')
      expect(store.getTaskById(local)?.status).toBe('in_progress')
      expect(store.listActivityByEpoch(TEAM_ID, EPOCH_ID)).toEqual([])
    })

    it('attaches a valid resultRef in relative form', async () => {
      const taskId = seedTask()
      writeFileSync(join(workDir, 'design.md'), 'hello')

      const res = await call(TEAM_TOOL_NAMES.updateTask, {
        taskId,
        status: 'done',
        resultRef: join(workDir, 'design.md'),
      })
      expect(res.isError).toBeUndefined()
      const task = store.getTaskById(taskId)
      expect(task?.status).toBe('done')
      expect(task?.resultRef).toBe('design.md')
    })

    it('refuses the whole update when the resultRef is unusable', async () => {
      const taskId = seedTask()

      const res = await call(TEAM_TOOL_NAMES.updateTask, {
        taskId,
        status: 'done',
        resultRef: 'docs/design.md',
      })
      expect(res.isError).toBe(true)
      expect(res.content[0].text).toContain('was NOT updated')
      // A task shown done with its deliverable silently dropped is the same
      // false success the gate exists to end.
      const task = store.getTaskById(taskId)
      expect(task?.status).toBe('in_progress')
      expect(task?.resultRef).toBeNull()
    })

    it('refuses a resultRef another member already published, leaving the task untouched', async () => {
      const taskId = seedTask()
      writeFileSync(join(workDir, 'design.md'), 'mine')
      peerPublished('design.md')

      const res = await call(TEAM_TOOL_NAMES.updateTask, {
        taskId,
        status: 'done',
        resultRef: 'design.md',
      })
      expect(res.isError).toBe(true)
      expect(res.content[0].text).toContain('was NOT updated')
      expect(res.content[0].text).toContain('analyst')
      const task = store.getTaskById(taskId)
      expect(task?.status).toBe('in_progress')
      expect(task?.resultRef).toBeNull()
    })

    it('attaches a member\u2019s own published file to that member\u2019s task', async () => {
      // The caller is the lead, but the ref belongs to the ASSIGNEE who published
      // it: keying the check on the caller would refuse a ref that still resolves
      // to exactly one producer.
      const taskId = seedTask(PEER_APP_ID, 'task-peer')
      writeFileSync(join(workDir, 'design.md'), 'the analyst\u2019s file')
      peerPublished('design.md')

      const res = await call(TEAM_TOOL_NAMES.updateTask, {
        taskId,
        status: 'done',
        resultRef: 'design.md',
      })
      expect(res.isError).toBeUndefined()
      expect(store.getTaskById(taskId)?.resultRef).toBe('design.md')
    })

    it('updates status normally when no resultRef is given', async () => {
      const taskId = seedTask()

      const res = await call(TEAM_TOOL_NAMES.updateTask, { taskId, status: 'blocked', note: 'waiting' })
      expect(res.isError).toBeUndefined()
      expect(store.getTaskById(taskId)?.status).toBe('blocked')
    })
  })
})
