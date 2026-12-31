import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createDatabaseManager } from '../../../../src/main/platform/store/database-manager'
import { migrations as managerMigrations } from '../../../../src/main/apps/manager/migrations'
import { migrations as runtimeMigrations } from '../../../../src/main/apps/runtime/migrations'
import { AppManagerStore } from '../../../../src/main/apps/manager/store'
import { ActivityStore } from '../../../../src/main/apps/runtime/store'
import { inspectSources, pendingTasks, watchOrganizationSources } from '../../../../src/main/apps/runtime/organization-sources'
import { NATIVE_DEFAULT_CHAT_ID, NATIVE_SESSION_CHANNEL, LOCAL_SESSION_CHANNEL } from '../../../../src/shared/types/im-channel'

let database: ReturnType<typeof createDatabaseManager>
let manager: AppManagerStore
let activity: ActivityStore
const findSession = vi.fn()
const native = new Set<(id: string) => void>()
vi.mock('../../../../src/main/apps/manager', async () => ({
  ...await import('../../../../src/main/apps/manager/store'), getAppManager: () => manager,
}))
vi.mock('../../../../src/main/apps/runtime/im-session-registry', () => ({ getImSessionRegistry: () => ({ findSession }) }))
vi.mock('../../../../src/main/apps/runtime/app-chat', () => ({
  onNativeChatDeleted(fn: (id: string) => void) { native.add(fn); return () => native.delete(fn) },
}))
vi.mock('../../../../src/main/apps/team', async () => {
  const { Emitter } = await import('../../../../src/main/platform/event')
  return { onTeamDissolved: new Emitter().event, onJoinedOfficePurged: new Emitter().event, getTeamStore: () => null }
})

beforeEach(() => {
  database = createDatabaseManager(':memory:')
  const db = database.getAppDatabase()
  database.runMigrations(db, 'app_manager', managerMigrations)
  database.runMigrations(db, 'app_runtime', runtimeMigrations)
  manager = new AppManagerStore(db)
  activity = new ActivityStore(db)
  db.prepare(`INSERT INTO installed_apps (id, spec_id, space_id, spec_json, status, user_config_json, user_overrides_json, permissions_json, installed_at)
    VALUES ('a', 'person', 'home', '{"type":"automation"}', 'active', '{}', '{}', '{}', 1)`).run()
})
afterEach(() => { database.closeAll(); vi.restoreAllMocks() })

it('requires both the native registration and the installed owner, even across a move', () => {
  const refs = ['app-chat:a', 'app-chat:a:local:direct:1', 'app-chat:a:local:direct:2', 'app-chat:a:im:direct:1', 'app-chat:b']
    .map(conversationId => ({ kind: 'app' as const, appId: 'a', conversationId }))
  findSession.mockImplementation((id, channel, chat) => id === 'a' && (
    (channel === NATIVE_SESSION_CHANNEL && chat === NATIVE_DEFAULT_CHAT_ID) || (channel === LOCAL_SESSION_CHANNEL && chat === '1')))
  const query = vi.spyOn(manager, 'listInstalledPeople')
  expect([...inspectSources('home', refs, activity).values()]).toEqual(['visible', 'visible', 'denied', 'denied', 'denied'])
  expect(query).toHaveBeenCalledTimes(1)
  manager.updateSpaceId('a', 'away')
  expect([...inspectSources('home', refs, activity).values()]).not.toContain('visible')
  expect([...inspectSources('away', refs, activity).values()]).toContain('visible')
  const task = { kind: 'team' as const, teamId: 't', epochId: 'e' }
  expect([...inspectSources('home', [task, { kind: 'chat', conversationId: 'c' }], null).values()]).toEqual(['unavailable'])
})

it('recovers unresolved decisions, distinguishes uninstall from deletion and unbinds all listeners', async () => {
  const listener = { waiting: vi.fn(), changed: vi.fn(), removed: vi.fn(), deleted: vi.fn() }
  const off = watchOrganizationSources(listener)
  try {
    const teamContext = { teamId: 'team', epochId: 'e' }
    const ref = { kind: 'team', ...teamContext }
    const entry = { id: '1', appId: 'a', runId: 'r', ts: 1, content: { summary: 'Decision', teamContext } }
    activity.insertEntry({ ...entry, type: 'escalation' })
    expect(listener.waiting).toHaveBeenCalledWith(ref)
    expect(pendingTasks(activity)).toEqual([ref])
    activity.closeTaskEscalations('team', 'e')
    expect(pendingTasks(activity)).toEqual([])
    for (const fn of native) fn('app-chat:a:local:direct:1')
    expect(listener.deleted).toHaveBeenCalledWith({ kind: 'app', appId: 'a', conversationId: 'app-chat:a:local:direct:1' })
    manager.updateStatus('a', 'uninstalled', null, null)
    manager.updateUninstalledAt('a', 1)
    expect(listener.changed).toHaveBeenCalledWith('app', 'a')
    expect(listener.removed).not.toHaveBeenCalled()
    expect(await manager.pruneUninstalledApps(1, async (ids, remove) => {
      expect(ids).toEqual(['a'])
      expect(listener.removed).not.toHaveBeenCalled()
      return remove()
    })).toBe(1)
    expect(listener.removed).toHaveBeenCalledTimes(1)
    expect(listener.removed).toHaveBeenCalledWith('app', 'a')
  } finally { off() }
  expect(native.size).toBe(0)
  manager.updateSpaceId('missing', 'away')
  expect(listener.changed).toHaveBeenCalledTimes(1)
})
