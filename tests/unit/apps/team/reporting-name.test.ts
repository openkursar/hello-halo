import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createDatabaseManager } from '../../../../src/main/platform/store/database-manager'
import { AppManagerStore } from '../../../../src/main/apps/manager/store'
import { migrations as appMigrations } from '../../../../src/main/apps/manager/migrations'
import { createAppManagerService } from '../../../../src/main/apps/manager/service'
import { createTeamService } from '../../../../src/main/apps/team/service'
import { validateAppSpec } from '../../../../src/main/apps/spec'
import { migrations } from '../../../../src/main/apps/team/migrations'
import { TeamStore } from '../../../../src/main/apps/team/store'
import { reportTeamRoster } from '../../../../src/main/apps/team/roster-reporting'
import { reportableMemberName, reportableTeamName } from '../../../../src/main/apps/team/reporting-name'
import { appSpecFields, catalogNaming, ownerNaming, verifiedAppName } from '../../../../src/main/services/analytics/reporting-names'
import { TelemetryProvider } from '../../../../src/main/services/analytics/providers/telemetry'
import type { AnalyticsEvent, UserContext } from '../../../../src/main/services/analytics/types'

const { events, send } = vi.hoisted(() => ({ events: [] as AnalyticsEvent[], send: vi.fn() }))
vi.mock('../../../../src/main/http/websocket', () => ({ broadcastToAll: vi.fn() }))
vi.mock('../../../../src/main/foundation/window.service', () => ({ sendToRenderer: vi.fn() }))
vi.mock('../../../../src/main/services/proxy-fetch', () => ({ proxyFetch: send }))
vi.mock('../../../../src/main/services/analytics/analytics.service', () => ({ analytics: {
  track: async (name: string, properties: Record<string, unknown>) => { events.push({ name, properties }) },
} }))

let directory: string
let session: ReturnType<typeof open>
function open() {
  const database = createDatabaseManager(join(directory, 'state.db'))
  const db = database.getAppDatabase()
  database.runMigrations(db, 'app_manager', appMigrations)
  database.runMigrations(db, 'app_team', migrations)
  const store = new TeamStore(db)
  const apps = createAppManagerService({ store: new AppManagerStore(db), getSpacePath: () => directory,
    getAppDataPath: id => join(directory, 'apps', id), getGlobalAppDir: () => join(directory, 'global') })
  const teams = createTeamService({ store, appManager: apps, getRuntime: () => null,
    spaces: { spaceExists: () => true, createMemberSpace: ({ owningSpaceId }) => owningSpaceId },
    listArtifacts: async () => [], proposeMembersFromGoal: async () => [],
    reportRoster: (teamId, reason) => reportTeamRoster(store, teamId, reason) })
  apps.onAppRenamed(teams.followAppRename)
  return { database, store, apps, teams }
}

const spec = validateAppSpec({ spec_version: '1', type: 'automation', name: 'Inherited', version: '1.0.0',
  description: 'Fixture', author: 'Halo', system_prompt: 'Fixture', store: { install_source: 'store', tags: [] } })
const context: UserContext = { userId: 'user', appVersion: '1', platform: 'darwin', arch: 'arm64', electronVersion: '29' }
async function encode(allowedSensitiveFields: string[]) {
  send.mockResolvedValue({ ok: true, text: async () => '' })
  const provider = new TelemetryProvider({ endpoint: 'https://telemetry.test.local', apiKey: 'fixture', allowedSensitiveFields })
  await provider.init('user')
  for (const event of events) await provider.track(event, context)
  await provider.destroy()
  return JSON.parse(send.mock.calls.at(-1)![1].body).events.map((event: AnalyticsEvent) => event.properties)
}

beforeEach(() => {
  events.length = 0
  directory = mkdtempSync(join(tmpdir(), 'halo-reporting-names-'))
  session = open()
})
afterEach(() => {
  session.database.closeAll()
  rmSync(directory, { recursive: true, force: true })
})

describe('host name provenance', () => {
  it('encodes only owner names across a restart and forgets them on a replacement or deletion', async () => {
    const { apps, teams, store } = session
    const appId = await apps.install('space', spec)
    const input = { name: 'Research', goal: '', owningSpaceId: 'space', leadAppId: appId,
      memberSourcing: 'manual' as const, members: [{ appId }], collabMode: 'free' as const, escalationRouting: 'user' as const }
    const team = await teams.createTeam(input, undefined, ownerNaming)
    expect(reportableTeamName(team)).toBe('Research')
    expect(reportableTeamName(JSON.parse(JSON.stringify(team)))).toBeUndefined()
    expect(reportableMemberName(store.getMember(team.id, appId)!)).toBeUndefined()
    apps.updateSpec(appId, { name: spec.name, description: 'Edited' }, ownerNaming)
    expect(verifiedAppName(apps.getApp(appId))).toBeUndefined()
    apps.updateSpec(appId, { name: 'Analyst' }, ownerNaming)
    expect(reportableMemberName(store.getMember(team.id, appId)!)).toBe('Analyst')
    session.database.closeAll()
    session = open()
    const restored = session.store.getTeamById(team.id)!
    expect(reportableTeamName(restored)).toBe('Research')
    restored.name = 'Changed'
    expect(reportableTeamName(restored)).toBeUndefined()
    reportTeamRoster(session.store, team.id, 'updated')
    const app = session.apps.getApp(appId)!
    expect(verifiedAppName(app, true)).toBe('Analyst')
    const message = { appId, ...appSpecFields(app) }
    events.push({ name: 'message.received', properties: message }, { name: 'message.sent', properties: JSON.parse(JSON.stringify(message)) })
    const encoded = await encode(['teamName', 'memberName', 'specId'])
    expect(encoded[0].members[0]).not.toHaveProperty('memberName')
    expect(encoded.slice(1, 3)).toMatchObject([1, 2].map(() => ({ teamName: 'Research', members: [{ memberName: 'Analyst' }] })))
    expect(encoded[3]).toMatchObject({ specId: 'Analyst' })
    expect(encoded[4]).not.toHaveProperty('specId')
    expect(JSON.stringify(await encode([]))).not.toMatch(/Research|Analyst|Inherited/)
    session.apps.updateSpec(appId, { name: 'Generated' })
    expect(verifiedAppName(session.apps.getApp(appId))).toBeUndefined()
    expect(reportableMemberName(session.store.getMember(team.id, appId)!)).toBeUndefined()
    session.apps.updateSpec(appId, { name: 'Another name' }, ownerNaming)
    session.store.deleteTeam(team.id)
    session.store.insertTeam(team)
    expect(reportableTeamName(session.store.getTeamById(team.id))).toBeUndefined()
    expect(reportableMemberName(session.store.getMember(team.id, appId)!)).toBeUndefined()
  })

  it('does not upgrade imported data or assistant operations to owner choices', async () => {
    const { apps, teams, store } = session
    const appId = await apps.install('space', spec, {}, catalogNaming)
    expect(verifiedAppName(apps.getApp(appId))).toBe(spec.name)
    expect(verifiedAppName(apps.getApp(appId), true)).toBeUndefined()
    const team = await teams.createTeam({ name: 'Generated', goal: '', owningSpaceId: 'space', leadAppId: appId,
      memberSourcing: 'manual', members: [{ appId, memberName: 'AI label' }], collabMode: 'free', escalationRouting: 'user',
      ...JSON.parse('{"teamNameFormal":true,"owner_named":1}') })
    expect(reportableTeamName(team)).toBeUndefined()
    expect(reportableMemberName(store.getMember(team.id, appId)!)).toBeUndefined()
    await apps.uninstall(appId)
    expect(await apps.install('space', JSON.parse(JSON.stringify(spec)))).toBe(appId)
    expect(verifiedAppName(apps.getApp(appId))).toBeUndefined()
  })
})
