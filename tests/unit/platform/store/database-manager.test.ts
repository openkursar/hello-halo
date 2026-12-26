/**
 * Unit tests for platform/store -- DatabaseManager
 *
 * Tests core database management functionality including:
 * - Connection management (open, close, reopen)
 * - Migration system (idempotency, ordering, namespacing)
 * - Transaction helpers
 * - Error handling and edge cases
 *
 * WAL needs a file-backed database; other cases run in memory.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { join } from 'node:path'
import { createDatabaseManager } from '../../../../src/main/platform/store/database-manager'
import type { DatabaseManager, Migration } from '../../../../src/main/platform/store/types'
import { SchedulerStore } from '../../../../src/main/platform/scheduler/store'
import { MIGRATION_NAMESPACE as managerNamespace, migrations as managerMigrations } from '../../../../src/main/apps/manager/migrations'
import { MIGRATION_NAMESPACE as runtimeNamespace, migrations as runtimeMigrations } from '../../../../src/main/apps/runtime/migrations'

describe('DatabaseManager', () => {
  let manager: DatabaseManager

  beforeEach(() => {
    manager = createDatabaseManager(':memory:')
  })

  afterEach(() => {
    manager.closeAll()
  })

  // ===========================================================================
  // Connection Management
  // ===========================================================================

  describe('getAppDatabase', () => {
    it('should return a valid database instance', () => {
      const db = manager.getAppDatabase()
      expect(db).toBeDefined()
      // Verify we can execute queries
      const result = db.prepare('SELECT 1 as value').get() as { value: number }
      expect(result.value).toBe(1)
    })

    it('should return the same instance on repeated calls', () => {
      const db1 = manager.getAppDatabase()
      const db2 = manager.getAppDatabase()
      expect(db1).toBe(db2)
    })

    it('enables WAL and persists data when the database is closed and reopened', () => {
      manager = createDatabaseManager(join(globalThis.__HALO_TEST_DIR__, 'halo.db'))
      const db = manager.getAppDatabase()
      expect(db.pragma('journal_mode', { simple: true })).toBe('wal')
      db.exec("CREATE TABLE notes (body TEXT); INSERT INTO notes VALUES ('saved')")

      manager.closeAll()
      const reopened = manager.getAppDatabase()
      expect(reopened.pragma('journal_mode', { simple: true })).toBe('wal')
      expect(reopened.prepare('SELECT body FROM notes').all()).toEqual([{ body: 'saved' }])
    })

    it('should enable foreign keys', () => {
      const db = manager.getAppDatabase()
      const result = db.pragma('foreign_keys') as Array<{ foreign_keys: number }>
      expect(result[0].foreign_keys).toBe(1)
    })
  })

  describe('getSpaceDatabase', () => {
    it('should throw not-implemented error in V1', () => {
      expect(() => manager.getSpaceDatabase('/some/space/path')).toThrow(
        'Space-level databases are not implemented in V1'
      )
    })
  })

  describe('closeAll', () => {
    it('should close all open connections', () => {
      const db = manager.getAppDatabase()
      // Verify database works before close
      db.prepare('SELECT 1').get()

      manager.closeAll()

      // After closeAll, getting the database should create a new connection
      const db2 = manager.getAppDatabase()
      expect(db2).not.toBe(db)
      // New connection should work
      const result = db2.prepare('SELECT 1 as value').get() as { value: number }
      expect(result.value).toBe(1)
    })

    it('should be safe to call multiple times', () => {
      const db = manager.getAppDatabase()
      manager.closeAll()
      expect(db.open).toBe(false)
      manager.closeAll()
      const reopened = manager.getAppDatabase()
      expect(reopened.open).toBe(true)
      expect(reopened).not.toBe(db)
    })
  })

  // ===========================================================================
  // Migration System
  // ===========================================================================

  describe('runMigrations', () => {
    const basicMigrations: Migration[] = [
      {
        version: 1,
        description: 'Create users table',
        up(db) {
          db.exec(`
            CREATE TABLE users (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              name TEXT NOT NULL,
              email TEXT UNIQUE
            )
          `)
        }
      },
      {
        version: 2,
        description: 'Add created_at column to users',
        up(db) {
          db.exec('ALTER TABLE users ADD COLUMN created_at INTEGER')
        }
      }
    ]

    it('should run all migrations from scratch', () => {
      const db = manager.getAppDatabase()
      manager.runMigrations(db, 'test', basicMigrations)

      // Verify tables were created
      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
        .all() as Array<{ name: string }>
      const tableNames = tables.map(t => t.name)
      expect(tableNames).toContain('users')
      expect(tableNames).toContain('_migrations')

      // Verify columns
      const columns = db.prepare('PRAGMA table_info(users)').all() as Array<{ name: string }>
      const colNames = columns.map(c => c.name)
      expect(colNames).toContain('id')
      expect(colNames).toContain('name')
      expect(colNames).toContain('email')
      expect(colNames).toContain('created_at')
    })

    it('should record the final version in _migrations', () => {
      const db = manager.getAppDatabase()
      manager.runMigrations(db, 'test', basicMigrations)

      const row = db
        .prepare('SELECT version, applied_at FROM _migrations WHERE namespace = ?')
        .get('test') as { version: number; applied_at: number }
      expect(row.version).toBe(2)
      expect(row.applied_at).toBeGreaterThan(0)
    })

    it('should be idempotent -- running twice has no effect', () => {
      const db = manager.getAppDatabase()

      // Run migrations twice
      manager.runMigrations(db, 'test', basicMigrations)
      manager.runMigrations(db, 'test', basicMigrations)

      // Should still be at version 2
      const row = db
        .prepare('SELECT version FROM _migrations WHERE namespace = ?')
        .get('test') as { version: number }
      expect(row.version).toBe(2)

      // Data should not be duplicated or corrupted
      const result = db.prepare('SELECT count(*) as count FROM sqlite_master WHERE name = ?').get('users') as { count: number }
      expect(result.count).toBe(1)
    })

    it('should only run unapplied migrations', () => {
      const db = manager.getAppDatabase()

      // Run only version 1
      manager.runMigrations(db, 'test', [basicMigrations[0]])

      // Verify only version 1 was applied
      const row1 = db
        .prepare('SELECT version FROM _migrations WHERE namespace = ?')
        .get('test') as { version: number }
      expect(row1.version).toBe(1)

      // Verify users table exists but without created_at
      const columns1 = db.prepare('PRAGMA table_info(users)').all() as Array<{ name: string }>
      expect(columns1.map(c => c.name)).not.toContain('created_at')

      // Now run all migrations -- only version 2 should execute
      manager.runMigrations(db, 'test', basicMigrations)

      const row2 = db
        .prepare('SELECT version FROM _migrations WHERE namespace = ?')
        .get('test') as { version: number }
      expect(row2.version).toBe(2)

      // Now created_at should exist
      const columns2 = db.prepare('PRAGMA table_info(users)').all() as Array<{ name: string }>
      expect(columns2.map(c => c.name)).toContain('created_at')
    })

    it('should handle migrations passed in any order', () => {
      const db = manager.getAppDatabase()

      // Pass migrations in reverse order
      const reversed = [...basicMigrations].reverse()
      manager.runMigrations(db, 'test', reversed)

      // Should still work correctly
      const row = db
        .prepare('SELECT version FROM _migrations WHERE namespace = ?')
        .get('test') as { version: number }
      expect(row.version).toBe(2)
    })

    it('should support multiple independent namespaces', () => {
      const db = manager.getAppDatabase()

      const schedulerMigrations: Migration[] = [
        {
          version: 1,
          description: 'Create scheduler_jobs table',
          up(db) {
            db.exec(`
              CREATE TABLE scheduler_jobs (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL
              )
            `)
          }
        }
      ]

      const appManagerMigrations: Migration[] = [
        {
          version: 1,
          description: 'Create installed_apps table',
          up(db) {
            db.exec(`
              CREATE TABLE installed_apps (
                id TEXT PRIMARY KEY,
                spec_id TEXT NOT NULL
              )
            `)
          }
        },
        {
          version: 2,
          description: 'Add status column',
          up(db) {
            db.exec("ALTER TABLE installed_apps ADD COLUMN status TEXT DEFAULT 'active'")
          }
        }
      ]

      // Run both sets of migrations
      manager.runMigrations(db, 'scheduler', schedulerMigrations)
      manager.runMigrations(db, 'app_manager', appManagerMigrations)

      // Each namespace should have its own version
      const schedRow = db
        .prepare('SELECT version FROM _migrations WHERE namespace = ?')
        .get('scheduler') as { version: number }
      expect(schedRow.version).toBe(1)

      const appRow = db
        .prepare('SELECT version FROM _migrations WHERE namespace = ?')
        .get('app_manager') as { version: number }
      expect(appRow.version).toBe(2)

      // Both tables should exist
      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table'")
        .all() as Array<{ name: string }>
      const tableNames = tables.map(t => t.name)
      expect(tableNames).toContain('scheduler_jobs')
      expect(tableNames).toContain('installed_apps')
    })

    it('should rollback all migrations on failure', () => {
      const db = manager.getAppDatabase()

      const failingMigrations: Migration[] = [
        {
          version: 1,
          description: 'Create table',
          up(db) {
            db.exec('CREATE TABLE rollback_test (id INTEGER PRIMARY KEY)')
          }
        },
        {
          version: 2,
          description: 'This one fails',
          up(_db) {
            throw new Error('Intentional test failure')
          }
        }
      ]

      manager.runMigrations(db, 'existing', basicMigrations)
      db.prepare('INSERT INTO users (name) VALUES (?)').run('Retained')
      expect(() => manager.runMigrations(db, 'failing', failingMigrations)).toThrow(
        'Intentional test failure'
      )

      // Table should not exist (transaction rolled back)
      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='rollback_test'")
        .all() as Array<{ name: string }>
      expect(tables).toHaveLength(0)

      expect(db.prepare('SELECT namespace, version FROM _migrations').all()).toEqual([
        { namespace: 'existing', version: 2 },
      ])
      expect(db.prepare('SELECT name FROM users').all()).toEqual([{ name: 'Retained' }])
    })

    it('should do nothing for empty migrations array', () => {
      const db = manager.getAppDatabase()
      manager.runMigrations(db, 'existing', basicMigrations)
      manager.runMigrations(db, 'empty', [])
      expect(db.prepare('SELECT namespace, version FROM _migrations').all()).toEqual([
        { namespace: 'existing', version: 2 },
      ])
    })

    it('should reject invalid namespace', () => {
      const db = manager.getAppDatabase()
      expect(() => manager.runMigrations(db, '', basicMigrations)).toThrow(
        'namespace must be a non-empty string'
      )
    })

    it('should reject duplicate versions in the same namespace', () => {
      const db = manager.getAppDatabase()
      const dupes: Migration[] = [
        { version: 1, description: 'First', up() {} },
        { version: 1, description: 'Duplicate', up() {} }
      ]
      expect(() => manager.runMigrations(db, 'dupes', dupes)).toThrow(
        'Duplicate migration version 1'
      )
    })

    it('should reject non-positive version numbers', () => {
      const db = manager.getAppDatabase()
      expect(() =>
        manager.runMigrations(db, 'bad', [
          { version: 0, description: 'Zero version', up() {} }
        ])
      ).toThrow('Invalid migration version 0')

      expect(() =>
        manager.runMigrations(db, 'bad', [
          { version: -1, description: 'Negative version', up() {} }
        ])
      ).toThrow('Invalid migration version -1')
    })

    it('should handle adding new migrations to an existing namespace', () => {
      const db = manager.getAppDatabase()

      // Version 1 already applied
      manager.runMigrations(db, 'incremental', [
        {
          version: 1,
          description: 'Initial',
          up(db) {
            db.exec('CREATE TABLE inc_test (id INTEGER PRIMARY KEY)')
          }
        }
      ])

      // Later, version 2 and 3 are added
      manager.runMigrations(db, 'incremental', [
        { version: 1, description: 'Initial', up(db) { db.exec('CREATE TABLE inc_test (id INTEGER PRIMARY KEY)') } },
        { version: 2, description: 'Add name', up(db) { db.exec('ALTER TABLE inc_test ADD COLUMN name TEXT') } },
        { version: 3, description: 'Add email', up(db) { db.exec('ALTER TABLE inc_test ADD COLUMN email TEXT') } }
      ])

      const row = db
        .prepare('SELECT version FROM _migrations WHERE namespace = ?')
        .get('incremental') as { version: number }
      expect(row.version).toBe(3)

      const columns = db.prepare('PRAGMA table_info(inc_test)').all() as Array<{ name: string }>
      const colNames = columns.map(c => c.name)
      expect(colNames).toContain('name')
      expect(colNames).toContain('email')
    })
  })

  // ===========================================================================
  // Transaction Helper
  // ===========================================================================

  describe('transaction', () => {
    it('should commit on success', () => {
      const db = manager.getAppDatabase()
      db.exec('CREATE TABLE tx_test (id INTEGER PRIMARY KEY, value TEXT)')

      manager.transaction(db, () => {
        db.prepare('INSERT INTO tx_test (value) VALUES (?)').run('hello')
        db.prepare('INSERT INTO tx_test (value) VALUES (?)').run('world')
      })

      const rows = db.prepare('SELECT * FROM tx_test').all() as Array<{ value: string }>
      expect(rows).toHaveLength(2)
      expect(rows.map(r => r.value)).toEqual(['hello', 'world'])
    })

    it('should rollback on error', () => {
      const db = manager.getAppDatabase()
      db.exec('CREATE TABLE tx_test2 (id INTEGER PRIMARY KEY, value TEXT)')

      expect(() =>
        manager.transaction(db, () => {
          db.prepare('INSERT INTO tx_test2 (value) VALUES (?)').run('will be rolled back')
          throw new Error('Rollback test')
        })
      ).toThrow('Rollback test')

      const rows = db.prepare('SELECT * FROM tx_test2').all()
      expect(rows).toHaveLength(0)
    })

    it('should return the value from the function', () => {
      const db = manager.getAppDatabase()

      const result = manager.transaction(db, () => {
        return 42
      })

      expect(result).toBe(42)
    })
  })

  // ===========================================================================
  // Data Integrity
  // ===========================================================================

  describe('data integrity', () => {
    it('should persist data across getAppDatabase calls', () => {
      const db1 = manager.getAppDatabase()
      db1.exec('CREATE TABLE persist_test (id INTEGER PRIMARY KEY, val TEXT)')
      db1.prepare('INSERT INTO persist_test (val) VALUES (?)').run('test')

      const db2 = manager.getAppDatabase()
      const row = db2.prepare('SELECT val FROM persist_test').get() as { val: string }
      expect(row.val).toBe('test')
    })

    it('should support foreign key constraints', () => {
      const db = manager.getAppDatabase()

      db.exec(`
        CREATE TABLE parents (id INTEGER PRIMARY KEY);
        CREATE TABLE children (
          id INTEGER PRIMARY KEY,
          parent_id INTEGER NOT NULL,
          FOREIGN KEY (parent_id) REFERENCES parents(id) ON DELETE CASCADE
        );
      `)

      db.prepare('INSERT INTO parents (id) VALUES (1)').run()
      db.prepare('INSERT INTO children (parent_id) VALUES (1)').run()

      // Should fail: referencing non-existent parent
      expect(() =>
        db.prepare('INSERT INTO children (parent_id) VALUES (999)').run()
      ).toThrow(expect.objectContaining({ code: 'SQLITE_CONSTRAINT_FOREIGNKEY' }))
      expect(db.prepare('SELECT parent_id FROM children').all()).toEqual([{ parent_id: 1 }])
    })
  })

  // ===========================================================================
  // Realistic Multi-Module Scenario
  // ===========================================================================

  it('keeps automation history when a scheduler job and its log are deleted', () => {
    const db = manager.getAppDatabase()
    const scheduler = new SchedulerStore(manager)
    manager.runMigrations(db, managerNamespace, managerMigrations)
    manager.runMigrations(db, runtimeNamespace, runtimeMigrations)
    expect(db.prepare('SELECT namespace, version FROM _migrations ORDER BY namespace').all()).toEqual([
      { namespace: 'app_manager', version: managerMigrations.at(-1)!.version },
      { namespace: 'app_runtime', version: runtimeMigrations.at(-1)!.version },
      { namespace: 'scheduler', version: 2 },
    ])

    manager.transaction(db, () => {
      db.prepare(`INSERT INTO installed_apps (id, spec_id, space_id, spec_json, installed_at)
        VALUES (?, ?, ?, ?, ?)`).run('app-1', 'price-checker', 'space-1', '{"type":"automation"}', 1000)
      scheduler.insertJob({
        id: 'job-1', name: 'Price checker', schedule: { kind: 'every', every: '30m' },
        enabled: true, anchorMs: 1000, nextRunAtMs: 1801000, consecutiveErrors: 0,
        metadata: { appId: 'app-1' }, status: 'idle', createdAt: 1000, updatedAt: 1000,
      })
      scheduler.insertRunLog({ jobId: 'job-1', startedAt: 1801000, finishedAt: 1802000, durationMs: 1000, outcome: 'useful' })
      db.prepare(`INSERT INTO automation_runs (run_id, app_id, session_key, status, trigger_type, started_at)
        VALUES (?, ?, ?, ?, ?, ?)`).run('run-1', 'app-1', 'session', 'ok', 'schedule', 1801000)
    })
    expect(scheduler.getJob('job-1')).toMatchObject({ name: 'Price checker', metadata: { appId: 'app-1' } })
    expect(scheduler.getRunLog('job-1')).toMatchObject([{ outcome: 'useful', durationMs: 1000 }])

    expect(scheduler.deleteJob('job-1')).toBe(true)
    expect(scheduler.getJob('job-1')).toBeNull()
    expect(db.prepare('SELECT * FROM scheduler_run_log').all()).toEqual([])
    expect(db.prepare('SELECT spec_id FROM installed_apps WHERE id = ?').get('app-1')).toEqual({ spec_id: 'price-checker' })
    expect(db.prepare('SELECT run_id, app_id FROM automation_runs').all()).toEqual([{ run_id: 'run-1', app_id: 'app-1' }])
    expect(db.pragma('foreign_key_check')).toEqual([])
  })
})
