import { expect, it, vi } from 'vitest'

vi.mock('electron', () => { throw new Error('A database worker cannot import Electron') })
vi.mock('../../../../src/main/foundation/config.service', () => { throw new Error('The parent owns configuration') })

it('runs isolated migrations and refuses a downgrade without desktop configuration', async () => {
  const { createDatabaseManager, SchemaAheadError } = await import('../../../../src/main/platform/store/node')
  const store = createDatabaseManager(':memory:')
  try {
    const db = store.getAppDatabase()
    const first = { version: 1, description: 'Create fixture', up() { db.exec('CREATE TABLE item (value INTEGER)') } }
    const second = { version: 2, description: 'Seed fixture', up() { db.exec('INSERT INTO item VALUES (42)') } }
    store.runMigrations(db, 'worker', [first, second])
    expect(() => store.runMigrations(db, 'worker', [first])).toThrow(SchemaAheadError)
    expect(db.prepare('SELECT value FROM item').pluck().get()).toBe(42)
  } finally { store.closeAll() }
})
