import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createDatabaseManager } from '../../../../src/main/platform/store/database-manager'
import type { DatabaseManager } from '../../../../src/main/platform/store/types'
import { migrations as managerMigrations } from '../../../../src/main/apps/manager/migrations'
import { migrations } from '../../../../src/main/apps/runtime/migrations'
import { AppManagerStore } from '../../../../src/main/apps/manager/store'
import { ActivityStore } from '../../../../src/main/apps/runtime/store'
import { buildPeopleDirectory, flagCollaborationOnly, flagCollaborationOnlyDetail } from '../../../../src/main/apps/runtime/people-directory'
import { directoryExcludedIds } from '../../../../src/shared/apps/people-directory'
import { TeamStore } from '../../../../src/main/apps/team/store'
import { MIGRATION_NAMESPACE as teamNamespace, migrations as teamMigrations } from '../../../../src/main/apps/team/migrations'
import type { AppManagerService } from '../../../../src/main/apps/manager'
import type { AppRuntimeService } from '../../../../src/main/apps/runtime/types'

describe('bounded people directory', () => {
  let database: DatabaseManager
  let managerStore: AppManagerStore
  let activity: ActivityStore
  // p000 is an ephemeral-collaboration member (hidden); p001 is a dedicated
  // coordinator — visible, since the directory is where it gets configured.
  const memberships = [
    { appId: 'p000', teamId: 'team', teamName: 'Research', isSystemCoordinator: false, ephemeral: true },
    { appId: 'p001', teamId: 'team', teamName: 'Research', isSystemCoordinator: true, ephemeral: false },
  ]
  let manager: AppManagerService
  const runtime = { getDirectoryRuntimeSnapshot: () => ({ p001: { runningCount: 1, queued: false } }) } as unknown as AppRuntimeService
  beforeEach(() => {
    database = createDatabaseManager(':memory:')
    const db = database.getAppDatabase()
    database.runMigrations(db, 'app_manager', managerMigrations)
    database.runMigrations(db, 'app_runtime', migrations)
    managerStore = new AppManagerStore(db)
    activity = new ActivityStore(db)
    manager = {
      listPeopleDirectory: filter => managerStore.listPeopleDirectory(filter),
      listPersonIdsByStatus: statuses => managerStore.listPersonIdsByStatus(statuses), listTagCounts: (type, excludeIds) => managerStore.listTagCounts(type, excludeIds),
    } as AppManagerService
    const insert = db.prepare(`INSERT INTO installed_apps(id, spec_id, space_id, spec_json, user_config_json, status, installed_at)
      VALUES (?, ?, 'space', ?, ?, ?, 100)`)
    for (let index = 0; index < 150; index++) {
      const id = `p${String(index).padStart(3, '0')}`
      insert.run(id, id, JSON.stringify({ type: 'automation', name: id, description: 'A researcher', system_prompt: 'private prompt'.repeat(1000), i18n: { zh: { name: '研究员' } } }), '{"token":"secret-token"}', index === 149 ? 'uninstalled' : 'active')
    }
  })
  afterEach(() => database.closeAll())

  it('projects secret-free records with stable bounded pages; ephemeral members hidden, coordinators visible', () => {
    const page = buildPeopleDirectory(manager, activity, runtime, memberships, { limit: 24 })
    expect(page.total).toBe(148)
    expect(page.removedTotal).toBe(1)
    expect(page.items).toHaveLength(24)
    expect(page.items[0].id).toBe('p001')
    const next = buildPeopleDirectory(manager, activity, runtime, memberships, { offset: 24, limit: 24 })
    expect(next.items[0].id).toBe('p025')
    expect(buildPeopleDirectory(manager, activity, runtime, memberships, { limit: 1000 }).items).toHaveLength(100)
    expect(JSON.stringify(page)).not.toMatch(/secret-token|private prompt|system_prompt|userConfig/)
  })

  it('keeps a saved member visible while its original temporary collaboration still exists', () => {
    const retained = [...memberships, { appId: 'p000', teamId: 'saved', teamName: 'Saved Research', isSystemCoordinator: false, ephemeral: false }]
    const page = buildPeopleDirectory(manager, activity, runtime, retained, { q: 'p000' })
    expect(page.items.map(person => person.id)).toEqual(['p000'])
    expect(page.items[0].teams).toEqual([{ id: 'saved', name: 'Saved Research' }])
  })

  it('flags the same digital humans using one batch for the list and a targeted read for each detail', () => {
    const db = database.getAppDatabase()
    database.runMigrations(db, teamNamespace, teamMigrations)
    const store = new TeamStore(db)
    for (const [id, ephemeral] of [['temporary', true], ['standing', false]] as const) {
      store.insertTeam({ id, name: id, owningSpaceId: 'space', goal: '', leadAppId: null,
        memberSourcing: 'manual', collabMode: 'free', escalationRouting: 'user', status: 'idle', currentEpochId: null, createdAt: 1, updatedAt: 1, ephemeral })
    }
    for (const [teamId, appIds] of [['temporary', ['p000', 'p001', 'p099', 'skill', 'mcp']], ['standing', ['p001', 'p002']]] as const) {
      for (const appId of appIds) store.addMember({ teamId, appId, memberName: appId, role: '', isLead: false, aiProvisioned: false, addedAt: 1 })
    }
    const apps = [
      ...['p000', 'p001', 'p002', 'p003'].map(id => ({ id, spec: { type: 'automation' as const } })),
      { id: 'skill', spec: { type: 'skill' as const } },
      { id: 'mcp', spec: { type: 'mcp' as const } },
    ]
    const listRead = vi.spyOn(store, 'listDirectoryMemberships')
    const detailRead = vi.spyOn(store, 'listDirectoryMembershipsByAppIds')
    const expected = [{ ...apps[0], collaborationOnly: true }, ...apps.slice(1)]
    expect(flagCollaborationOnly(apps, store)).toEqual(expected)
    expect(listRead).toHaveBeenCalledTimes(1)
    expect(detailRead).not.toHaveBeenCalled()
    expect(apps.map(app => flagCollaborationOnlyDetail(app, store))).toEqual(expected)
    expect(detailRead.mock.calls).toEqual([[['p000']], [['p001']], [['p002']], [['p003']]])
    expect(detailRead.mock.results[0].value).toEqual([{ appId: 'p000', ephemeral: true }])
    expect(listRead).toHaveBeenCalledTimes(1)
  })

  it('does not read memberships for empty or non-automation lists or non-automation detail', () => {
    const store = { listDirectoryMemberships: vi.fn(() => []), listDirectoryMembershipsByAppIds: vi.fn(() => []) }
    const apps = [{ id: 'skill', spec: { type: 'skill' as const } }, { id: 'mcp', spec: { type: 'mcp' as const } }]
    expect(flagCollaborationOnly([], store)).toEqual([])
    expect(flagCollaborationOnly(apps, store)).toBe(apps)
    for (const app of apps) expect(flagCollaborationOnlyDetail(app, store)).toBe(app)
    expect(store.listDirectoryMemberships).not.toHaveBeenCalled()
    expect(store.listDirectoryMembershipsByAppIds).not.toHaveBeenCalled()
  })

  it('bounds home previews to three per type while preserving counts and display names', () => {
    const db = database.getAppDatabase()
    for (const type of ['skill', 'mcp']) for (let index = 0; index < 7; index++) {
      db.prepare(`INSERT INTO installed_apps(id, spec_id, spec_json, installed_at) VALUES (?, ?, ?, 200)`)
        .run(`${type}${index}`, `${type}${index}`, JSON.stringify({ type, name: 'canonical', display_name: 'Display', system_prompt: 'private', mcp_server: { env: { TOKEN: 'secret-token' } } }))
    }
    const home = managerStore.getStudioSummary('zh-CN', ['p000'])
    expect(home.automation.total).toBe(148)
    expect(home.automation.items).toHaveLength(3)
    expect(home.automation.items[0].name).toBe('研究员')
    expect(home.mcp).toMatchObject({ total: 7 })
    expect(home.mcp.items).toHaveLength(3)
    expect(home.mcp.items[0].name).toBe('Display')
    expect(home.skill.items).toHaveLength(3)
    expect(JSON.stringify(home)).not.toMatch(/secret-token|system_prompt|mcp_server/)
  })

  it('filters by team names, locale, pending work and removed status before pagination', () => {
    activity.insertEntry({ id: 'decision', appId: 'p001', runId: 'run', type: 'escalation', ts: 1, content: { summary: 'Choose' } })
    const page = buildPeopleDirectory(manager, activity, runtime, memberships, { q: 'Research', attention: true, teamId: 'team', language: 'zh' })
    expect(page.total).toBe(1)
    expect(page.items[0].name).toBe('研究员')
    expect(page.items[0].state).toMatchObject({ status: 'running', pendingDecisionCount: 1, runningCount: 1 })
    expect(page.items[0].state.blocked).toBeUndefined()
    expect(page.attentionTotal).toBe(1)
    expect(buildPeopleDirectory(manager, activity, runtime, memberships, { removed: true }).items.map(person => person.id)).toEqual(['p149'])
  })

  it('counts removed people with the same search, team and workspace filters the removed list applies', () => {
    expect(buildPeopleDirectory(manager, activity, runtime, memberships, { q: 'p149' }).removedTotal).toBe(1)
    expect(buildPeopleDirectory(manager, activity, runtime, memberships, { q: 'p148' }).removedTotal).toBe(0)
    expect(buildPeopleDirectory(manager, activity, runtime, memberships, { teamId: 'team' }).removedTotal).toBe(0)
    expect(buildPeopleDirectory(manager, activity, runtime, memberships, { spaceId: 'elsewhere' }).removedTotal).toBe(0)
    expect(buildPeopleDirectory(manager, activity, runtime, memberships, { spaceId: 'space' }).removedTotal).toBe(1)
  })

  it('treats a stopped person as waiting on the owner, and a removed one as neither', () => {
    const db = database.getAppDatabase()
    db.prepare("UPDATE installed_apps SET status = 'error' WHERE id = 'p002'").run()
    db.prepare("UPDATE installed_apps SET status = 'needs_login' WHERE id = 'p003'").run()
    // A coordinator is absent from the directory, so it must not inflate the badge.
    db.prepare("UPDATE installed_apps SET status = 'error' WHERE id = 'p000'").run()
    const attention = buildPeopleDirectory(manager, activity, runtime, memberships, { attention: true })
    expect(attention.items.map(person => person.id)).toEqual(['p002', 'p003'])
    expect(attention.attentionTotal).toBe(2)
    expect(attention.items.map(person => person.state.blocked)).toEqual(['auto_disabled', 'needs_login'])
    expect(attention.items.map(person => person.state.status)).toEqual(['error', 'needs_login'])
    const removed = buildPeopleDirectory(manager, activity, runtime, memberships, { removed: true })
    expect(removed.items[0].state.blocked).toBeUndefined()
    expect(removed.items[0].state.status).toBe('paused')
  })

  it('uses a constant query count while page size grows and caps recent history', () => {
    for (let index = 0; index < 20; index++) activity.insertRun({ runId: `run${index}`, appId: 'p001', sessionKey: 'session', status: 'error', triggerType: 'manual', startedAt: index })
    const spy = vi.spyOn(database.getAppDatabase(), 'prepare')
    buildPeopleDirectory(manager, activity, runtime, memberships, { limit: 1 })
    const one = spy.mock.calls.length
    spy.mockClear()
    const page = buildPeopleDirectory(manager, activity, runtime, memberships, { limit: 100 })
    expect(spy.mock.calls.length).toBe(one)
    expect(one).toBeLessThanOrEqual(8)
    expect(page.items[0].state.consecutiveErrors).toBe(5)
    expect(activity.getDirectoryRecentRuns(['p001'])).toHaveLength(5)
    spy.mockRestore()
  })

  describe('tags', () => {
    const tag = (id: string, tags: string[]) =>
      database.getAppDatabase().prepare('UPDATE installed_apps SET user_overrides_json = ? WHERE id = ?').run(JSON.stringify({ tags }), id)

    beforeEach(() => {
      tag('p001', ['巡检', 'Payments'])
      tag('p002', ['巡检'])
      tag('p003', ['payments'])
      tag('p000', ['巡检']) // ephemeral member: hidden, so not counted
      tag('p149', ['Removed only']) // removed: not counted
    })

    it('counts every tag on the directory in one read, letter case folded, hidden and removed people left out', () => {
      const spy = vi.spyOn(database.getAppDatabase(), 'prepare')
      expect(managerStore.listTagCounts('automation', [...directoryExcludedIds(memberships)])).toEqual([{ name: 'Payments', count: 2 }, { name: '巡检', count: 2 }])
      expect(spy).toHaveBeenCalledTimes(1)
      spy.mockRestore()
      expect(buildPeopleDirectory(manager, activity, runtime, memberships, { limit: 1 }).items[0].tags).toEqual(['巡检', 'Payments'])
    })

    it('folds only ASCII letter case, the same rule the screens use', () => {
      tag('p004', ['Été'])
      tag('p005', ['été'])
      expect(managerStore.listTagCounts('automation').filter(entry => entry.name.endsWith('té'))).toHaveLength(2)
      expect(managerStore.renameTag('automation', 'été', 'Summer')).toBe(1)
      expect(managerStore.getById('p004')?.userOverrides.tags).toEqual(['Été'])
      expect(managerStore.getById('p005')?.userOverrides.tags).toEqual(['Summer'])
    })

    it('filters by one tag whatever its case, and keeps the other filters', () => {
      const page = buildPeopleDirectory(manager, activity, runtime, memberships, { tag: 'PAYMENTS', limit: 24 })
      expect(page.items.map(person => person.id).sort()).toEqual(['p001', 'p003'])
      expect(page.total).toBe(2)
      expect(buildPeopleDirectory(manager, activity, runtime, memberships, { tag: '巡检', teamId: 'team', limit: 24 }).items.map(p => p.id)).toEqual(['p001'])
    })

    it('finds people by a tag through search', () => {
      const page = buildPeopleDirectory(manager, activity, runtime, memberships, { q: '巡', limit: 24 })
      expect(page.items.map(person => person.id).sort()).toEqual(['p001', 'p002'])
    })

    it('renames across the list in one go, merging into an existing tag, and deletes', () => {
      expect(managerStore.renameTag('automation', 'payments', '巡检')).toBe(2)
      expect(managerStore.getById('p001')?.userOverrides.tags).toEqual(['巡检'])
      expect(managerStore.getById('p003')?.userOverrides.tags).toEqual(['巡检'])
      expect(managerStore.renameTag('automation', '巡检', null)).toBe(4)
      const left = database.getAppDatabase().prepare("SELECT COUNT(*) AS n FROM installed_apps WHERE user_overrides_json LIKE '%tags%' AND id != 'p149'").get() as { n: number }
      expect(left.n).toBe(0)
      expect(managerStore.renameTag('mcp', 'Removed only', null)).toBe(0)
    })
  })
})
