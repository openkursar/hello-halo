/**
 * Unit tests for apps/manager
 *
 * Tests the App lifecycle management layer including:
 * - Installation flow (DB record + work directory creation)
 * - Status transitions (state machine enforcement)
 * - Configuration updates
 * - Uninstall (with and without purge)
 * - Query/filtering (listApps, getApp)
 * - Permissions management
 * - Event notification (onAppStatusChange)
 * - Error cases
 *
 * All tests use :memory: databases for speed and isolation.
 * File system operations use temporary directories cleaned up after each test.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { existsSync, mkdirSync, readFileSync, writeFileSync, realpathSync, renameSync } from 'fs'
import { join } from 'path'
import { createDatabaseManager } from '../../../../src/main/platform/store/database-manager'
import type { DatabaseManager } from '../../../../src/main/platform/store/types'
import { AppManagerStore } from '../../../../src/main/apps/manager/store'
import { createAppManagerService } from '../../../../src/main/apps/manager/service'
import type { AppManagerDeps } from '../../../../src/main/apps/manager/service'
import { MIGRATION_NAMESPACE, migrations } from '../../../../src/main/apps/manager/migrations'
import type { AppManagerService, AppStatus, InstalledApp } from '../../../../src/main/apps/manager/types'
import {
  AppNotFoundError,
  AppAlreadyInstalledError,
  InvalidStatusTransitionError,
  SpaceNotFoundError,
  AutomationSpaceRequiredError,
} from '../../../../src/main/apps/manager/errors'
import type { AppSpec } from '../../../../src/main/apps/spec/schema'
import * as configService from '../../../../src/main/foundation/config.service'
import {
  _resetTlonRegistry,
  createKB,
  getKB,
  setDefaultKB,
  bindToSpace,
  listKBsForApp,
} from '../../../../src/main/services/tlon/service'

// createKB fires a fire-and-forget dynamic import of ./watcher (native
// @parcel/watcher); stub it so knowledge-seeding tests never touch real
// filesystem watchers (mirrors tests/unit/services/tlon/service.test.ts).
vi.mock('../../../../src/main/services/tlon/watcher', () => ({
  startWatchersForKB: vi.fn(async () => {}),
  stopWatchersForKB: vi.fn(async () => {}),
  startLinkedDirWatch: vi.fn(async () => {}),
  stopLinkedDirWatch: vi.fn(async () => {}),
}))
vi.mock('@parcel/watcher', () => ({
  default: {
    subscribe: vi.fn(async () => ({ unsubscribe: vi.fn(async () => {}) })),
  },
}))

vi.mock('node:os', async importOriginal => ({
  ...await importOriginal<typeof import('node:os')>(),
  homedir: () => globalThis.__HALO_TEST_DIR__,
}))

// ============================================
// Test Fixtures
// ============================================

/** Minimal valid AppSpec for testing */
function createTestSpec(overrides?: Partial<AppSpec>): AppSpec {
  return {
    spec_version: '1',
    name: 'test-app',
    version: '1.0.0',
    author: 'Test Author',
    description: 'A test app',
    type: 'automation',
    system_prompt: 'You are a test bot.',
    ...(overrides?.type === 'skill' ? { skill_content: 'Test instructions' } : {}),
    ...overrides,
  } as AppSpec
}

/** Space paths for testing */
const TEST_SPACE_ID = 'space-001'
const TEST_SPACE_ID_2 = 'space-002'

// ============================================
// Test Setup
// ============================================

describe('AppManager', () => {
  let dbManager: DatabaseManager
  let store: AppManagerStore
  let service: AppManagerService
  let spacePaths: Record<string, string>
  const onDigitalHumansDeleted = vi.fn()

  /**
   * Create fresh service instance with in-memory DB and temp directories.
   * Uses the global __HALO_TEST_DIR__ from setup.ts for filesystem paths.
   */
  function setup(): void {
    dbManager = createDatabaseManager(':memory:')
    const db = dbManager.getAppDatabase()
    dbManager.runMigrations(db, MIGRATION_NAMESPACE, migrations)
    store = new AppManagerStore(db)

    // Create space directories in the test temp dir
    const testDir = realpathSync(globalThis.__HALO_TEST_DIR__)
    globalThis.__HALO_TEST_DIR__ = testDir
    spacePaths = {
      [TEST_SPACE_ID]: join(testDir, 'spaces', TEST_SPACE_ID),
      [TEST_SPACE_ID_2]: join(testDir, 'spaces', TEST_SPACE_ID_2),
    }

    const globalDir = join(testDir, 'global')

    for (const spacePath of Object.values(spacePaths)) {
      mkdirSync(spacePath, { recursive: true })
    }
    mkdirSync(globalDir, { recursive: true })

    onDigitalHumansDeleted.mockClear()
    const deps: AppManagerDeps = {
      store, onDigitalHumansDeleted,
      getSpacePath: (spaceId: string) => spacePaths[spaceId] ?? null,
      getAppDataPath: (spaceId: string) => spacePaths[spaceId] ?? null,
      getGlobalAppDir: () => globalDir,
      trashItem: async path => { renameSync(path, `${path}.test-trash`) },
    }

    service = createAppManagerService(deps)
  }

  beforeEach(() => {
    setup()
  })

  afterEach(() => {
    dbManager.closeAll()
  })

  // ===========================================================================
  // Installation
  // ===========================================================================

  describe('tags', () => {
    it('stores a cleaned tag list on the install, never on the spec, and clears it', async () => {
      const appId = await service.install(TEST_SPACE_ID, createTestSpec())
      service.updateOverrides(appId, { tags: [' Ops ', 'ops', 'Daily'] })
      expect(service.getApp(appId)!.userOverrides.tags).toEqual(['Ops', 'Daily'])
      expect(JSON.stringify(service.getApp(appId)!.spec)).not.toContain('Daily')
      service.updateOverrides(appId, { tags: [] })
      expect(service.getApp(appId)!.userOverrides).not.toHaveProperty('tags')
    })

    it('rejects a list that is not text or too long, keeping the saved one', async () => {
      const appId = await service.install(TEST_SPACE_ID, createTestSpec())
      service.updateOverrides(appId, { tags: ['Ops'] })
      expect(() => service.updateOverrides(appId, { tags: 'Ops' } as never)).toThrow()
      expect(() => service.updateOverrides(appId, { tags: Array.from({ length: 13 }, (_, i) => `t${i}`) })).toThrow()
      expect(service.getApp(appId)!.userOverrides.tags).toEqual(['Ops'])
    })

    it('renames and removes a tag across the list it belongs to', async () => {
      const first = await service.install(TEST_SPACE_ID, createTestSpec())
      service.updateOverrides(first, { tags: ['Ops', 'Daily'] })
      expect(service.renameTag('automation', 'ops', 'Daily')).toBe(1)
      expect(service.getApp(first)!.userOverrides.tags).toEqual(['Daily'])
      expect(service.renameTag('mcp', 'Daily', null)).toBe(0)
      expect(service.renameTag('automation', 'Daily', null)).toBe(1)
      expect(service.getApp(first)!.userOverrides).not.toHaveProperty('tags')
      expect(() => service.renameTag('automation', ' ', 'x')).toThrow()
      expect(() => service.renameTag('automation', 'x', ' ')).toThrow()
    })
  })

  describe('digital human engine preference', () => {
    it('refuses a known incompatible engine/account pair but permits unrelated preferences', async () => {
      const appId = await service.install(TEST_SPACE_ID, createTestSpec())
      const source = { id: 'anthropic-account', name: 'Claude API', provider: 'anthropic', apiUrl: 'https://example.invalid', authType: 'api-key' as const, model: 'claude-test', availableModels: [], createdAt: '', updatedAt: '' }
      const config = { ...configService.getConfig(), aiSources: { version: 2 as const, currentId: source.id, sources: [source] } }
      const read = vi.spyOn(configService, 'getConfig').mockReturnValue(config)
      try {
        service.updateOverrides(appId, { engineId: 'halo', modelSourceId: source.id })
        expect(() => service.updateOverrides(appId, { engineId: 'codex' })).toThrow('Codex supports OpenAI-compatible')
        expect(service.getApp(appId)!.userOverrides.engineId).toBe('halo')
        store.updateOverrides(appId, { engineId: 'codex', modelSourceId: source.id })
        service.updateOverrides(appId, { notificationLevel: 'all' })
        expect(service.getApp(appId)!.userOverrides.notificationLevel).toBe('all')
      } finally { read.mockRestore() }
    })

    it('persists an explicit engine without changing status or the model selection', async () => {
      const appId = await service.install(TEST_SPACE_ID, createTestSpec())
      service.updateOverrides(appId, { modelSourceId: 'account', modelId: 'model', engineId: 'anthropic' })
      expect(service.getApp(appId)).toMatchObject({ status: 'active', userOverrides: { engineId: 'anthropic', modelSourceId: 'account', modelId: 'model' } })
      service.updateOverrides(appId, { engineId: 'halo' })
      expect(service.getApp(appId)).toMatchObject({ status: 'active', userOverrides: { engineId: 'halo', modelSourceId: 'account', modelId: 'model' } })
    })

    it.each([undefined, null])('clears an explicit engine with %s while preserving other overrides', async value => {
      const appId = await service.install(TEST_SPACE_ID, createTestSpec())
      service.updateOverrides(appId, { engineId: 'anthropic', notificationLevel: 'all' })
      service.updateOverrides(appId, { engineId: value } as never)
      expect(service.getApp(appId)!.userOverrides).toEqual({ notificationLevel: 'all' })
    })

    it('rejects unknown engines without replacing the saved preference', async () => {
      const appId = await service.install(TEST_SPACE_ID, createTestSpec())
      service.updateOverrides(appId, { engineId: 'halo' })
      expect(() => service.updateOverrides(appId, { engineId: 'unknown' } as never)).toThrow('Invalid engineId')
      expect(service.getApp(appId)!.userOverrides.engineId).toBe('halo')
    })

    it('does not attach agent engines to an MCP installation', async () => {
      const appId = await service.install(TEST_SPACE_ID, createTestSpec({ type: 'mcp', mcp_server: { command: 'node', args: [] } } as never))
      expect(() => service.updateOverrides(appId, { engineId: 'halo' })).toThrow('engineId applies to digital humans only')
      expect(service.getApp(appId)!.userOverrides.engineId).toBeUndefined()
    })
  })

  describe('install', () => {
    it('should install an App and return a UUID', async () => {
      const spec = createTestSpec()
      const appId = await service.install(TEST_SPACE_ID, spec)

      expect(appId).toBeDefined()
      expect(typeof appId).toBe('string')
      expect(appId.length).toBeGreaterThan(0)
      // UUID v4 format
      expect(appId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i)
    })

    it('should create the work directory and memory subdirectory', async () => {
      const spec = createTestSpec()
      const appId = await service.install(TEST_SPACE_ID, spec)

      const workDir = join(spacePaths[TEST_SPACE_ID], '.halo', 'apps', appId)
      const memoryDir = join(workDir, 'memory')

      expect(existsSync(workDir)).toBe(true)
      expect(existsSync(memoryDir)).toBe(true)
    })

    it('should persist the App in the database with correct fields', async () => {
      const spec = createTestSpec({ name: 'price-checker' })
      const userConfig = { url: 'https://example.com', interval: 30 }

      const appId = await service.install(TEST_SPACE_ID, spec, userConfig)
      const app = service.getApp(appId)

      expect(app).not.toBeNull()
      expect(app!.id).toBe(appId)
      expect(app!.specId).toBe('price-checker')
      expect(app!.spaceId).toBe(TEST_SPACE_ID)
      expect(app!.spec.name).toBe('price-checker')
      expect(app!.status).toBe('active')
      expect(app!.userConfig).toEqual(userConfig)
      expect(app!.userOverrides).toEqual({})
      expect(app!.permissions).toEqual({ granted: [], denied: [] })
      expect(app!.installedAt).toBeGreaterThan(0)
      expect(app!.lastRunAt).toBeUndefined()
      expect(app!.lastRunOutcome).toBeUndefined()
      expect(app!.errorMessage).toBeUndefined()
      expect(app!.pendingEscalationId).toBeUndefined()
    })

    it('should use empty object as default userConfig', async () => {
      const appId = await service.install(TEST_SPACE_ID, createTestSpec())
      const app = service.getApp(appId)!

      expect(app.userConfig).toEqual({})
    })

    it('should throw AppAlreadyInstalledError for duplicate automation spec+space', async () => {
      const spec = createTestSpec({ name: 'unique-app', type: 'automation' })
      await service.install(TEST_SPACE_ID, spec)

      await expect(
        service.install(TEST_SPACE_ID, spec)
      ).rejects.toThrow(AppAlreadyInstalledError)
    })

    it('should reject a digital human installed without a space', async () => {
      const spec = createTestSpec({ name: 'global-dh', type: 'automation' })

      await expect(service.install(null, spec)).rejects.toThrow(AutomationSpaceRequiredError)
      expect(service.listApps({ spaceId: null })).toHaveLength(0)
    })

    it('should reject moving a digital human to global scope', async () => {
      const appId = await service.install(TEST_SPACE_ID, createTestSpec({ name: 'pinned-dh', type: 'automation' }))

      await expect(service.moveToSpace(appId, null)).rejects.toThrow(AutomationSpaceRequiredError)
      expect(service.getApp(appId)!.spaceId).toBe(TEST_SPACE_ID)
    })

    it('requires an explicit replacement for different skill content', async () => {
      const original = {
        spec_version: '1',
        name: 'shared-skill',
        version: '1.0.0',
        description: 'first version',
        type: 'skill',
        skill_content: 'original content',
      } as unknown as AppSpec
      const updated = {
        ...original,
        version: '2.0.0',
        description: 'second version',
        skill_content: 'updated content',
      } as unknown as AppSpec

      const id1 = await service.install(TEST_SPACE_ID, original)
      await expect(service.install(TEST_SPACE_ID, updated, { foo: 'bar' })).rejects.toThrow(AppAlreadyInstalledError)

      const app = service.getApp(id1)!
      expect(app.spec.version).toBe('1.0.0')
      expect(app.spec.description).toBe('first version')
      expect((app.spec as unknown as { skill_content: string }).skill_content).toContain('original content')
      expect(app.userConfig).toEqual({})
      expect(app.status).toBe('active')
    })

    it('should preserve previous userConfig when re-installing skill without new config', async () => {
      const spec = {
        spec_version: '1',
        name: 'configured-skill',
        version: '1.0.0',
        description: 'a skill',
        type: 'skill',
        skill_content: 'v1',
      } as unknown as AppSpec

      const id1 = await service.install(TEST_SPACE_ID, spec, { keep: 'me' })
      const id2 = await service.install(TEST_SPACE_ID, { ...spec, version: '1.1.0' } as AppSpec)

      expect(id2).toBe(id1)
      const app = service.getApp(id1)!
      // Existing userConfig is preserved when the re-install omits one.
      expect(app.userConfig).toEqual({ keep: 'me' })
      expect(app.spec.version).toBe('1.0.0')
    })

    it('should still reject duplicate MCP spec+space (runtime state is not safe to overwrite)', async () => {
      const spec = {
        spec_version: '1',
        name: 'shared-mcp',
        version: '1.0.0',
        author: 'tester',
        description: 'an mcp',
        type: 'mcp',
        mcp_server: { type: 'stdio', command: 'echo', args: ['hi'] },
      } as unknown as AppSpec

      await service.install(TEST_SPACE_ID, spec)
      await expect(
        service.install(TEST_SPACE_ID, spec)
      ).rejects.toThrow(AppAlreadyInstalledError)
    })

    it('should allow same spec in different spaces', async () => {
      const spec = createTestSpec({ name: 'shared-app' })

      const id1 = await service.install(TEST_SPACE_ID, spec)
      const id2 = await service.install(TEST_SPACE_ID_2, spec)

      expect(id1).not.toBe(id2)

      const app1 = service.getApp(id1)!
      const app2 = service.getApp(id2)!

      expect(app1.spaceId).toBe(TEST_SPACE_ID)
      expect(app2.spaceId).toBe(TEST_SPACE_ID_2)
    })

    it('should throw SpaceNotFoundError for non-existent space', async () => {
      await expect(
        service.install('non-existent-space', createTestSpec())
      ).rejects.toThrow(SpaceNotFoundError)
    })
  })

  // ===========================================================================
  // Uninstall
  // ===========================================================================

  describe('uninstall', () => {
    it('should soft-delete the App (set status to uninstalled)', async () => {
      const appId = await service.install(TEST_SPACE_ID, createTestSpec())
      expect(service.getApp(appId)).not.toBeNull()

      await service.uninstall(appId)

      // Soft-delete: record remains in DB with status = 'uninstalled'
      const app = service.getApp(appId)
      expect(app).not.toBeNull()
      expect(app!.status).toBe('uninstalled')
      expect(app!.uninstalledAt).toBeGreaterThan(0)
    })

    it('should preserve work directory (soft-delete does not purge)', async () => {
      const appId = await service.install(TEST_SPACE_ID, createTestSpec())
      const workDir = join(spacePaths[TEST_SPACE_ID], '.halo', 'apps', appId)
      expect(existsSync(workDir)).toBe(true)

      await service.uninstall(appId)
      expect(existsSync(workDir)).toBe(true) // Still there
    })

    it('should announce a user uninstall with the user reason', async () => {
      const appId = await service.install(TEST_SPACE_ID, createTestSpec())
      const handler = vi.fn()
      service.onAppUninstalled(handler)

      await service.uninstall(appId)

      expect(handler).toHaveBeenCalledTimes(1)
      expect(handler.mock.calls[0][1]).toBe('user')
    })

    it('should carry the caller-stated reason for system and AI uninstalls', async () => {
      const first = await service.install(TEST_SPACE_ID, createTestSpec({ name: 'retired' }))
      const second = await service.install(TEST_SPACE_ID, createTestSpec({ name: 'removed-by-ai' }))
      const handler = vi.fn()
      service.onAppUninstalled(handler)

      await service.uninstall(first, { reason: 'system' })
      await service.uninstall(second, { reason: 'ai' })

      expect(handler.mock.calls.map(call => call[1])).toEqual(['system', 'ai'])
    })

    it('should notify status change handler on uninstall', async () => {
      const handler = vi.fn()
      service.onAppStatusChange(handler)

      const appId = await service.install(TEST_SPACE_ID, createTestSpec())
      await service.uninstall(appId)

      expect(handler).toHaveBeenCalledWith(appId, 'active', 'uninstalled')
    })

    it('should throw AppNotFoundError for non-existent App', async () => {
      await expect(
        service.uninstall('non-existent-id')
      ).rejects.toThrow(AppNotFoundError)
    })
  })

  // ===========================================================================
  // Reinstall
  // ===========================================================================

  describe('reinstall', () => {
    it('should transition uninstalled -> active', async () => {
      const appId = await service.install(TEST_SPACE_ID, createTestSpec())
      await service.uninstall(appId)
      expect(service.getApp(appId)!.status).toBe('uninstalled')

      service.reinstall(appId)

      const app = service.getApp(appId)!
      expect(app.status).toBe('active')
      expect(app.uninstalledAt).toBeUndefined()
    })

    it('should throw for non-uninstalled App', async () => {
      const appId = await service.install(TEST_SPACE_ID, createTestSpec())
      // App is 'active', not 'uninstalled'
      expect(() => service.reinstall(appId)).toThrow(InvalidStatusTransitionError)
    })

    it('should throw AppNotFoundError for non-existent App', () => {
      expect(() => service.reinstall('non-existent')).toThrow(AppNotFoundError)
    })
  })

  // ===========================================================================
  // Permanent Deletion (deleteApp)
  // ===========================================================================

  describe('deleteApp', () => {
    it('should permanently remove an uninstalled App from the database', async () => {
      const appId = await service.install(TEST_SPACE_ID, createTestSpec())
      await service.uninstall(appId)
      expect(service.getApp(appId)).not.toBeNull()
      expect(onDigitalHumansDeleted).not.toHaveBeenCalled()

      await service.deleteApp(appId)
      expect(service.getApp(appId)).toBeNull()
      expect(onDigitalHumansDeleted).toHaveBeenCalledWith([appId])
    })

    it.each(['delete', 'prune'])('keeps a person if the name barrier fails during %s', async mode => {
      const id = await service.install(TEST_SPACE_ID, createTestSpec())
      await service.uninstall(id)
      dbManager.getAppDatabase().prepare('UPDATE installed_apps SET uninstalled_at = 1').run()
      let reject!: (reason: Error) => void
      onDigitalHumansDeleted.mockImplementationOnce(() => new Promise<void>((_, fail) => { reject = fail }))
      const removal = mode === 'delete' ? service.deleteApp(id) : service.pruneUninstalledApps()
      expect(service.getApp(id)?.status).toBe('uninstalled')
      expect(() => service.reinstall(id)).toThrow('permanently deleted')
      reject(new Error('Not durable'))
      await expect(removal).rejects.toThrow('Not durable')
      expect(service.getApp(id)?.status).toBe('uninstalled')
      service.reinstall(id)
      expect(service.getApp(id)?.status).toBe('active')
    })

    it('reports only permanently pruned people in one batch', async () => {
      const first = await service.install(TEST_SPACE_ID, createTestSpec())
      const second = await service.install(TEST_SPACE_ID_2, createTestSpec())
      const tool = await service.install(TEST_SPACE_ID, createTestSpec({ name: 'tool', type: 'mcp',
        mcp_server: { transport: 'stdio', command: 'node', args: [] } }))
      for (const id of [first, second, tool]) await service.uninstall(id)
      dbManager.getAppDatabase().prepare('UPDATE installed_apps SET uninstalled_at = 1').run()
      expect(await service.pruneUninstalledApps()).toBe(3)
      expect(onDigitalHumansDeleted).toHaveBeenCalledTimes(1)
      expect(new Set(onDigitalHumansDeleted.mock.calls[0][0])).toEqual(new Set([first, second]))
    })

    it('should purge work directory on permanent deletion', async () => {
      const appId = await service.install(TEST_SPACE_ID, createTestSpec())
      const workDir = join(spacePaths[TEST_SPACE_ID], '.halo', 'apps', appId)
      expect(existsSync(workDir)).toBe(true)

      await service.uninstall(appId)
      await service.deleteApp(appId)
      expect(existsSync(workDir)).toBe(false)
    })

    it('should throw for non-uninstalled App (must uninstall first)', async () => {
      const appId = await service.install(TEST_SPACE_ID, createTestSpec())
      // App is 'active', cannot hard-delete directly
      await expect(service.deleteApp(appId)).rejects.toThrow(InvalidStatusTransitionError)
    })

    it('should throw AppNotFoundError for non-existent App', async () => {
      await expect(service.deleteApp('non-existent')).rejects.toThrow(AppNotFoundError)
    })
  })

  describe('deleteAppsInSpace', () => {
    it('announces the uninstall of live resources but not of ones already uninstalled', async () => {
      const liveId = await service.install(TEST_SPACE_ID, createTestSpec({ name: 'live-mcp', type: 'mcp', mcp_server: { transport: 'stdio', command: 'node', args: [] } }))
      const goneId = await service.install(TEST_SPACE_ID, createTestSpec({ name: 'gone-mcp', type: 'mcp', mcp_server: { transport: 'stdio', command: 'node', args: [] } }))
      await service.uninstall(goneId)
      const handler = vi.fn()
      service.onAppUninstalled(handler)

      const deleted = await service.deleteAppsInSpace(TEST_SPACE_ID)

      expect(deleted).toBe(2)
      expect(handler).toHaveBeenCalledTimes(1)
      expect(handler.mock.calls[0][0].id).toBe(liveId)
      expect(handler.mock.calls[0][1]).toBe('space-deleted')
      expect(service.getApp(liveId)).toBeNull()
    })
  })

  // ===========================================================================
  // Status Transitions -- State Machine
  // ===========================================================================

  describe('status transitions', () => {

    describe('pause', () => {
      it('should transition active -> paused', async () => {
        const appId = await service.install(TEST_SPACE_ID, createTestSpec())
        service.pause(appId)

        const app = service.getApp(appId)!
        expect(app.status).toBe('paused')
      })

      it('should throw for paused -> paused (already paused)', async () => {
        const appId = await service.install(TEST_SPACE_ID, createTestSpec())
        service.pause(appId)

        expect(() => service.pause(appId)).toThrow(InvalidStatusTransitionError)
      })

      it('should throw for non-existent App', () => {
        expect(() => service.pause('non-existent')).toThrow(AppNotFoundError)
      })
    })

    describe('resume', () => {
      it('should transition paused -> active', async () => {
        const appId = await service.install(TEST_SPACE_ID, createTestSpec())
        service.pause(appId)
        service.resume(appId)

        expect(service.getApp(appId)!.status).toBe('active')
      })

      it('should transition error -> active', async () => {
        const appId = await service.install(TEST_SPACE_ID, createTestSpec())
        service.updateStatus(appId, 'error', { errorMessage: 'test error' })
        service.resume(appId)

        const app = service.getApp(appId)!
        expect(app.status).toBe('active')
        // Error fields should be cleared on resume (null from DB -> undefined in domain)
        expect(app.errorMessage).toBeUndefined()
      })

      it('should transition needs_login -> active', async () => {
        const appId = await service.install(TEST_SPACE_ID, createTestSpec())
        service.updateStatus(appId, 'needs_login')
        service.resume(appId)

        expect(service.getApp(appId)!.status).toBe('active')
      })

      it('should throw for active -> active (already active)', async () => {
        const appId = await service.install(TEST_SPACE_ID, createTestSpec())
        expect(() => service.resume(appId)).toThrow(InvalidStatusTransitionError)
      })
    })

    describe('updateStatus', () => {
      it('should transition active -> error with error message', async () => {
        const appId = await service.install(TEST_SPACE_ID, createTestSpec())
        service.updateStatus(appId, 'error', { errorMessage: 'API rate limit exceeded' })

        const app = service.getApp(appId)!
        expect(app.status).toBe('error')
        expect(app.errorMessage).toBe('API rate limit exceeded')
      })

      it('should transition active -> needs_login', async () => {
        const appId = await service.install(TEST_SPACE_ID, createTestSpec())
        service.updateStatus(appId, 'needs_login')

        expect(service.getApp(appId)!.status).toBe('needs_login')
      })

      it('should transition active -> waiting_user with escalation ID', async () => {
        const appId = await service.install(TEST_SPACE_ID, createTestSpec())
        service.updateStatus(appId, 'waiting_user', { pendingEscalationId: 'esc-123' })

        const app = service.getApp(appId)!
        expect(app.status).toBe('waiting_user')
        expect(app.pendingEscalationId).toBe('esc-123')
      })

      it('should transition waiting_user -> active', async () => {
        const appId = await service.install(TEST_SPACE_ID, createTestSpec())
        service.updateStatus(appId, 'waiting_user', { pendingEscalationId: 'esc-123' })
        service.updateStatus(appId, 'active')

        const app = service.getApp(appId)!
        expect(app.status).toBe('active')
        // Escalation ID should be cleared (null from DB -> undefined in domain)
        expect(app.pendingEscalationId).toBeUndefined()
      })

      it('should transition waiting_user -> error', async () => {
        const appId = await service.install(TEST_SPACE_ID, createTestSpec())
        service.updateStatus(appId, 'waiting_user')
        service.updateStatus(appId, 'error', { errorMessage: 'escalation timeout' })

        expect(service.getApp(appId)!.status).toBe('error')
      })

      it('should be a no-op when setting the same status', async () => {
        const appId = await service.install(TEST_SPACE_ID, createTestSpec())
        // active -> active should not throw, just update metadata
        service.updateStatus(appId, 'active')

        expect(service.getApp(appId)!.status).toBe('active')
      })

      it('should update extra fields on same-status update', async () => {
        const appId = await service.install(TEST_SPACE_ID, createTestSpec())
        service.updateStatus(appId, 'error', { errorMessage: 'first error' })
        service.updateStatus(appId, 'error', { errorMessage: 'updated error' })

        expect(service.getApp(appId)!.errorMessage).toBe('updated error')
      })
    })

    describe('invalid transitions', () => {
      const invalidTransitions: Array<[AppStatus, AppStatus]> = [
        // paused can only go to active
        ['paused', 'error'],
        ['paused', 'needs_login'],
        ['paused', 'waiting_user'],
        // error can go to active or paused, NOT to needs_login or waiting_user
        ['error', 'needs_login'],
        ['error', 'waiting_user'],
        // needs_login can go to active or paused, NOT to error or waiting_user
        ['needs_login', 'error'],
        ['needs_login', 'waiting_user'],
      ]

      for (const [from, to] of invalidTransitions) {
        it(`should reject transition: ${from} -> ${to}`, async () => {
          const appId = await service.install(TEST_SPACE_ID, createTestSpec())

          // Set up the 'from' state (active is default)
          if (from !== 'active') {
            // Need to first get to the 'from' state from 'active'
            if (from === 'paused') {
              service.pause(appId)
            } else {
              service.updateStatus(appId, from as AppStatus)
            }
          }

          expect(() => service.updateStatus(appId, to as AppStatus)).toThrow(
            InvalidStatusTransitionError
          )
        })
      }
    })
  })

  // ===========================================================================
  // Full Lifecycle Flow
  // ===========================================================================

  describe('full lifecycle', () => {
    it('should support install -> pause -> resume -> uninstall', async () => {
      const spec = createTestSpec({ name: 'lifecycle-test' })
      const appId = await service.install(TEST_SPACE_ID, spec)

      // Initially active
      expect(service.getApp(appId)!.status).toBe('active')

      // Pause
      service.pause(appId)
      expect(service.getApp(appId)!.status).toBe('paused')

      // Resume
      service.resume(appId)
      expect(service.getApp(appId)!.status).toBe('active')

      // Uninstall (soft-delete)
      await service.uninstall(appId)
      expect(service.getApp(appId)!.status).toBe('uninstalled')
    })

    it('should support install -> error -> resume -> pause -> uninstall -> deleteApp', async () => {
      const spec = createTestSpec({ name: 'error-recovery' })
      const appId = await service.install(TEST_SPACE_ID, spec)

      // Error
      service.updateStatus(appId, 'error', { errorMessage: 'Something broke' })
      expect(service.getApp(appId)!.status).toBe('error')
      expect(service.getApp(appId)!.errorMessage).toBe('Something broke')

      // Resume (from error)
      service.resume(appId)
      expect(service.getApp(appId)!.status).toBe('active')

      // Pause
      service.pause(appId)
      expect(service.getApp(appId)!.status).toBe('paused')

      // Uninstall (soft-delete) — work directory preserved
      const workDir = service.getAppWorkDir(appId)
      expect(existsSync(workDir)).toBe(true)

      await service.uninstall(appId)
      expect(service.getApp(appId)!.status).toBe('uninstalled')
      expect(existsSync(workDir)).toBe(true) // Soft-delete preserves files

      // Permanent deletion — work directory purged, record removed
      await service.deleteApp(appId)
      expect(service.getApp(appId)).toBeNull()
      expect(existsSync(workDir)).toBe(false)
    })

    it('should support install -> uninstall -> reinstall -> uninstall -> deleteApp', async () => {
      const spec = createTestSpec({ name: 'reinstall-lifecycle' })
      const appId = await service.install(TEST_SPACE_ID, spec)

      // Uninstall
      await service.uninstall(appId)
      expect(service.getApp(appId)!.status).toBe('uninstalled')

      // Reinstall
      service.reinstall(appId)
      expect(service.getApp(appId)!.status).toBe('active')
      expect(service.getApp(appId)!.uninstalledAt).toBeUndefined()

      // Uninstall again
      await service.uninstall(appId)
      expect(service.getApp(appId)!.status).toBe('uninstalled')

      // Permanent deletion
      await service.deleteApp(appId)
      expect(service.getApp(appId)).toBeNull()
    })

    it('should support install -> waiting_user -> active -> uninstall', async () => {
      const spec = createTestSpec({ name: 'escalation-flow' })
      const appId = await service.install(TEST_SPACE_ID, spec)

      // Escalation
      service.updateStatus(appId, 'waiting_user', {
        pendingEscalationId: 'esc-001',
        errorMessage: 'Should I buy BTC?',
      })
      expect(service.getApp(appId)!.status).toBe('waiting_user')
      expect(service.getApp(appId)!.pendingEscalationId).toBe('esc-001')

      // Resolved
      service.updateStatus(appId, 'active')
      expect(service.getApp(appId)!.status).toBe('active')

      await service.uninstall(appId)
    })
  })

  // ===========================================================================
  // Configuration
  // ===========================================================================

  describe('configuration', () => {
    it('should update user config', async () => {
      const appId = await service.install(TEST_SPACE_ID, createTestSpec())

      service.updateConfig(appId, { url: 'https://new-url.com', threshold: 10 })

      const app = service.getApp(appId)!
      expect(app.userConfig).toEqual({ url: 'https://new-url.com', threshold: 10 })
    })

    it('should replace entire config on update', async () => {
      const appId = await service.install(
        TEST_SPACE_ID,
        createTestSpec(),
        { a: 1, b: 2 }
      )

      service.updateConfig(appId, { c: 3 })

      const app = service.getApp(appId)!
      expect(app.userConfig).toEqual({ c: 3 }) // a and b are gone
    })

    it('should throw AppNotFoundError for non-existent App', () => {
      expect(() => service.updateConfig('non-existent', {})).toThrow(AppNotFoundError)
    })
  })

  // The schedule must live in exactly one place. It used to be written here as
  // a user override while the settings UI wrote the spec, and the scheduler
  // read the override — so the interval on screen was not the one running.
  describe('updateFrequency', () => {
    function specWithSchedules(): AppSpec {
      return createTestSpec({
        subscriptions: [
          { id: 'sub-1', source: { type: 'schedule', config: { every: '30m' } } },
          { id: 'sub-2', source: { type: 'schedule', config: { cron: '0 8 * * *' } } },
        ],
      } as Partial<AppSpec>)
    }

    function scheduleOf(appId: string, subscriptionId: string) {
      const app = service.getApp(appId)!
      const spec = app.spec as { subscriptions: { id?: string; source: { config: Record<string, unknown> } }[] }
      return spec.subscriptions.find(s => s.id === subscriptionId)!.source.config
    }

    it('writes the interval into the spec the scheduler reads', async () => {
      const appId = await service.install(TEST_SPACE_ID, specWithSchedules())

      service.updateFrequency(appId, 'sub-1', '1h')

      expect(scheduleOf(appId, 'sub-1').every).toBe('1h')
      expect(service.getApp(appId)!.userOverrides).not.toHaveProperty('frequency')
    })

    it('clears a cron expression the new interval replaces', async () => {
      const appId = await service.install(TEST_SPACE_ID, specWithSchedules())

      service.updateFrequency(appId, 'sub-2', '2h')

      expect(scheduleOf(appId, 'sub-2').every).toBe('2h')
      expect(scheduleOf(appId, 'sub-2').cron).toBeUndefined()
    })

    // The remote API documents both spellings on this one field.
    it('accepts a cron expression and clears the interval it replaces', async () => {
      const appId = await service.install(TEST_SPACE_ID, specWithSchedules())

      service.updateFrequency(appId, 'sub-1', '0 8 * * *')

      expect(scheduleOf(appId, 'sub-1').cron).toBe('0 8 * * *')
      expect(scheduleOf(appId, 'sub-1').every).toBeUndefined()
    })

    it('rejects a value that is neither an interval nor a valid cron', async () => {
      const appId = await service.install(TEST_SPACE_ID, specWithSchedules())

      expect(() => service.updateFrequency(appId, 'sub-1', 'whenever')).toThrow()
      expect(scheduleOf(appId, 'sub-1').every).toBe('30m')
    })

    it('leaves other subscriptions alone', async () => {
      const appId = await service.install(TEST_SPACE_ID, specWithSchedules())

      service.updateFrequency(appId, 'sub-1', '1h')

      expect(scheduleOf(appId, 'sub-2').cron).toBe('0 8 * * *')
    })

    it('rejects an unknown subscription instead of silently doing nothing', async () => {
      const appId = await service.install(TEST_SPACE_ID, specWithSchedules())

      expect(() => service.updateFrequency(appId, 'sub-missing', '1h')).toThrow()
    })
  })

  // ===========================================================================
  // Run Tracking
  // ===========================================================================

  describe('updateLastRun', () => {
    it('should record last run outcome', async () => {
      const appId = await service.install(TEST_SPACE_ID, createTestSpec())

      service.updateLastRun(appId, 'useful')

      const app = service.getApp(appId)!
      expect(app.lastRunOutcome).toBe('useful')
      expect(app.lastRunAt).toBeGreaterThan(0)
    })

    it('should record error outcome with message', async () => {
      const appId = await service.install(TEST_SPACE_ID, createTestSpec())

      service.updateLastRun(appId, 'error', 'Network timeout')

      const app = service.getApp(appId)!
      expect(app.lastRunOutcome).toBe('error')
      expect(app.errorMessage).toBe('Network timeout')
    })
  })

  describe('addIgnoredVersion', () => {
    it('records and persists an ignored version', async () => {
      const appId = await service.install(TEST_SPACE_ID, createTestSpec())
      expect(service.getApp(appId)!.ignoredVersions ?? []).toEqual([])

      service.addIgnoredVersion(appId, '2.0.0')
      expect(service.getApp(appId)!.ignoredVersions).toEqual(['2.0.0'])
    })

    it('is idempotent for a version already ignored', async () => {
      const appId = await service.install(TEST_SPACE_ID, createTestSpec())
      service.addIgnoredVersion(appId, '2.0.0')
      service.addIgnoredVersion(appId, '2.0.0')
      expect(service.getApp(appId)!.ignoredVersions).toEqual(['2.0.0'])
    })

    it('accumulates distinct ignored versions', async () => {
      const appId = await service.install(TEST_SPACE_ID, createTestSpec())
      service.addIgnoredVersion(appId, '2.0.0')
      service.addIgnoredVersion(appId, '2.1.0')
      expect(service.getApp(appId)!.ignoredVersions).toEqual(['2.0.0', '2.1.0'])
    })
  })

  // ===========================================================================
  // Queries
  // ===========================================================================

  describe('getApp', () => {
    it('should return null for non-existent App', () => {
      expect(service.getApp('non-existent')).toBeNull()
    })

    it('should return the installed App', async () => {
      const appId = await service.install(TEST_SPACE_ID, createTestSpec())
      const app = service.getApp(appId)

      expect(app).not.toBeNull()
      expect(app!.id).toBe(appId)
    })
  })

  describe('listApps', () => {
    it('projects only space-bound app locations, retaining removal status and canonical names', async () => {
      const id = await service.install(TEST_SPACE_ID, createTestSpec({ name: 'writer' }))
      await service.install(TEST_SPACE_ID_2, createTestSpec({ name: 'editor' }))
      await service.install(null, createTestSpec({ name: 'global', type: 'skill' }))
      await service.uninstall(id)
      expect(service.listAppLocations(TEST_SPACE_ID)).toEqual([{ id, spaceId: TEST_SPACE_ID, name: 'writer', status: 'uninstalled' }])
      expect(service.listAppLocations().map(row => row.name).sort()).toEqual(['editor', 'writer'])
    })

    it('should return empty array when no Apps are installed', () => {
      expect(service.listApps()).toEqual([])
    })

    it('should return all installed Apps', async () => {
      await service.install(TEST_SPACE_ID, createTestSpec({ name: 'app-1' }))
      await service.install(TEST_SPACE_ID, createTestSpec({ name: 'app-2' }))

      const apps = service.listApps()
      expect(apps).toHaveLength(2)
    })

    it('should filter by spaceId', async () => {
      await service.install(TEST_SPACE_ID, createTestSpec({ name: 'app-a' }))
      await service.install(TEST_SPACE_ID_2, createTestSpec({ name: 'app-b' }))

      const apps = service.listApps({ spaceId: TEST_SPACE_ID })
      expect(apps).toHaveLength(1)
      expect(apps[0].spaceId).toBe(TEST_SPACE_ID)
    })

    it('should filter by status', async () => {
      const id1 = await service.install(TEST_SPACE_ID, createTestSpec({ name: 'app-1' }))
      await service.install(TEST_SPACE_ID, createTestSpec({ name: 'app-2' }))
      service.pause(id1)

      const paused = service.listApps({ status: 'paused' })
      expect(paused).toHaveLength(1)
      expect(paused[0].id).toBe(id1)

      const active = service.listApps({ status: 'active' })
      expect(active).toHaveLength(1)
    })

    it('should filter by type', async () => {
      await service.install(
        TEST_SPACE_ID,
        createTestSpec({ name: 'auto-app', type: 'automation', system_prompt: 'test' })
      )
      await service.install(
        TEST_SPACE_ID,
        createTestSpec({ name: 'skill-app', type: 'skill' })
      )

      const automations = service.listApps({ type: 'automation' })
      expect(automations).toHaveLength(1)
      expect(automations[0].spec.type).toBe('automation')

      const skills = service.listApps({ type: 'skill' })
      expect(skills).toHaveLength(1)
      expect(skills[0].spec.type).toBe('skill')
    })

    it('should combine filters', async () => {
      const id1 = await service.install(
        TEST_SPACE_ID,
        createTestSpec({ name: 'app-1', type: 'automation', system_prompt: 'test' })
      )
      await service.install(
        TEST_SPACE_ID,
        createTestSpec({ name: 'app-2', type: 'skill' })
      )
      await service.install(
        TEST_SPACE_ID_2,
        createTestSpec({ name: 'app-3', type: 'automation', system_prompt: 'test' })
      )
      service.pause(id1)

      const result = service.listApps({
        spaceId: TEST_SPACE_ID,
        status: 'paused',
        type: 'automation',
      })
      expect(result).toHaveLength(1)
      expect(result[0].id).toBe(id1)
    })

    it('should sort by installedAt descending', async () => {
      const id1 = await service.install(TEST_SPACE_ID, createTestSpec({ name: 'app-first' }))
      // Small delay to ensure different timestamps
      await new Promise(resolve => setTimeout(resolve, 10))
      const id2 = await service.install(TEST_SPACE_ID, createTestSpec({ name: 'app-second' }))

      const apps = service.listApps()
      // Most recent first
      expect(apps[0].id).toBe(id2)
      expect(apps[1].id).toBe(id1)
    })
  })

  // ===========================================================================
  // Permissions
  // ===========================================================================

  describe('permissions', () => {
    it('announces only effective authority changes, with no late callback after unsubscribe', async () => {
      const appId = await service.install(TEST_SPACE_ID, createTestSpec())
      const changed = vi.fn()
      const unsubscribe = service.onAppAuthorityChanged(changed)
      service.grantPermission(appId, 'filesystem:read')
      service.grantPermission(appId, 'filesystem:read')
      service.revokePermission(appId, 'filesystem:read')
      service.grantPermission(appId, 'filesystem:read')
      service.updateOverrides(appId, { spaceMemoryAccess: true })
      service.updateOverrides(appId, { spaceMemoryAccess: true })
      expect(changed.mock.calls).toEqual(Array.from({ length: 4 }, () => [appId]))
      unsubscribe()
      service.revokePermission(appId, 'filesystem:read')
      expect(changed).toHaveBeenCalledTimes(4)
    })
    it('should grant a permission', async () => {
      const appId = await service.install(TEST_SPACE_ID, createTestSpec())

      service.grantPermission(appId, 'filesystem:read')

      const app = service.getApp(appId)!
      expect(app.permissions.granted).toContain('filesystem:read')
    })

    it('should not duplicate granted permissions', async () => {
      const appId = await service.install(TEST_SPACE_ID, createTestSpec())

      service.grantPermission(appId, 'filesystem:read')
      service.grantPermission(appId, 'filesystem:read')

      const app = service.getApp(appId)!
      expect(app.permissions.granted.filter(p => p === 'filesystem:read')).toHaveLength(1)
    })

    it('should revoke a permission', async () => {
      const appId = await service.install(TEST_SPACE_ID, createTestSpec())

      service.grantPermission(appId, 'filesystem:read')
      service.revokePermission(appId, 'filesystem:read')

      const app = service.getApp(appId)!
      expect(app.permissions.granted).not.toContain('filesystem:read')
      expect(app.permissions.denied).toContain('filesystem:read')
    })

    it('should move permission from denied to granted', async () => {
      const appId = await service.install(TEST_SPACE_ID, createTestSpec())

      service.revokePermission(appId, 'filesystem:read')
      expect(service.getApp(appId)!.permissions.denied).toContain('filesystem:read')

      service.grantPermission(appId, 'filesystem:read')
      const app = service.getApp(appId)!
      expect(app.permissions.granted).toContain('filesystem:read')
      expect(app.permissions.denied).not.toContain('filesystem:read')
    })
  })

  // ===========================================================================
  // File System
  // ===========================================================================

  describe('getAppWorkDir', () => {
    it('should return the work directory path', async () => {
      const appId = await service.install(TEST_SPACE_ID, createTestSpec())
      const workDir = service.getAppWorkDir(appId)

      expect(workDir).toBe(join(spacePaths[TEST_SPACE_ID], '.halo', 'apps', appId))
      expect(existsSync(workDir)).toBe(true)
    })

    it('should auto-create work directory if missing', async () => {
      const appId = await service.install(TEST_SPACE_ID, createTestSpec())
      const workDir = join(spacePaths[TEST_SPACE_ID], '.halo', 'apps', appId)

      // Remove the directory
      const { rmSync } = require('fs')
      rmSync(workDir, { recursive: true, force: true })
      expect(existsSync(workDir)).toBe(false)

      // getAppWorkDir should recreate it
      const result = service.getAppWorkDir(appId)
      expect(existsSync(result)).toBe(true)
      expect(existsSync(join(result, 'memory'))).toBe(true)
    })

    it('should throw AppNotFoundError for non-existent App', () => {
      expect(() => service.getAppWorkDir('non-existent')).toThrow(AppNotFoundError)
    })
  })

  // ===========================================================================
  // clearAppMemory
  // ===========================================================================

  describe('clearAppMemory', () => {
    it('should delete memory.md and return file count', async () => {
      const { writeFileSync, mkdirSync } = require('fs')
      const appId = await service.install(TEST_SPACE_ID, createTestSpec())
      const workDir = service.getAppWorkDir(appId)

      // Create memory.md
      writeFileSync(join(workDir, 'memory.md'), '# now\n## State\n- runs: 5\n')

      const removed = service.clearAppMemory(appId)

      expect(removed).toBe(1)
      expect(existsSync(join(workDir, 'memory.md'))).toBe(false)
    })

    it('should delete run files under memory/ and runs/ and return total count', async () => {
      const { writeFileSync, mkdirSync } = require('fs')
      const appId = await service.install(TEST_SPACE_ID, createTestSpec())
      const workDir = service.getAppWorkDir(appId)
      const runDir = join(workDir, 'memory', 'run')
      const runsDir = join(workDir, 'runs')

      mkdirSync(runDir, { recursive: true })
      mkdirSync(runsDir, { recursive: true })
      writeFileSync(join(workDir, 'memory.md'), '# now\n')
      writeFileSync(join(runDir, '2026-01-01-0000-run.md'), 'run summary 1')
      writeFileSync(join(runDir, '2026-01-02-0000-run.md'), 'run summary 2')
      writeFileSync(join(runsDir, 'run-1.json'), '{}')
      writeFileSync(join(runsDir, 'run-2.json'), '{}')

      const removed = service.clearAppMemory(appId)

      expect(removed).toBe(5) // memory.md + 2 memory/run files + 2 runs/ files
      expect(existsSync(join(workDir, 'memory.md'))).toBe(false)
      expect(existsSync(join(workDir, 'memory'))).toBe(true) // dir preserved
      expect(existsSync(join(workDir, 'runs'))).toBe(true)   // dir preserved
    })

    it('should return 0 when no memory files exist', async () => {
      const appId = await service.install(TEST_SPACE_ID, createTestSpec())
      const removed = service.clearAppMemory(appId)
      expect(removed).toBe(0)
    })

    it('should throw AppNotFoundError for non-existent App', () => {
      expect(() => service.clearAppMemory('non-existent')).toThrow(AppNotFoundError)
    })
  })

  describe('onAppStatusChange', () => {
    it('should notify handler on status change', async () => {
      const handler = vi.fn()
      service.onAppStatusChange(handler)

      const appId = await service.install(TEST_SPACE_ID, createTestSpec())
      service.pause(appId)

      expect(handler).toHaveBeenCalledTimes(1)
      expect(handler).toHaveBeenCalledWith(appId, 'active', 'paused')
    })

    it('should notify multiple handlers', async () => {
      const handler1 = vi.fn()
      const handler2 = vi.fn()
      service.onAppStatusChange(handler1)
      service.onAppStatusChange(handler2)

      const appId = await service.install(TEST_SPACE_ID, createTestSpec())
      service.pause(appId)

      expect(handler1).toHaveBeenCalledTimes(1)
      expect(handler2).toHaveBeenCalledTimes(1)
    })

    it('should return an unsubscribe function', async () => {
      const handler = vi.fn()
      const unsubscribe = service.onAppStatusChange(handler)

      const appId = await service.install(TEST_SPACE_ID, createTestSpec())
      service.pause(appId)
      expect(handler).toHaveBeenCalledTimes(1)

      // Unsubscribe
      unsubscribe()

      service.resume(appId)
      // Should not have been called again
      expect(handler).toHaveBeenCalledTimes(1)
    })

    it('should not throw when handler errors', async () => {
      const errorHandler = vi.fn(() => {
        throw new Error('Handler error')
      })
      const goodHandler = vi.fn()

      service.onAppStatusChange(errorHandler)
      service.onAppStatusChange(goodHandler)

      const appId = await service.install(TEST_SPACE_ID, createTestSpec())

      // Should not throw
      expect(() => service.pause(appId)).not.toThrow()

      // Both handlers were called
      expect(errorHandler).toHaveBeenCalledTimes(1)
      expect(goodHandler).toHaveBeenCalledTimes(1)
    })

    it('should not notify on same-status updateStatus', async () => {
      const handler = vi.fn()
      service.onAppStatusChange(handler)

      const appId = await service.install(TEST_SPACE_ID, createTestSpec())
      // active -> active is a no-op for notifications
      service.updateStatus(appId, 'active')

      expect(handler).not.toHaveBeenCalled()
    })
  })

  // ===========================================================================
  // Move to Space
  // ===========================================================================

  describe('moveToSpace', () => {
    it('refuses a record-only digital human move so runtime cannot bypass data relocation', async () => {
      const appId = await service.install(TEST_SPACE_ID, createTestSpec({ name: 'stable-person' }))
      const original = service.getApp(appId)
      const originalPath = service.getAppWorkDir(appId)
      writeFileSync(join(originalPath, 'memory.md'), 'Retained personal memory')
      const changed = vi.fn()
      service.onAppAuthorityChanged(changed)

      await expect(service.moveToSpace(appId, TEST_SPACE_ID_2)).rejects.toThrow('runtime workspace relocation')

      expect(service.getApp(appId)).toEqual(original)
      expect(service.getAppWorkDir(appId)).toBe(originalPath)
      expect(readFileSync(join(originalPath, 'memory.md'), 'utf8')).toBe('Retained personal memory')
      expect(existsSync(join(spacePaths[TEST_SPACE_ID_2], '.halo', 'apps', appId))).toBe(false)
      expect(changed).not.toHaveBeenCalled()
    })

    it('should update spaceId from one space to another', async () => {
      const spec  = createTestSpec({ name: 'movable-app', type: 'skill' })
      const appId = await service.install(TEST_SPACE_ID, spec)

      expect(service.getApp(appId)!.spaceId).toBe(TEST_SPACE_ID)

      await service.moveToSpace(appId, TEST_SPACE_ID_2)

      expect(service.getApp(appId)!.spaceId).toBe(TEST_SPACE_ID_2)
    })

    it('should update spaceId from a space to global (null)', async () => {
      const spec  = createTestSpec({ name: 'space-to-global', type: 'skill' })
      const appId = await service.install(TEST_SPACE_ID, spec)

      await service.moveToSpace(appId, null)

      expect(service.getApp(appId)!.spaceId).toBeNull()
    })

    it('should update spaceId from global to a space', async () => {
      const spec  = createTestSpec({ name: 'global-to-space', type: 'skill' })
      const appId = await service.install(null, spec)

      expect(service.getApp(appId)!.spaceId).toBeNull()

      await service.moveToSpace(appId, TEST_SPACE_ID)

      expect(service.getApp(appId)!.spaceId).toBe(TEST_SPACE_ID)
    })

    it('should be a no-op when moving to the current scope', async () => {
      const spec  = createTestSpec({ name: 'noop-move', type: 'skill' })
      const appId = await service.install(TEST_SPACE_ID, spec)

      // Should not throw and should leave spaceId unchanged
      await service.moveToSpace(appId, TEST_SPACE_ID)

      expect(service.getApp(appId)!.spaceId).toBe(TEST_SPACE_ID)
    })

    it('should throw AppNotFoundError for non-existent app', async () => {
      await expect(
        service.moveToSpace('non-existent-id', TEST_SPACE_ID)
      ).rejects.toThrow(AppNotFoundError)
    })

    it('should throw SpaceNotFoundError for unknown target space', async () => {
      const spec  = createTestSpec({ name: 'bad-target-space', type: 'skill' })
      const appId = await service.install(TEST_SPACE_ID, spec)

      await expect(
        service.moveToSpace(appId, 'non-existent-space')
      ).rejects.toThrow(SpaceNotFoundError)
    })

    it('should throw AppAlreadyInstalledError when same specId exists in target scope', async () => {
      const spec   = createTestSpec({ name: 'conflict-app', type: 'skill' })
      const appId1 = await service.install(TEST_SPACE_ID, spec)
      // Install the same spec in the target space
      await service.install(TEST_SPACE_ID_2, spec)

      await expect(
        service.moveToSpace(appId1, TEST_SPACE_ID_2)
      ).rejects.toThrow(AppAlreadyInstalledError)

      // Original spaceId must be unchanged
      expect(service.getApp(appId1)!.spaceId).toBe(TEST_SPACE_ID)
    })

    it('should throw for uninstalled apps', async () => {
      const spec  = createTestSpec({ name: 'uninstalled-move', type: 'skill' })
      const appId = await service.install(TEST_SPACE_ID, spec)
      await service.uninstall(appId)

      await expect(
        service.moveToSpace(appId, TEST_SPACE_ID_2)
      ).rejects.toThrow(InvalidStatusTransitionError)
    })

    it('should preserve app status and other fields after move', async () => {
      const spec  = createTestSpec({ name: 'preserve-fields', type: 'skill' })
      const appId = await service.install(TEST_SPACE_ID, spec, { key: 'value' })
      service.pause(appId)

      await service.moveToSpace(appId, TEST_SPACE_ID_2)

      const app = service.getApp(appId)!
      expect(app.status).toBe('paused')
      expect(app.userConfig).toEqual({ key: 'value' })
      expect(app.spaceId).toBe(TEST_SPACE_ID_2)
    })
  })

  // ===========================================================================
  // Knowledge Base Seeding
  // ===========================================================================

  describe('knowledge base seeding', () => {
    beforeEach(() => {
      _resetTlonRegistry()
    })

    afterEach(async () => {
      await vi.dynamicImportSettled()
      _resetTlonRegistry()
    })

    it('seeds the default knowledge base on a fresh automation install', async () => {
      const kb = createKB({ name: 'Default KB' })
      setDefaultKB(kb.id)

      const appId = await service.install(TEST_SPACE_ID, createTestSpec())

      expect(service.getApp(appId)!.knowledgeSeeded).toBe(true)
      expect(listKBsForApp(appId).map(k => k.id)).toEqual([kb.id])
    })

    it('marks knowledgeSeeded true even when there is nothing to seed', async () => {
      const appId = await service.install(TEST_SPACE_ID, createTestSpec())

      expect(service.getApp(appId)!.knowledgeSeeded).toBe(true)
      expect(listKBsForApp(appId)).toEqual([])
    })

    it('does not reseed when reinstalling a previously-uninstalled app', async () => {
      const spec = createTestSpec({ name: 'reinstall-kb-app' })
      const appId = await service.install(TEST_SPACE_ID, spec)
      expect(listKBsForApp(appId)).toEqual([])

      await service.uninstall(appId)

      // A KB becomes available only after the original install/uninstall.
      const kb = createKB({ name: 'Late KB' })
      setDefaultKB(kb.id)

      const reinstalledId = await service.install(TEST_SPACE_ID, spec)

      expect(reinstalledId).toBe(appId)
      expect(service.getApp(appId)!.knowledgeSeeded).toBe(true)
      expect(listKBsForApp(appId)).toEqual([]) // already seeded -> reinstall is a no-op
    })

    it('seeds a never-seeded app on reinstall, since the backfill skips uninstalled records', async () => {
      const spec = createTestSpec({ name: 'pre-feature-app' })
      const appId = await service.install(TEST_SPACE_ID, spec)
      await service.uninstall(appId)

      // Simulate a record that predates the knowledge-base feature.
      dbManager
        .getAppDatabase()
        .prepare('UPDATE installed_apps SET knowledge_seeded = 0 WHERE id = ?')
        .run(appId)

      const kb = createKB({ name: 'Backfilled KB' })
      setDefaultKB(kb.id)

      await service.install(TEST_SPACE_ID, spec)

      expect(service.getApp(appId)!.knowledgeSeeded).toBe(true)
      expect(listKBsForApp(appId).map(k => k.id)).toEqual([kb.id])
    })

    it('leaves no binding behind when the install rolls back', async () => {
      const kb = createKB({ name: 'Rollback KB' })
      setDefaultKB(kb.id)
      // A file where the work-directory tree must go: mkdirSync fails with
      // ENOTDIR, which triggers the install's DB rollback.
      writeFileSync(join(spacePaths[TEST_SPACE_ID], '.halo'), 'not a directory')

      await expect(service.install(TEST_SPACE_ID, createTestSpec())).rejects.toThrow()

      expect(getKB(kb.id)!.appIds).toEqual([])
    })

    it('reports the post-seed flag in the install event payload', async () => {
      const kb = createKB({ name: 'Event KB' })
      setDefaultKB(kb.id)
      const seen: boolean[] = []
      const unsubscribe = service.onAppInstalled(app => { seen.push(app.knowledgeSeeded) })

      await service.install(TEST_SPACE_ID, createTestSpec())
      unsubscribe()

      expect(seen).toEqual([true])
    })

    it('does not reseed knowledge-base bindings when relocating a digital human', async () => {
      const originKb = createKB({ name: 'Origin Space KB' })
      bindToSpace(originKb.id, TEST_SPACE_ID)

      const appId = await service.install(TEST_SPACE_ID, createTestSpec())
      expect(listKBsForApp(appId).map(k => k.id)).toEqual([originKb.id])

      const targetKb = createKB({ name: 'Target Space KB' })
      bindToSpace(targetKb.id, TEST_SPACE_ID_2)

      const source = service.getAppWorkDir(appId)
      await service.relocateAutomationData(appId, TEST_SPACE_ID_2, {
        sources: [{ path: source, spaceId: TEST_SPACE_ID }],
        commitEnvironments: () => {},
      })

      expect(service.getApp(appId)!.spaceId).toBe(TEST_SPACE_ID_2)
      expect(service.getApp(appId)!.knowledgeSeeded).toBe(true)
      expect(service.getApp(appId)!.dataPath).toBeUndefined()
      expect(service.getAppWorkDir(appId)).toBe(join(spacePaths[TEST_SPACE_ID_2], '.halo', 'apps', appId))
      expect(existsSync(source)).toBe(false)
      // Bindings from the original seed persist; the new space's KB is not auto-bound.
      expect(listKBsForApp(appId).map(k => k.id)).toEqual([originKb.id])
    })

    it('never seeds non-automation app types', async () => {
      const kb = createKB({ name: 'Skill KB' })
      setDefaultKB(kb.id)

      const spec = {
        spec_version: '1',
        name: 'a-skill',
        version: '1.0.0',
        description: 'a skill',
        type: 'skill',
        skill_content: 'content',
      } as unknown as AppSpec

      const appId = await service.install(TEST_SPACE_ID, spec)

      expect(service.getApp(appId)!.knowledgeSeeded).toBe(false)
      expect(listKBsForApp(appId)).toEqual([])
    })

    it('ensureKnowledgeSeeded is idempotent for an already-seeded app', async () => {
      const appId = await service.install(TEST_SPACE_ID, createTestSpec())
      expect(service.getApp(appId)!.knowledgeSeeded).toBe(true)

      const kb = createKB({ name: 'Too Late' })
      setDefaultKB(kb.id)
      service.ensureKnowledgeSeeded(appId)

      // Already seeded at install time (before this KB existed) — no retroactive bind.
      expect(listKBsForApp(appId)).toEqual([])
    })

    it('ensureKnowledgeSeeded throws AppNotFoundError for an unknown app', () => {
      expect(() => service.ensureKnowledgeSeeded('missing')).toThrow(AppNotFoundError)
    })

    it('deleteApp unbinds the app from every KB it was mounted to', async () => {
      const kb = createKB({ name: 'Mounted KB' })
      setDefaultKB(kb.id)

      const appId = await service.install(TEST_SPACE_ID, createTestSpec())
      expect(listKBsForApp(appId).map(k => k.id)).toEqual([kb.id])

      await service.uninstall(appId)
      await service.deleteApp(appId)

      expect(listKBsForApp(appId)).toEqual([])
      expect(getKB(kb.id)!.appIds).toEqual([])
    })

    it('soft uninstall alone does not unbind the app from its KBs', async () => {
      const kb = createKB({ name: 'Mounted KB' })
      setDefaultKB(kb.id)

      const appId = await service.install(TEST_SPACE_ID, createTestSpec())
      await service.uninstall(appId)

      // Reversible: a reinstall must not need to re-seed to get its KB back,
      // since knowledgeSeeded is a one-shot flag that never re-fires.
      expect(listKBsForApp(appId).map(k => k.id)).toEqual([kb.id])
    })
  })

  // ===========================================================================
  // Error Types
  // ===========================================================================

  describe('error types', () => {
    it('AppNotFoundError should contain appId', () => {
      const error = new AppNotFoundError('test-id')
      expect(error.name).toBe('AppNotFoundError')
      expect(error.appId).toBe('test-id')
      expect(error.message).toContain('test-id')
    })

    it('InvalidStatusTransitionError should contain transition details', () => {
      const error = new InvalidStatusTransitionError('test-id', 'paused', 'error')
      expect(error.name).toBe('InvalidStatusTransitionError')
      expect(error.appId).toBe('test-id')
      expect(error.fromStatus).toBe('paused')
      expect(error.toStatus).toBe('error')
      expect(error.message).toContain('paused')
      expect(error.message).toContain('error')
    })

    it('AppAlreadyInstalledError should contain spec and space', () => {
      const error = new AppAlreadyInstalledError('my-app', 'space-1')
      expect(error.name).toBe('AppAlreadyInstalledError')
      expect(error.specId).toBe('my-app')
      expect(error.spaceId).toBe('space-1')
    })

    it('SpaceNotFoundError should contain spaceId', () => {
      const error = new SpaceNotFoundError('space-x')
      expect(error.name).toBe('SpaceNotFoundError')
      expect(error.spaceId).toBe('space-x')
    })
  })

  // ===========================================================================
  // Store -- Direct Tests
  // ===========================================================================

  describe('AppManagerStore', () => {
    it('should handle getById for non-existent ID', () => {
      expect(store.getById('non-existent')).toBeNull()
    })

    it('should handle getBySpecAndSpace for non-existent combination', () => {
      expect(store.getBySpecAndSpace('spec', 'space')).toBeNull()
    })

    it('should return false when deleting non-existent ID', () => {
      expect(store.delete('non-existent')).toBe(false)
    })

    it('should return empty array from list when no records exist', () => {
      expect(store.list()).toEqual([])
    })
  })

  // ===========================================================================
  // Migrations
  // ===========================================================================

  describe('migrations', () => {
    it('should create the installed_apps table', () => {
      const db = dbManager.getAppDatabase()
      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='installed_apps'")
        .all() as Array<{ name: string }>
      expect(tables).toHaveLength(1)
    })

    it('should create indexes', () => {
      const db = dbManager.getAppDatabase()
      const indexes = db
        .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'idx_installed_apps%'")
        .all() as Array<{ name: string }>
      const indexNames = indexes.map(i => i.name)
      expect(indexNames).toContain('idx_installed_apps_space')
      expect(indexNames).toContain('idx_installed_apps_status')
    })

    // v7 removes the legacy schedule override. Rows carrying one were running an
    // interval the settings UI could neither show nor change.
    it('drops the legacy frequency override while keeping other overrides', () => {
      const freshDb = createDatabaseManager(':memory:')
      const db = freshDb.getAppDatabase()
      freshDb.runMigrations(db, MIGRATION_NAMESPACE, migrations.filter(m => m.version < 7))

      db.prepare(`
        INSERT INTO installed_apps (id, spec_id, space_id, spec_json, status, user_overrides_json, installed_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run('id-legacy', 'spec-1', 'space-1', '{}', 'active',
        JSON.stringify({ frequency: { 'sub-1': '15m' }, notificationLevel: 'all' }), Date.now())

      freshDb.runMigrations(db, MIGRATION_NAMESPACE, migrations)

      const row = db.prepare('SELECT user_overrides_json FROM installed_apps WHERE id = ?')
        .get('id-legacy') as { user_overrides_json: string }
      expect(JSON.parse(row.user_overrides_json)).toEqual({ notificationLevel: 'all' })

      freshDb.closeAll()
    })

    it('should enforce UNIQUE(spec_id, space_id) constraint', () => {
      const db = dbManager.getAppDatabase()
      const now = Date.now()

      db.prepare(`
        INSERT INTO installed_apps (id, spec_id, space_id, spec_json, status, installed_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run('id-1', 'spec-1', 'space-1', '{}', 'active', now)

      expect(() =>
        db.prepare(`
          INSERT INTO installed_apps (id, spec_id, space_id, spec_json, status, installed_at)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run('id-2', 'spec-1', 'space-1', '{}', 'active', now)
      ).toThrow()
    })

    it('should allow same spec_id in different spaces', () => {
      const db = dbManager.getAppDatabase()
      const now = Date.now()

      db.prepare(`
        INSERT INTO installed_apps (id, spec_id, space_id, spec_json, status, installed_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run('id-a', 'spec-1', 'space-1', '{}', 'active', now)

      expect(() =>
        db.prepare(`
          INSERT INTO installed_apps (id, spec_id, space_id, spec_json, status, installed_at)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run('id-b', 'spec-1', 'space-2', '{}', 'active', now)
      ).not.toThrow()
    })

    it('should be idempotent (running migrations twice)', () => {
      const newManager = createDatabaseManager(':memory:')
      const db = newManager.getAppDatabase()

      newManager.runMigrations(db, MIGRATION_NAMESPACE, migrations)
      newManager.runMigrations(db, MIGRATION_NAMESPACE, migrations) // Should not throw

      newManager.closeAll()
    })

    it('migration v4 backfills upgrade_strategy=auto for existing rows', () => {
      const newManager = createDatabaseManager(':memory:')
      const db = newManager.getAppDatabase()

      // Only run migrations 1..3 to simulate pre-v4 state
      newManager.runMigrations(db, MIGRATION_NAMESPACE, migrations.slice(0, 3))
      const now = Date.now()
      db.prepare(`
        INSERT INTO installed_apps (id, spec_id, space_id, spec_json, status, installed_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run('legacy-app', 'legacy-spec', null, '{}', 'active', now)

      // Now run all migrations (incl. v4) — should backfill
      newManager.runMigrations(db, MIGRATION_NAMESPACE, migrations)

      const row = db.prepare(`SELECT upgrade_strategy FROM installed_apps WHERE id = ?`).get('legacy-app') as { upgrade_strategy: string }
      expect(row.upgrade_strategy).toBe('auto')

      newManager.closeAll()
    })

    it('migration v5 adds ignored_versions=[] and preserves existing rows (zero data loss)', () => {
      const newManager = createDatabaseManager(':memory:')
      const db = newManager.getAppDatabase()

      // Run migrations 1..4 to simulate a pre-v5 database that already holds data
      newManager.runMigrations(db, MIGRATION_NAMESPACE, migrations.slice(0, 4))
      const now = Date.now()
      db.prepare(`
        INSERT INTO installed_apps (id, spec_id, space_id, spec_json, status, installed_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run('legacy-app', 'legacy-spec', null, '{"name":"legacy"}', 'active', now)

      // Apply v5 — must add the column without disturbing existing data
      newManager.runMigrations(db, MIGRATION_NAMESPACE, migrations)

      const row = db.prepare(
        `SELECT spec_id, status, spec_json, installed_at, ignored_versions FROM installed_apps WHERE id = ?`
      ).get('legacy-app') as { spec_id: string; status: string; spec_json: string; installed_at: number; ignored_versions: string }
      expect(row.spec_id).toBe('legacy-spec')
      expect(row.status).toBe('active')
      expect(row.spec_json).toBe('{"name":"legacy"}')
      expect(row.installed_at).toBe(now)
      expect(row.ignored_versions).toBe('[]')

      newManager.closeAll()
    })

    // An existing row's original cannot be recovered from the row itself; a
    // copy of its current spec would make the user's edits look like the
    // author's and hand them to the next upgrade to overwrite.
    it('migration v10 adds an empty author original and leaves existing rows untouched', () => {
      const newManager = createDatabaseManager(':memory:')
      const db = newManager.getAppDatabase()
      newManager.runMigrations(db, MIGRATION_NAMESPACE, migrations.filter(m => m.version < 10))
      const specJson = JSON.stringify(createTestSpec({ name: 'legacy-dh', store: { slug: 'legacy-dh', tags: [] } } as Partial<AppSpec>))
      db.prepare(`
        INSERT INTO installed_apps (id, spec_id, space_id, spec_json, status, installed_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run('legacy-app', 'legacy-dh', 'space-1', specJson, 'active', 1)

      newManager.runMigrations(db, MIGRATION_NAMESPACE, migrations)

      const row = db.prepare('SELECT spec_json, author_spec_json FROM installed_apps WHERE id = ?')
        .get('legacy-app') as { spec_json: string; author_spec_json: string | null }
      expect(row.spec_json).toBe(specJson)
      expect(row.author_spec_json).toBeNull()
      expect(new AppManagerStore(db).listStoreInstallsWithoutAuthorSpec()).toEqual(['legacy-app'])

      newManager.closeAll()
    })
  })

  // ===========================================================================
  // Upgrade Strategy
  // ===========================================================================

  describe('setUpgradeStrategy', () => {
    it('defaults to auto on install', async () => {
      const appId = await service.install(TEST_SPACE_ID, createTestSpec({ name: 'upg-default' }))
      const app = service.getApp(appId)!
      expect(app.upgradeStrategy).toBe('auto')
    })

    it('persists every valid strategy value', async () => {
      const appId = await service.install(TEST_SPACE_ID, createTestSpec({ name: 'upg-roundtrip' }))
      for (const strategy of ['notify', 'manual', 'auto'] as const) {
        service.setUpgradeStrategy(appId, strategy)
        expect(service.getApp(appId)!.upgradeStrategy).toBe(strategy)
      }
    })

    it('rejects unknown strategy values', async () => {
      const appId = await service.install(TEST_SPACE_ID, createTestSpec({ name: 'upg-bad' }))
      expect(() => service.setUpgradeStrategy(appId, 'turbo' as never)).toThrow()
    })

    it('throws AppNotFoundError when target app does not exist', () => {
      expect(() => service.setUpgradeStrategy('missing', 'auto')).toThrow(AppNotFoundError)
    })
  })

  // ===========================================================================
  // Author upgrades over the user's edits
  // ===========================================================================

  describe('author upgrades', () => {
    const DAILY_8 = { id: 'daily', source: { type: 'schedule', config: { cron: '0 8 * * *' } } }
    const DAILY_9 = { id: 'daily', source: { type: 'schedule', config: { cron: '0 9 * * *' } } }
    const WEEKLY = { id: 'weekly', source: { type: 'schedule', config: { cron: '0 9 * * 1' } } }

    function storeSpec(overrides: Record<string, unknown> = {}): AppSpec {
      return createTestSpec({
        name: 'daily-report',
        version: '1.2.0',
        description: 'Daily sales',
        system_prompt: 'Summarize sales.',
        subscriptions: [DAILY_8],
        store: { slug: 'daily-report', tags: [], registry_id: 'official', install_source: 'store' },
        ...overrides,
      } as Partial<AppSpec>)
    }

    function nextVersion(overrides: Record<string, unknown> = {}): AppSpec {
      return storeSpec({
        version: '1.3.0',
        description: 'Daily sales by region',
        system_prompt: 'Summarize sales and flag anomalies.',
        subscriptions: [DAILY_8, WEEKLY],
        ...overrides,
      })
    }

    function automationSpec(appId: string) {
      const spec = service.getApp(appId)!.spec
      if (spec.type !== 'automation') throw new Error('expected a digital human')
      return spec
    }

    it('records the author’s original for store and bundled installs only', async () => {
      const fromStore = await service.install(TEST_SPACE_ID, storeSpec())
      const bundled = await service.install(TEST_SPACE_ID, createTestSpec({
        name: 'bundled-dh',
        store: { tags: [], install_source: 'builtin' },
      } as Partial<AppSpec>))
      const local = await service.install(TEST_SPACE_ID, createTestSpec({ name: 'local-dh' }))

      expect(store.getAuthorSpec(fromStore)).toEqual(service.getApp(fromStore)!.spec)
      expect(store.getAuthorSpec(bundled)).not.toBeNull()
      expect(store.getAuthorSpec(local)).toBeNull()
    })

    it('keeps the user’s schedule and prompt edits and takes the rest of the new version', async () => {
      const appId = await service.install(TEST_SPACE_ID, storeSpec())
      service.updateSpec(appId, { system_prompt: 'Summarize sales. Only East China.', subscriptions: [DAILY_9] })

      const outcome = service.upgradeSpec(appId, nextVersion())

      const spec = automationSpec(appId)
      expect(spec.version).toBe('1.3.0')
      expect(spec.system_prompt).toBe('Summarize sales. Only East China.')
      expect(spec.subscriptions).toEqual([DAILY_9, WEEKLY])
      expect(spec.description).toBe('Daily sales by region')
      expect(outcome).toEqual({
        fromVersion: '1.2.0',
        toVersion: '1.3.0',
        kept: expect.arrayContaining(['system_prompt', 'subscriptions']),
        editsKnown: true,
      })
      expect(outcome.kept).toHaveLength(2)
      expect(store.getAuthorSpec(appId)?.version).toBe('1.3.0')
    })

    // Acceptance as authors usually write triggers: without ids.
    it('adds the author’s new trigger and keeps the user’s edited one when triggers carry no id', async () => {
      const at = (cron: string) => ({ source: { type: 'schedule', config: { cron } } })
      const appId = await service.install(TEST_SPACE_ID, storeSpec({ subscriptions: [at('0 8 * * *')] }))
      service.updateSpec(appId, { subscriptions: [at('0 9 * * *')] })

      service.upgradeSpec(appId, nextVersion({ subscriptions: [at('0 9 * * 1'), at('0 8 * * *')] }))

      expect(automationSpec(appId).subscriptions).toEqual([at('0 9 * * 1'), at('0 9 * * *')])
    })

    it('upgrades a digital human the user never edited exactly as before', async () => {
      const appId = await service.install(TEST_SPACE_ID, storeSpec())

      const outcome = service.upgradeSpec(appId, nextVersion())

      expect(service.getApp(appId)!.spec).toEqual(store.getAuthorSpec(appId))
      expect(automationSpec(appId).system_prompt).toBe('Summarize sales and flag anomalies.')
      expect(outcome.kept).toEqual([])
    })

    it('follows the author again once the user goes back to the author’s version', async () => {
      const appId = await service.install(TEST_SPACE_ID, storeSpec())
      service.updateSpec(appId, { system_prompt: 'Mine.' })
      service.upgradeSpec(appId, nextVersion())

      service.updateSpec(appId, { system_prompt: 'Summarize sales and flag anomalies.' })
      const outcome = service.upgradeSpec(appId, nextVersion({ version: '1.4.0', system_prompt: 'Even better.' }))

      expect(automationSpec(appId).system_prompt).toBe('Even better.')
      expect(outcome.kept).toEqual([])
    })

    it('changes nothing when the same upgrade lands twice', async () => {
      const appId = await service.install(TEST_SPACE_ID, storeSpec())
      service.updateSpec(appId, { system_prompt: 'Mine.' })
      service.upgradeSpec(appId, nextVersion())
      const afterFirst = service.getApp(appId)!.spec

      const outcome = service.upgradeSpec(appId, nextVersion())

      expect(service.getApp(appId)!.spec).toEqual(afterFirst)
      expect(outcome.kept).toEqual(['system_prompt'])
    })

    it('keeps every difference of an install that predates recorded originals, then compares precisely', async () => {
      const appId = await service.install(TEST_SPACE_ID, storeSpec())
      service.updateSpec(appId, { system_prompt: 'Mine.' })
      dbManager.getAppDatabase().prepare('UPDATE installed_apps SET author_spec_json = NULL WHERE id = ?').run(appId)

      const outcome = service.upgradeSpec(appId, nextVersion())

      const spec = automationSpec(appId)
      expect(spec.version).toBe('1.3.0')
      expect(spec.system_prompt).toBe('Mine.')
      expect(spec.description).toBe('Daily sales')
      expect(spec.subscriptions).toEqual([DAILY_8])
      expect(outcome.editsKnown).toBe(false)
      expect([...outcome.kept].sort()).toEqual(['description', 'subscriptions', 'system_prompt'])
      expect(store.getAuthorSpec(appId)?.version).toBe('1.3.0')

      // Taking the author's description makes it the author's again: the next
      // release changes it without asking.
      service.updateSpec(appId, { description: 'Daily sales by region' })
      service.upgradeSpec(appId, nextVersion({ version: '1.4.0', description: 'Daily sales, all regions' }))
      expect(automationSpec(appId).description).toBe('Daily sales, all regions')
    })

    it('keeps every differing field when combining the two versions breaks a cross-field rule', async () => {
      const appId = await service.install(TEST_SPACE_ID, storeSpec({
        config_schema: [{ key: 'city', label: 'City', type: 'text' }],
      }))
      service.updateSpec(appId, { config_schema: [{ key: 'city', label: 'Your city', type: 'text' }] })
      const regional = { id: 'regional', source: { type: 'schedule', config: { every: '1d' } }, config_key: 'region' }

      const outcome = service.upgradeSpec(appId, nextVersion({
        config_schema: [{ key: 'city', label: 'City', type: 'text' }, { key: 'region', label: 'Region', type: 'text' }],
        subscriptions: [DAILY_8, regional],
      }))

      const spec = automationSpec(appId)
      expect(spec.version).toBe('1.3.0')
      expect(spec.config_schema).toEqual([{ key: 'city', label: 'Your city', type: 'text' }])
      expect(spec.subscriptions).toEqual([DAILY_8])
      expect(outcome.editsKnown).toBe(false)
      expect(outcome.kept).toEqual(expect.arrayContaining(['config_schema', 'subscriptions']))
    })

    it('replaces other app types as updateSpec does', async () => {
      const mcp = {
        spec_version: '1',
        name: 'crm-mcp',
        version: '1.0.0',
        author: 'author',
        description: 'CRM',
        type: 'mcp',
        mcp_server: { command: 'crm', args: ['--v1'] },
        store: { slug: 'crm-mcp', tags: [] },
      } as unknown as AppSpec
      const appId = await service.install(null, mcp)

      const outcome = service.upgradeSpec(appId, { ...mcp, version: '1.1.0', mcp_server: { command: 'crm', args: ['--v2'] } } as AppSpec)

      const spec = service.getApp(appId)!.spec
      expect(spec.type === 'mcp' && spec.mcp_server.args).toEqual(['--v2'])
      expect(outcome).toEqual({ fromVersion: '1.0.0', toVersion: '1.1.0', kept: [], editsKnown: true })
      expect(store.getAuthorSpec(appId)).toBeNull()
    })

    it('resets the original when a removed digital human is installed again', async () => {
      const appId = await service.install(TEST_SPACE_ID, storeSpec())
      service.updateSpec(appId, { system_prompt: 'Mine.' })
      await service.uninstall(appId)

      await service.install(TEST_SPACE_ID, nextVersion())

      expect(automationSpec(appId).system_prompt).toBe('Summarize sales and flag anomalies.')
      expect(store.getAuthorSpec(appId)?.version).toBe('1.3.0')
    })

    it('previews what an upgrade would keep without changing anything', async () => {
      const appId = await service.install(TEST_SPACE_ID, storeSpec())
      service.updateSpec(appId, { system_prompt: 'Mine.' })
      const before = service.getApp(appId)!.spec

      const outcome = service.previewUpgradeSpec(appId, nextVersion())

      expect(outcome).toEqual({ fromVersion: '1.2.0', toVersion: '1.3.0', kept: ['system_prompt'], editsKnown: true })
      expect(service.getApp(appId)!.spec).toEqual(before)
      expect(store.getAuthorSpec(appId)?.version).toBe('1.2.0')
    })

    it('announces a rename, whether the owner or an upgrade changed the name', async () => {
      const appId = await service.install(TEST_SPACE_ID, storeSpec())
      const handler = vi.fn()
      service.onAppRenamed(handler)

      service.updateSpec(appId, { system_prompt: 'Mine.' })
      expect(handler).not.toHaveBeenCalled()

      service.updateSpec(appId, { name: 'Sales digest' })
      expect(handler).toHaveBeenLastCalledWith(appId, 'daily-report', 'Sales digest')
    })

    it('announces a rename an author’s new version brings', async () => {
      const appId = await service.install(TEST_SPACE_ID, storeSpec())
      const handler = vi.fn()
      service.onAppRenamed(handler)

      service.upgradeSpec(appId, nextVersion({ name: 'Regional sales' }))

      expect(automationSpec(appId).name).toBe('Regional sales')
      expect(handler).toHaveBeenCalledWith(appId, 'daily-report', 'Regional sales')
    })

    it('announces every upgrade with what it kept', async () => {
      const appId = await service.install(TEST_SPACE_ID, storeSpec())
      service.updateSpec(appId, { system_prompt: 'Mine.' })
      const handler = vi.fn()
      service.onAppSpecUpgraded(handler)

      const outcome = service.upgradeSpec(appId, nextVersion())

      expect(handler).toHaveBeenCalledWith(appId, outcome)
      expect(outcome.kept).toEqual(['system_prompt'])
    })

    describe('adoptAuthorVersion', () => {
      it('switches a kept field to the author’s version, after which upgrades update it again', async () => {
        const appId = await service.install(TEST_SPACE_ID, storeSpec())
        service.updateSpec(appId, { system_prompt: 'Mine.', subscriptions: [DAILY_9] })
        service.upgradeSpec(appId, nextVersion())

        expect(service.adoptAuthorVersion(appId, ['system_prompt'])).toEqual(['system_prompt'])
        expect(automationSpec(appId).system_prompt).toBe('Summarize sales and flag anomalies.')
        expect(automationSpec(appId).subscriptions).toEqual([DAILY_9, WEEKLY])

        service.upgradeSpec(appId, nextVersion({ version: '1.4.0', system_prompt: 'Even better.' }))
        expect(automationSpec(appId).system_prompt).toBe('Even better.')
      })

      it('changes nothing for release fields or fields already equal to the author’s', async () => {
        const appId = await service.install(TEST_SPACE_ID, storeSpec())

        expect(service.adoptAuthorVersion(appId, ['version', 'description'])).toEqual([])
      })

      it('refuses when no author’s version is recorded', async () => {
        const appId = await service.install(TEST_SPACE_ID, createTestSpec({ name: 'local-dh' }))

        expect(() => service.adoptAuthorVersion(appId, ['system_prompt'])).toThrow()
      })
    })

    describe('recordAuthorSpec', () => {
      async function legacyInstall(): Promise<string> {
        const appId = await service.install(TEST_SPACE_ID, storeSpec())
        dbManager.getAppDatabase().prepare('UPDATE installed_apps SET author_spec_json = NULL WHERE id = ?').run(appId)
        return appId
      }

      it('records the installed version’s spec once and never replaces it', async () => {
        const appId = await legacyInstall()
        expect(service.listStoreInstallsWithoutAuthorSpec()).toEqual([appId])

        expect(service.recordAuthorSpec(appId, storeSpec())).toBe(true)
        expect(service.recordAuthorSpec(appId, storeSpec({ description: 'Changed' }))).toBe(false)

        expect(store.getAuthorSpec(appId)?.description).toBe('Daily sales')
        expect(service.listStoreInstallsWithoutAuthorSpec()).toEqual([])
      })

      it('refuses the spec of another version', async () => {
        const appId = await legacyInstall()

        expect(service.recordAuthorSpec(appId, nextVersion())).toBe(false)
        expect(store.getAuthorSpec(appId)).toBeNull()
      })

      it('does not list digital humans created locally or removed', async () => {
        await service.install(TEST_SPACE_ID, createTestSpec({ name: 'local-dh' }))
        const removed = await legacyInstall()
        await service.uninstall(removed)

        expect(service.listStoreInstallsWithoutAuthorSpec()).toEqual([])
      })
    })
  })

  // ===========================================================================
  // Skill identity (derived command names)
  // ===========================================================================

  describe('skill command names', () => {
    function skillSpec(name: string, extra?: Record<string, unknown>): AppSpec {
      return {
        spec_version: '1',
        name,
        version: '1.0.0',
        description: 'A test skill',
        type: 'skill',
        skill_content: `---\nname: ${name}\ndescription: A test skill\n---\nBody`,
        ...extra,
      } as unknown as AppSpec
    }

    it('installs a non-ASCII name under its derived identifier', async () => {
      const appId = await service.install(null, skillSpec('AI写作'))

      const app = service.getApp(appId)!
      expect(app.specId).toBe('ai-xie-zuo')
      expect(app.spec.name).toBe('ai-xie-zuo')
      expect(app.spec.display_name).toBe('AI写作')
    })

    it('separates two authored names that derive the same identifier', async () => {
      const first = await service.install(null, skillSpec('AI写作'))
      const second = await service.install(null, skillSpec('Ai 写作'))

      expect(first).not.toBe(second)
      expect(service.getApp(first)!.specId).toBe('ai-xie-zuo')
      expect(service.getApp(second)!.specId).toBe('ai-xie-zuo-2')
    })

    it('reuses identical content without replacing metadata on repeated installation', async () => {
      const first = await service.install(null, skillSpec('AI写作'))
      const second = await service.install(null, skillSpec('AI写作', { description: 'Updated' }))

      expect(second).toBe(first)
      expect(service.listApps({ spaceId: null, type: 'skill' })).toHaveLength(1)
      expect(service.getApp(first)!.spec.description).toBe('A test skill')
    })

    it('keeps an ASCII name as its own identifier', async () => {
      const appId = await service.install(null, skillSpec('code-commit'))

      const app = service.getApp(appId)!
      expect(app.specId).toBe('code-commit')
      expect(app.spec.display_name).toBeUndefined()
    })

    it('moves the skill directory when the command name changes', async () => {
      const appId = await service.install(TEST_SPACE_ID, skillSpec('AI写作'))
      const skillsDir = join(spacePaths[TEST_SPACE_ID], '.agents', 'skills')
      expect(existsSync(join(skillsDir, 'ai-xie-zuo'))).toBe(true)

      service.updateSpec(appId, { name: 'my-writer' })

      expect(existsSync(join(skillsDir, 'my-writer', 'SKILL.md'))).toBe(true)
      expect(existsSync(join(skillsDir, 'ai-xie-zuo'))).toBe(false)
      expect(service.getApp(appId)!.specId).toBe('my-writer')
    })

    it('rewrites the SKILL.md frontmatter when an author-named skill is renamed', async () => {
      const appId = await service.install(TEST_SPACE_ID, skillSpec('code-review'))
      const skillsDir = join(spacePaths[TEST_SPACE_ID], '.agents', 'skills')

      service.updateSpec(appId, { name: 'code-audit' })

      // The SDK reads the slash command from the frontmatter, so a rename that
      // only moved the directory would leave the old command answering.
      const written = readFileSync(join(skillsDir, 'code-audit', 'SKILL.md'), 'utf-8')
      expect(written).toContain('name: code-audit')
      expect(written).not.toContain('name: code-review')
      expect(existsSync(join(skillsDir, 'code-review'))).toBe(false)
    })

    it('refuses a rename onto a name already taken in the same scope', async () => {
      const appId = await service.install(TEST_SPACE_ID, skillSpec('code-review'))
      await service.install(TEST_SPACE_ID, skillSpec('code-audit'))
      const skillsDir = join(spacePaths[TEST_SPACE_ID], '.agents', 'skills')

      expect(() => service.updateSpec(appId, { name: 'code-audit' })).toThrow(AppAlreadyInstalledError)

      // Neither record moved: the occupant keeps its files, the renamer keeps its name.
      expect(existsSync(join(skillsDir, 'code-review', 'SKILL.md'))).toBe(true)
      expect(existsSync(join(skillsDir, 'code-audit', 'SKILL.md'))).toBe(true)
      expect(service.getApp(appId)!.specId).toBe('code-review')
    })

    it('does not treat a same-named app of another type as the same skill', async () => {
      // An automation occupying the derived identifier, and presenting the same
      // authored name — the one shape that could pass an identity check based on
      // display text alone.
      const automationId = await service.install(
        TEST_SPACE_ID,
        createTestSpec({ name: 'ai-xie-zuo', display_name: 'AI写作' } as Partial<AppSpec>)
      )

      const skillId = await service.install(TEST_SPACE_ID, skillSpec('AI写作'))

      expect(service.getApp(skillId)!.specId).toBe('ai-xie-zuo-2')
      expect(service.getApp(automationId)!.spec.type).toBe('automation')
    })

    it('leaves the directory in place when only the display name changes', async () => {
      const appId = await service.install(TEST_SPACE_ID, skillSpec('AI写作'))
      const skillsDir = join(spacePaths[TEST_SPACE_ID], '.agents', 'skills')

      service.updateSpec(appId, { display_name: '写作助手' })

      expect(existsSync(join(skillsDir, 'ai-xie-zuo', 'SKILL.md'))).toBe(true)
      expect(service.getApp(appId)!.spec.display_name).toBe('写作助手')
    })
  })

})
