import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import type { PathLike, RmOptions } from 'node:fs'
import { dirname, join } from 'node:path'
import { createDatabaseManager } from '../../../../src/main/platform/store/database-manager'
import { AppManagerStore } from '../../../../src/main/apps/manager/store'
import { createManagedToolSkillLifecycle, isSharedToolSkill } from '../../../../src/main/apps/manager/managed-tool-skill'
import { createAppManagerService } from '../../../../src/main/apps/manager/service'
import { MIGRATION_NAMESPACE, migrations } from '../../../../src/main/apps/manager/migrations'
import { discoverPersonalSkills, readSkillPackage, writeSkillPackage } from '../../../../src/main/services/skills'
import { createSkillLibrary, subscribeToolSkillSync } from '../../../../src/main/apps/skills'
import { Emitter } from '../../../../src/main/platform/event'

vi.mock('node:os', async importOriginal => ({
  ...await importOriginal<typeof import('node:os')>(), homedir: () => globalThis.__HALO_TEST_DIR__,
}))

/** Halo quitting between writing a mark and renaming it into place: the temporary file stays where it was written. */
const markReads = vi.hoisted(() => vi.fn())
const crash = vi.hoisted(() => ({ nextMark: false, left: new Set<string>() }))
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return {
    ...fs,
    readFileSync: new Proxy(fs.readFileSync, { apply(target, receiver, args) {
      if (String(args[0]).endsWith('.halo-tool-skill.json')) markReads()
      return Reflect.apply(target, receiver, args)
    } }),
    renameSync: (from: PathLike, to: PathLike) => {
      if (crash.nextMark && String(to).endsWith('.halo-tool-skill.json')) {
        crash.nextMark = false
        crash.left.add(String(from))
        throw new Error('Halo quit while writing the mark')
      }
      return fs.renameSync(from, to)
    },
    rmSync: (path: PathLike, options?: RmOptions) => crash.left.has(String(path)) ? undefined : fs.rmSync(path, options),
  }
})

const input = { toolId: 'npm.example', installId: 'a1b2c3', name: 'cli-example', description: 'Example CLI', body: 'Original instructions' }
const toolOwner = { kind: 'cli-tool', id: input.toolId, name: input.toolId } as const
const personOwner = { kind: 'digital-human', id: input.toolId, name: 'Person with the same ID' } as const
const content = (body: string) => `---\nname: "cli-example"\ndescription: "Example CLI"\n---\n\n${body}`

let database: ReturnType<typeof createDatabaseManager>
let store: AppManagerStore
let manager: ReturnType<typeof createAppManagerService>
let file: string
let root: string
let dbPath: string
const trash = vi.fn(async (path: string) => { renameSync(path, join(root, 'trash', String(trash.mock.calls.length))) })

function open() {
  database = createDatabaseManager(dbPath)
  const db = database.getAppDatabase()
  database.runMigrations(db, MIGRATION_NAMESPACE, migrations)
  store = new AppManagerStore(db)
  manager = createAppManagerService({ store, getSpacePath: () => null, getAppDataPath: () => null,
    getGlobalAppDir: () => join(root, 'halo'), trashItem: trash,
  })
}

beforeEach(() => {
  root = globalThis.__HALO_TEST_DIR__
  dbPath = join(root, 'database')
  file = join(root, '.agents', 'skills', input.name, 'SKILL.md')
  trash.mockClear()
  mkdirSync(join(root, 'trash'), { recursive: true })
  open()
})

afterEach(() => {
  vi.restoreAllMocks()
  database.closeAll()
})

function currentRecord() {
  return manager.listSkillRecords(null)[0]
}

function restart() {
  database.closeAll()
  open()
}

function put(path: string, bytes: string) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, bytes)
}

describe('managed CLI skill lifecycle', () => {
  it('shows the tool\'s own name, also for a skill written before tools named theirs', async () => {
    await manager.reconcileManagedToolSkill(input)
    expect(currentRecord().spec.display_name).toBeUndefined()
    await manager.reconcileManagedToolSkill({ ...input, displayName: 'Example Tool' })
    expect(currentRecord().spec.display_name).toBe('Example Tool')
    expect(currentRecord().userOverrides.skill?.owners).toEqual([{ ...toolOwner, name: 'Example Tool' }])
    expect(readFileSync(file, 'utf8')).toBe(content('Original instructions'))
    await manager.removeManagedToolSkill(input.toolId)
    await manager.reconcileManagedToolSkill({ ...input, displayName: 'Example Tool' })
    expect(currentRecord().spec.display_name).toBe('Example Tool')
    expect(currentRecord().userOverrides.skill?.owners).toEqual([{ ...toolOwner, name: 'Example Tool' }])
  })

  it('takes the shared folder back after an older Halo on the same data folder gave it up, leaving one copy', async () => {
    const legacy = join(root, '.agents', 'skills', 'cli-example-a1b2c3', 'SKILL.md')
    await manager.reconcileManagedToolSkill({ ...input, name: 'cli-example-a1b2c3' })
    expect(await manager.reconcileManagedToolSkill(input)).toBe(file)
    expect(existsSync(legacy)).toBe(false)
    // An older Halo, which does not know the mark, gives the shared folder up without touching it and writes its own again.
    const shared = currentRecord()
    store.updateSkillRecord({ ...shared, userOverrides: { skill: { ...shared.userOverrides.skill!, customized: true, owners: [] } } })
    await manager.reconcileManagedToolSkill({ ...input, name: 'cli-example-a1b2c3' })
    expect(existsSync(legacy)).toBe(true)

    expect(await manager.reconcileManagedToolSkill(input)).toBe(file)
    expect(existsSync(legacy)).toBe(false)
    expect(manager.listSkillRecords(null).map(record => record.spec.name)).toEqual([input.name])
    expect(currentRecord().userOverrides.skill).toMatchObject({ customized: false, owners: [toolOwner] })
    expect(readdirSync(join(root, '.agents', 'skills')).filter(name => !name.startsWith('.'))).toEqual([input.name])
  })

  it('keeps a paused skill paused when edits give ownership back to the user', async () => {
    await manager.reconcileManagedToolSkill(input)
    manager.pause(currentRecord().id)
    put(join(dirname(file), 'notes.md'), 'My notes')
    expect(await manager.reconcileManagedToolSkill(input)).toBeNull()
    expect(currentRecord()).toMatchObject({ status: 'paused', userOverrides: { skill: { owners: [], customized: true } } })
    expect(readFileSync(join(dirname(file), 'notes.md'), 'utf8')).toBe('My notes')
  })

  it('does not take back a folder the user edited', async () => {
    await manager.reconcileManagedToolSkill(input)
    writeFileSync(file, content('Edited by the user'))
    expect(await manager.reconcileManagedToolSkill({ ...input, body: 'Newer guide' })).toBeNull()
    expect(await manager.reconcileManagedToolSkill({ ...input, body: 'Even newer guide' })).toBeNull()
    expect(readFileSync(file, 'utf8')).toBe(content('Edited by the user'))
  })

  it('keeps its mark out of the skill: the library neither shows nor exports it, and a whole-package rewrite makes the folder the user\'s', async () => {
    await manager.reconcileManagedToolSkill(input)
    const pkg = readSkillPackage(file)
    expect(pkg.entries.map(entry => entry.path)).toEqual(['SKILL.md'])
    expect(Object.keys(pkg.files)).toEqual(['SKILL.md'])
    writeSkillPackage(file, { ...pkg.files, 'notes.md': 'my notes' }, pkg.assets, pkg.revision)
    expect(existsSync(join(dirname(file), '.halo-tool-skill.json'))).toBe(false)
    expect(await manager.reconcileManagedToolSkill({ ...input, body: 'Newer guide' })).toBeNull()
    expect(readFileSync(join(dirname(file), 'notes.md'), 'utf8')).toBe('my notes')
    expect(readFileSync(file, 'utf8')).toBe(content('Original instructions'))
  })

  it.each(['install', 'replace'])('counts the mark before a package %s and permits a smaller retry after restart', async action => {
    const replacing = action === 'replace'
    if (replacing) await manager.reconcileManagedToolSkill(input)
    const before = currentRecord()?.userOverrides.skill
    const attachments = Array.from({ length: 1999 }, (_, i) => ({ path: `${i}.txt`, bytes: Buffer.from('x') }))
    await expect(manager.reconcileManagedToolSkill({ ...input, attachments })).rejects.toThrow('2000 entries')
    expect(currentRecord()?.userOverrides.skill).toEqual(before)
    expect(existsSync(file)).toBe(replacing)
    if (replacing) expect(readFileSync(file, 'utf8')).toBe(content(input.body))
    expect(trash).not.toHaveBeenCalled()
    restart()
    expect(await manager.reconcileManagedToolSkill({ ...input, attachments: attachments.slice(0, 1) })).toBe(file)
    expect(currentRecord().status).toBe('active')
    expect(readFileSync(join(dirname(file), '0.txt'), 'utf8')).toBe('x')
  })

  it('can shrink a full mark even if the transitional digest would not fit', async () => {
    const lifecycle = () => createManagedToolSkillLifecycle(store, trash, 'A')
    const base = join(root, ...Array(5).fill('x'.repeat(160)), 'tools', input.toolId, 'bin')
    const paths = Array.from({ length: 32 }, (_, i) => join(base, `cmd${String(i).padStart(2, '0')}`))
    const mark = join(dirname(file), '.halo-tool-skill.json')
    await lifecycle().reconcileManagedToolSkill({ ...input, body: 'original', dependsOn: paths })
    const extra = Math.floor((65536 - statSync(mark).size - 8) / 64)
    const dependsOn = paths.map(path => path + 'a'.repeat(extra))
    for (const path of dependsOn) put(path, 'command')
    await lifecycle().reconcileManagedToolSkill({ ...input, body: 'middle', dependsOn })
    expect(65536 - statSync(mark).size).toBeLessThan(72)
    restart()
    expect(await lifecycle().reconcileManagedToolSkill({ ...input, body: 'small', dependsOn: dependsOn.slice(0, 1) })).toBe(file)
    expect(readFileSync(file, 'utf8')).toBe(content('small'))
    expect(isSharedToolSkill(file)).toBe(true)
  })

  it('shrinks instructions when only the completed package fits the byte limit', async () => {
    const attachments = [{ path: 'data.txt', bytes: Buffer.alloc(32 * 1024 * 1024 - 540, 120) }]
    const lifecycle = () => createManagedToolSkillLifecycle(store, trash, 'A')
    await lifecycle().reconcileManagedToolSkill({ ...input, body: 'x'.repeat(80), attachments })
    restart()
    expect(await lifecycle().reconcileManagedToolSkill({ ...input, body: 'x', attachments })).toBe(file)
    expect(readFileSync(file, 'utf8')).toBe(content('x'))
    expect(statSync(join(dirname(file), 'data.txt')).size).toBe(attachments[0].bytes.length)
    expect(isSharedToolSkill(file)).toBe(true)
  }, 30000)

  it('rejects an oversized final mark without changing the guide or ownership and permits retry', async () => {
    const attachments = [{ path: 'data.txt', bytes: Buffer.alloc(32 * 1024 * 1024 - 10000, 120) }]
    const paths = Array.from({ length: 32 }, (_, i) => join(root, 'x'.repeat(165), `cmd${i}`))
    for (const path of paths) put(path, 'command')
    const first = { ...input, attachments, dependsOn: paths.slice(0, 1) }
    await manager.reconcileManagedToolSkill(first)
    const mark = join(dirname(file), '.halo-tool-skill.json')
    const original = readFileSync(mark, 'utf8')
    const prior = currentRecord().userOverrides.skill
    await expect(manager.reconcileManagedToolSkill({ ...first, body: 'New', dependsOn: paths })).rejects.toThrow(/limit|32 MiB/)
    expect.soft(readFileSync(file, 'utf8')).toBe(content(input.body))
    expect.soft(readFileSync(mark, 'utf8')).toBe(original)
    expect.soft(currentRecord().userOverrides.skill).toEqual(prior)
    expect.soft(isSharedToolSkill(file)).toBe(true)
    restart()
    expect(await manager.reconcileManagedToolSkill({ ...first, body: 'Retry' })).toBe(file)
    expect(readFileSync(file, 'utf8')).toBe(content('Retry'))
  }, 30000)

  it('leaves attachments in place when a normal guide changes', async () => {
    const attachments = [{ path: 'notes.md', bytes: Buffer.from('unchanged') }]
    await manager.reconcileManagedToolSkill({ ...input, attachments })
    const notes = join(dirname(file), 'notes.md')
    const before = lstatSync(notes, { bigint: true })
    await manager.reconcileManagedToolSkill({ ...input, body: 'Updated', attachments })
    const after = lstatSync(notes, { bigint: true })
    expect([after.ino, after.mtimeNs]).toEqual([before.ino, before.mtimeNs])
    expect(readFileSync(file, 'utf8')).toBe(content('Updated'))
    expect(trash).not.toHaveBeenCalled()
  })

  it('moves the previous folder to the trash when files beside SKILL.md change', async () => {
    await manager.reconcileManagedToolSkill({ ...input, attachments: [{ path: 'notes.md', bytes: Buffer.from('first') }] })
    await manager.reconcileManagedToolSkill({ ...input, attachments: [{ path: 'notes.md', bytes: Buffer.from('second') }] })
    expect(readFileSync(join(dirname(file), 'notes.md'), 'utf8')).toBe('second')
    expect(trash).toHaveBeenCalledOnce()
    expect(readFileSync(join(root, 'trash', '1', 'notes.md'), 'utf8')).toBe('first')
    expect(currentRecord().userOverrides.skill).toMatchObject({ owners: [toolOwner] })
    expect(await manager.reconcileManagedToolSkill({ ...input, attachments: [{ path: 'notes.md', bytes: Buffer.from('second') }] })).toBe(file)
  })

  it('reads no skill records for the stale check on a computer without tool skills', () => {
    const scan = vi.spyOn(store, 'listSkillRecords')
    expect(manager.listStaleToolSkills()).toEqual([])
    expect(scan).not.toHaveBeenCalled()
  })

  it('lists managed folders without scanning the skill table on every restricted turn', async () => {
    const scan = vi.spyOn(store, 'listSkillRecords')
    expect(manager.listManagedToolSkillFolders()).toEqual([])
    expect(manager.listManagedToolSkillFolders()).toEqual([])
    expect(scan).toHaveBeenCalledTimes(1)

    await manager.reconcileManagedToolSkill(input)
    scan.mockClear()
    expect(manager.listManagedToolSkillFolders()).toContain(dirname(file))
    expect(manager.listManagedToolSkillFolders(toolId => toolId !== input.toolId)).toEqual([])
    expect(scan).not.toHaveBeenCalled()

    await manager.removeManagedToolSkill(input.toolId)
    expect(manager.listManagedToolSkillFolders()).toEqual([])
    restart()
    await manager.reconcileManagedToolSkill(input)
    expect(manager.listManagedToolSkillFolders()).toContain(dirname(file))
  })

  it('installs globally, keeps the same file on no-op, updates in place, lifts a pause set on the skill alone, and trashes untouched files on removal', async () => {
    await manager.reconcileManagedToolSkill(input)
    const record = currentRecord()
    expect(record.userOverrides.skill?.owners).toEqual([toolOwner])
    expect(record.userOverrides.skill?.filePath).toBe(file)
    expect(manager.listManagedToolSkillIds()).toEqual([input.toolId])
    expect(readFileSync(file, 'utf8')).toBe(content(input.body))
    const stat = statSync(file)
    await manager.reconcileManagedToolSkill(input)
    expect(statSync(file).ino).toBe(stat.ino)
    expect(statSync(file).mtimeMs).toBe(stat.mtimeMs)
    // Only the tool turns its skill on and off: a pause set on the skill itself does not survive the next pass.
    manager.pause(record.id)
    expect(manager.listManagedToolSkillFolders()).toEqual([])
    await manager.reconcileManagedToolSkill({ ...input, body: 'Updated' })
    expect(currentRecord()).toMatchObject({ id: record.id, status: 'active' })
    expect(manager.listManagedToolSkillFolders()).toContain(dirname(file))
    expect(readFileSync(file, 'utf8')).toBe(content('Updated'))
    manager.pause(record.id)
    expect(await manager.reconcileManagedToolSkill({ ...input, body: 'Updated' })).toBe(file)
    expect(currentRecord().status).toBe('active')
    await manager.removeManagedToolSkill(input.toolId)
    expect(trash).toHaveBeenCalledOnce()
    expect(existsSync(file)).toBe(false)
    expect(manager.listManagedToolSkillIds()).toEqual([])
  })

  it('replaces the skill of an earlier installation and reports the managed file', async () => {
    expect(await manager.reconcileManagedToolSkill(input)).toBe(file)
    const next = { ...input, installId: 'd4e5f6', name: 'cli-example-d4e5f6' }
    const nextFile = join(root, '.agents', 'skills', next.name, 'SKILL.md')
    expect(await manager.reconcileManagedToolSkill(next)).toBe(nextFile)
    expect(existsSync(file)).toBe(false)
    expect(trash).toHaveBeenCalledOnce()
    expect(manager.listSkillRecords(null).map(record => record.spec.name)).toEqual([next.name])
    expect(manager.listManagedToolSkillIds()).toEqual([input.toolId])
  })

  it('keeps an edited skill of an earlier installation as the user\'s and still installs the new one', async () => {
    await manager.reconcileManagedToolSkill(input)
    writeFileSync(file, content('Edited by the user'))
    const next = { ...input, installId: 'd4e5f6', name: 'cli-example-d4e5f6' }
    expect(await manager.reconcileManagedToolSkill(next)).toBe(join(root, '.agents', 'skills', next.name, 'SKILL.md'))
    expect(readFileSync(file, 'utf8')).toBe(content('Edited by the user'))
    expect(trash).not.toHaveBeenCalled()
    expect(manager.listSkillRecords(null).map(record => record.spec.name).sort()).toEqual(['cli-example', next.name])
  })

  it('reports no managed file when it keeps a personal skill of the same name', async () => {
    put(file, content(input.body))
    expect(await manager.reconcileManagedToolSkill(input)).toBeNull()
  })

  it.each(['directory', 'flat'] as const)('does not adopt an identical, unrecorded personal %s skill', async format => {
    const path = format === 'directory' ? file : join(root, '.claude', 'commands', `${input.name}.md`)
    put(path, content(input.body))
    await manager.reconcileManagedToolSkill(input)
    expect(manager.listManagedToolSkillIds()).toEqual([])
    expect(manager.listSkillRecords(null)).toEqual([])
    await manager.removeManagedToolSkill(input.toolId)
    expect(trash).not.toHaveBeenCalled()
    expect(readFileSync(path, 'utf8')).toBe(content(input.body))
  })

  it.each(['update', 'remove'] as const)('does not %s the managed copy when a personal namesake appears later', async operation => {
    await manager.reconcileManagedToolSkill(input)
    const path = operation === 'update'
      ? join(root, '.agents', 'skills', `${input.name}.md`)
      : join(root, '.claude', 'skills', input.name, 'SKILL.md')
    put(path, content('Personal instructions'))
    if (operation === 'update') await manager.reconcileManagedToolSkill({ ...input, body: 'Updated' })
    else await manager.removeManagedToolSkill(input.toolId)
    expect(currentRecord().userOverrides.skill?.owners).toEqual([])
    expect(readFileSync(file, 'utf8')).toBe(content(input.body))
    expect(readFileSync(path, 'utf8')).toBe(content('Personal instructions'))
    expect(trash).not.toHaveBeenCalled()
  })

  it('does not count a tracked non-personal namesake as a personal collision', async () => {
    await manager.reconcileManagedToolSkill(input)
    const app = currentRecord()
    const path = join(root, '.claude', 'skills', input.name, 'SKILL.md')
    put(path, content('Registry instructions'))
    store.insert({ ...app, id: 'registry-skill', specId: 'registry-skill',
      userOverrides: { skill: { version: 1, filePath: path } },
    })
    await manager.reconcileManagedToolSkill({ ...input, body: 'Updated' })
    expect(readFileSync(file, 'utf8')).toBe(content('Updated'))
    await manager.removeManagedToolSkill(input.toolId)
    expect(trash).toHaveBeenCalledOnce()
    expect(readFileSync(path, 'utf8')).toBe(content('Registry instructions'))
  })

  it('does not publish a staged install if a personal namesake appears after the intent is written', async () => {
    const path = join(root, '.claude', 'commands', `${input.name}.md`)
    const insert = store.insert.bind(store)
    vi.spyOn(store, 'insert').mockImplementationOnce(app => {
      insert(app)
      put(path, content('Personal instructions'))
    })
    await manager.reconcileManagedToolSkill(input)
    expect(manager.listManagedToolSkillIds()).toEqual([])
    expect(existsSync(file)).toBe(false)
    expect(readFileSync(path, 'utf8')).toBe(content('Personal instructions'))
    expect(trash).not.toHaveBeenCalled()
  })

  it.each(['edited', 'shared', 'replaced', 'supporting-file'] as const)('keeps a %s copy and drops only the CLI owner', async kind => {
    await manager.reconcileManagedToolSkill(input)
    const owned = currentRecord()
    const state = owned.userOverrides.skill!
    if (kind === 'edited') writeFileSync(file, content('User edit'))
    if (kind === 'shared') manager.updateSkillRecord(owned.id, { skill: { ...state, owners: [toolOwner, personOwner] } })
    if (kind === 'replaced') {
      renameSync(dirname(file), join(root, 'original'))
      put(file, content(input.body))
    }
    if (kind === 'supporting-file') put(join(dirname(file), 'example.txt'), 'User file')
    const previous = readFileSync(file, 'utf8')
    await manager.reconcileManagedToolSkill({ ...input, body: 'Updated' })
    await manager.removeManagedToolSkill(input.toolId)
    expect(readFileSync(file, 'utf8')).toBe(previous)
    expect(currentRecord().userOverrides.skill).toMatchObject({ customized: true, owners: kind === 'shared' ? [personOwner] : [] })
    expect(trash).not.toHaveBeenCalled()
    expect(manager.listManagedToolSkillIds()).toEqual([])
  })

  it('normalizes kindless owner JSON without mistaking it for the CLI owner with the same ID', async () => {
    await manager.reconcileManagedToolSkill(input)
    const record = currentRecord()
    const overrides = { skill: { ...record.userOverrides.skill, owners: [toolOwner, { id: personOwner.id, name: personOwner.name }] } }
    database.getAppDatabase().prepare('UPDATE installed_apps SET user_overrides_json = ? WHERE id = ?').run(JSON.stringify(overrides), record.id)
    expect(store.getById(record.id)?.userOverrides.skill?.owners).toEqual([toolOwner, personOwner])
    await manager.removeManagedToolSkill(input.toolId)
    expect(currentRecord().userOverrides.skill?.owners).toEqual([personOwner])
    expect(readFileSync(file, 'utf8')).toBe(content(input.body))
  })

  it('resumes after publication when the final installation record write failed', async () => {
    vi.spyOn(store, 'updateSkillRecord').mockImplementationOnce(() => { throw new Error('Interrupted commit') })
    await expect(manager.reconcileManagedToolSkill(input)).rejects.toThrow('Interrupted commit')
    expect(currentRecord().userOverrides.skill?.managedTool?.stagingId).toBeDefined()
    expect(existsSync(file)).toBe(true)
    restart()
    expect(manager.listManagedToolSkillIds()).toEqual([input.toolId])
    await manager.reconcileManagedToolSkill(input)
    expect(currentRecord().status).toBe('active')
    expect(currentRecord().userOverrides.skill?.managedTool?.stagingId).toBeUndefined()
    expect(readFileSync(file, 'utf8')).toBe(content(input.body))
  })

  it('recognizes an atomic file update if the commit was interrupted after publication', async () => {
    await manager.reconcileManagedToolSkill(input)
    const update = store.updateSkillRecord.bind(store)
    vi.spyOn(store, 'updateSkillRecord').mockImplementationOnce(update)
      .mockImplementationOnce(() => { throw new Error('Interrupted update') })
    await expect(manager.reconcileManagedToolSkill({ ...input, body: 'Updated' })).rejects.toThrow('Interrupted update')
    expect(readFileSync(file, 'utf8')).toBe(content('Updated'))
    restart()
    await manager.reconcileManagedToolSkill({ ...input, body: 'Latest' })
    expect(readFileSync(file, 'utf8')).toBe(content('Latest'))
    expect(currentRecord().userOverrides.skill?.managedTool?.pendingDigest).toBeUndefined()
  })

  async function withdrawWithoutTrash() {
    await manager.reconcileManagedToolSkill(input)
    trash.mockRejectedValueOnce(new Error('Trash unavailable'))
    await manager.removeManagedToolSkill(input.toolId)
    expect(existsSync(dirname(file))).toBe(false)
    return join(trash.mock.calls[0][0], 'SKILL.md')
  }

  it('withdraws the skill even without trash and retries only its staged copy after restart', async () => {
    const staged = await withdrawWithoutTrash()
    expect(readFileSync(staged, 'utf8')).toBe(content(input.body))
    expect(discoverPersonalSkills(null).skills).toEqual([])
    expect(manager.listEffectiveSkillApps('workspace')).toEqual([])
    expect(manager.listManagedToolSkillFolders()).toEqual([])
    restart()
    expect(manager.listManagedToolSkillIds()).toEqual([input.toolId])
    await manager.removeManagedToolSkill(input.toolId)
    expect(trash).toHaveBeenCalledTimes(2)
    expect(trash.mock.calls[1][0]).toBe(dirname(staged))
    expect(manager.listManagedToolSkillIds()).toEqual([])
    expect(existsSync(staged)).toBe(false)
    expect(existsSync(file)).toBe(false)
  })

  it('can enable the same skill again without depending on trash or leaving a duplicate', async () => {
    const staged = await withdrawWithoutTrash()
    restart()
    expect(await manager.reconcileManagedToolSkill(input)).toBe(file)
    expect(trash).toHaveBeenCalledOnce()
    expect(existsSync(staged)).toBe(false)
    expect(readFileSync(file, 'utf8')).toBe(content(input.body))
    expect(manager.listManagedToolSkillFolders()).toContain(dirname(file))
  })

  it('publishes the current package rather than a withdrawn version when trash stays unavailable', async () => {
    const staged = await withdrawWithoutTrash()
    trash.mockRejectedValueOnce(new Error('Trash still unavailable'))
    const next = { ...input, installId: 'd4e5f6', body: 'Updated' }
    expect(await manager.reconcileManagedToolSkill(next)).toBe(file)
    expect(readFileSync(file, 'utf8')).toBe(content(next.body))
    expect(readFileSync(staged, 'utf8')).toBe(content(input.body))
    expect(discoverPersonalSkills(null).skills.map(skill => skill.filePath)).toEqual([file])
  })

  it('abandons a journaled trash operation after restart when a personal namesake appeared', async () => {
    const staged = await withdrawWithoutTrash()
    put(file, content(input.body))
    restart()
    expect(manager.listManagedToolSkillIds()).toEqual([input.toolId])
    await manager.removeManagedToolSkill(input.toolId)
    expect(trash).toHaveBeenCalledOnce()
    expect(manager.listManagedToolSkillIds()).toEqual([])
    expect(readFileSync(file, 'utf8')).toBe(content(input.body))
    expect(readFileSync(staged, 'utf8')).toBe(content(input.body))
  })
})

describe('one tool skill folder shared by every Halo installation', () => {
  type Installation = { manager: ReturnType<typeof createAppManagerService>; database: ReturnType<typeof createDatabaseManager>; store: AppManagerStore; launcher: string }
  const others: Installation[] = []

  /** Another Halo on this computer: its own data folder and database, the same personal skill folder. */
  function installation(name: string, databaseName = `database-${name}`): Installation {
    const db = createDatabaseManager(join(root, databaseName))
    const appDb = db.getAppDatabase()
    db.runMigrations(appDb, MIGRATION_NAMESPACE, migrations)
    const otherStore = new AppManagerStore(appDb)
    const other = createAppManagerService({ store: otherStore, getSpacePath: () => null, getAppDataPath: () => null,
      getGlobalAppDir: () => join(root, name), trashItem: trash,
    })
    const launcher = join(root, name, 'cli', 'tools', input.toolId, 'bin', 'example')
    put(launcher, '#!/bin/sh\n')
    const created = { manager: other, database: db, store: otherStore, launcher }
    others.push(created)
    return created
  }
  const skillOf = (at: Installation, contentKey = 'content-1', body = `Run ${at.launcher}`) =>
    at.manager.reconcileManagedToolSkill({ ...input, body, contentKey, dependsOn: [at.launcher] })
  const mark = () => JSON.parse(readFileSync(join(dirname(file), '.halo-tool-skill.json'), 'utf8'))

  afterEach(() => { for (const other of others.splice(0)) other.database.closeAll() })

  it.each(['enable', 'cleanup', 'trash unavailable'])('rejoins another installation after failed trash: %s', async mode => {
    const a = installation('halo-a')
    const b = installation('halo-b')
    await skillOf(a)
    trash.mockRejectedValueOnce(new Error('Trash unavailable'))
    await a.manager.removeManagedToolSkill(input.toolId)
    const staged = join(trash.mock.calls[0][0], 'SKILL.md')
    expect(await skillOf(b)).toBe(file)
    const before = lstatSync(file, { bigint: true })
    a.database.closeAll()
    const reopened = installation('halo-a')
    if (mode === 'cleanup') await reopened.manager.removeManagedToolSkill(input.toolId)
    if (mode === 'trash unavailable') trash.mockRejectedValueOnce(new Error('Trash still unavailable'))
    expect(await skillOf(reopened)).toBe(file)
    const library = createSkillLibrary({ context: spaceId => ({
      manager: reopened.manager, spaceId, haloDir: join(root, 'halo-a'), workDir: null, spaceDataPath: null, legacyGlobalRoots: [],
    }), trash, openFolder: () => undefined })
    expect(library.effectiveCatalog('test-space')).toEqual([expect.objectContaining({ name: input.name })])
    expect(reopened.manager.listManagedToolSkillFolders()).toContain(dirname(file))
    expect(trash.mock.calls.map(([path]) => path)).toEqual([dirname(staged), dirname(staged)])
    const after = lstatSync(file, { bigint: true })
    expect([after.ino, after.mtimeNs]).toEqual([before.ino, before.mtimeNs])
    expect(readFileSync(file, 'utf8')).toBe(content(`Run ${b.launcher}`))
    expect(Object.keys(mark().users)).toHaveLength(2)
    expect(existsSync(staged)).toBe(mode === 'trash unavailable')
    await b.manager.removeManagedToolSkill(input.toolId)
    expect(existsSync(file)).toBe(true)
    expect(Object.values(mark().users)).toEqual([[reopened.launcher]])
  })

  it.each(['personal', 'different tool', 'edited guide', 'edited attachment', 'edited staging', 'other namesake'])('preserves %s when re-enabling after failed trash', async kind => {
    const a = installation('halo-a')
    const b = installation('halo-b')
    await skillOf(a)
    trash.mockRejectedValueOnce(new Error('Trash unavailable'))
    await a.manager.removeManagedToolSkill(input.toolId)
    const staged = join(trash.mock.calls[0][0], 'SKILL.md')
    if (kind === 'personal') put(file, content('Personal'))
    else await b.manager.reconcileManagedToolSkill({ ...input, toolId: kind === 'different tool' ? 'other.cli' : input.toolId,
      body: 'Other', dependsOn: [b.launcher], attachments: [{ path: 'extra.txt', bytes: Buffer.from('Other') }] })
    if (kind === 'edited guide') put(file, content('Personal'))
    if (kind === 'edited attachment') put(join(dirname(file), 'extra.txt'), 'Personal')
    if (kind === 'edited staging') put(staged, content('Personal'))
    if (kind === 'other namesake') put(`${dirname(file)}.md`, content('Personal'))
    const before = readSkillPackage(file)
    const old = readSkillPackage(staged)
    expect(await skillOf(a)).toBeNull()
    expect(readSkillPackage(file)).toEqual(before)
    expect(readSkillPackage(staged)).toEqual(old)
    expect(trash).toHaveBeenCalledOnce()
  })

  it('keeps one copy: another installation with the same content uses it as it is and only adds itself to the mark', async () => {
    const a = installation('halo-a')
    const b = installation('halo-b')
    expect(await skillOf(a)).toBe(file)
    expect(await skillOf(b)).toBe(file)
    expect(readFileSync(file, 'utf8')).toBe(content(`Run ${a.launcher}`))
    expect(mark()).toMatchObject({ managedBy: 'halo', toolId: input.toolId, contentKey: 'content-1', dependsOn: [a.launcher] })
    expect(Object.values(mark().users)).toEqual([[a.launcher], [b.launcher]])
    // Neither running installation rewrites the other's launcher path back and forth.
    await skillOf(a)
    await skillOf(b)
    expect(readFileSync(file, 'utf8')).toBe(content(`Run ${a.launcher}`))
    expect(b.manager.listStaleToolSkills()).toEqual([])
    expect(readdirSync(join(root, '.agents', 'skills')).filter(name => !name.startsWith('.'))).toEqual([input.name])
  })

  it('reads an unchanged mark only once and notices both a replaced mark and an edited guide', async () => {
    const a = installation('halo-a')
    await skillOf(a)
    const path = join(dirname(file), '.halo-tool-skill.json')
    const original = mark()
    markReads.mockClear()
    for (let i = 0; i < 20; i++) expect(isSharedToolSkill(file)).toBe(true)
    expect(markReads).toHaveBeenCalledOnce()
    writeFileSync(path, JSON.stringify({ ...original, users: {} }))
    expect(isSharedToolSkill(file)).toBe(false)
    writeFileSync(path, JSON.stringify(original))
    expect(isSharedToolSkill(file)).toBe(true)
    writeFileSync(file, content('Personal'))
    expect(isSharedToolSkill(file)).toBe(false)
    expect(markReads).toHaveBeenCalledTimes(3)
  })

  it('repairs a legacy mark without rolling a shared guide back on restart', async () => {
    const changes = new Emitter<string>()
    async function sync(at: Installation, version: string) {
      const describe = vi.fn(async () => ({
        ...input, displayName: 'Example', contentKey: version, dependsOn: [at.launcher],
        body: `${version}: ${at.launcher}`, attachments: [{ path: 'usage.md', bytes: Buffer.from(version) }],
      }))
      const service = subscribeToolSkillSync({
        stampPath: `${at.launcher}.sync`, onDidChange: changes.event,
        readSnapshot: async () => ({ revision: version, skills: [{ toolId: input.toolId, fingerprint: version, describe }] }),
        upsert: async skill => { await at.manager.reconcileManagedToolSkill(skill) },
        remove: id => at.manager.removeManagedToolSkill(id), listManagedIds: () => at.manager.listManagedToolSkillIds(),
        staleToolIds: () => at.manager.listStaleToolSkills(),
      })
      try { await service.afterPrepare(version) } finally { await service.dispose() }
      return describe.mock.calls.length
    }
    const a = installation('halo-a')
    const b = installation('halo-b')
    expect(await sync(a, 'v1')).toBe(1)
    expect(await sync(b, 'v2')).toBe(1)
    const legacy = mark()
    delete legacy.guideStamp
    writeFileSync(join(dirname(file), '.halo-tool-skill.json'), JSON.stringify(legacy))
    a.database.closeAll()
    b.database.closeAll()
    const reopened = installation('halo-a')
    expect.soft(await sync(reopened, 'v1')).toBe(0)
    expect(await sync(installation('halo-b'), 'v2')).toBe(0)
    expect.soft(readFileSync(file, 'utf8')).toBe(content(`v2: ${b.launcher}`))
    expect.soft(readFileSync(join(dirname(file), 'usage.md'), 'utf8')).toBe('v2')
    expect(mark()).toEqual({ ...legacy, guideStamp: expect.any(String) })
    expect(await sync(reopened, 'v3')).toBe(1)
    expect(readFileSync(file, 'utf8')).toBe(content(`v3: ${a.launcher}`))
    changes.dispose()
  })

  it('repairs only the legacy mark during the stale check and never stamps a personal edit', async () => {
    const a = installation('halo-a')
    await skillOf(a)
    const path = join(dirname(file), '.halo-tool-skill.json')
    const legacy = mark()
    delete legacy.guideStamp
    writeFileSync(path, JSON.stringify(legacy))
    expect(a.manager.listStaleToolSkills()).toEqual([])
    expect(mark().guideStamp).toBeTruthy()
    expect(a.manager.listStaleToolSkills()).toEqual([])
    writeFileSync(path, JSON.stringify(legacy))
    writeFileSync(file, content('Personal'))
    expect(a.manager.listStaleToolSkills()).toEqual([])
    expect(mark().guideStamp).toBeUndefined()
    await skillOf(a)
    expect(mark().guideStamp).toBeUndefined()
    expect(readFileSync(file, 'utf8')).toBe(content('Personal'))
    expect(a.manager.listStaleToolSkills()).toEqual([])
  })

  it('leaves the mark as it is when nothing changed', async () => {
    const a = installation('halo-a')
    await skillOf(a)
    const markPath = join(dirname(file), '.halo-tool-skill.json')
    const before = lstatSync(markPath, { bigint: true })
    await skillOf(a)
    const after = lstatSync(markPath, { bigint: true })
    expect([after.ino, after.mtimeNs]).toEqual([before.ino, before.mtimeNs])
  })

  it('keeps managing the folder after Halo quit while writing its mark, leaving nothing in the folder', async () => {
    const a = installation('halo-a')
    const b = installation('halo-b')
    await skillOf(a)
    crash.nextMark = true
    await expect(skillOf(b)).rejects.toThrow('Halo quit while writing the mark')
    expect(readdirSync(dirname(file)).sort()).toEqual(['.halo-tool-skill.json', 'SKILL.md'])
    expect(await skillOf(b, 'content-2', 'Newer guide')).toBe(file)
    expect(await skillOf(a, 'content-2', 'Newer guide')).toBe(file)
    expect(readFileSync(file, 'utf8')).toBe(content('Newer guide'))
    expect(Object.keys(mark().users)).toHaveLength(2)
  })

  it('joins the folder another installation published while its own install waited to be published', async () => {
    const a = installation('halo-a')
    const b = installation('halo-b')
    await skillOf(b)
    // B stopped after recording its staged install, before publishing it.
    const record = b.store.listSkillRecords(null)[0]
    const stagingId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const staged = join(root, '.agents', 'skills', '.halo-managed-tool-skills', stagingId)
    mkdirSync(dirname(staged), { recursive: true })
    renameSync(dirname(file), staged)
    const entry = lstatSync(staged, { bigint: true })
    b.store.updateSkillRecord({ ...record, status: 'uninstalled', userOverrides: { skill: { ...record.userOverrides.skill!, deleted: true,
      managedTool: { ...record.userOverrides.skill!.managedTool!, stagingId, directoryId: `${entry.dev}:${entry.ino}:${entry.birthtimeNs}` } } } })
    expect(await skillOf(a)).toBe(file)
    expect(await skillOf(b)).toBe(file)
    expect(existsSync(staged)).toBe(false)
    expect(Object.keys(mark().users)).toHaveLength(2)
    // A removing the tool leaves the folder to B, which still has it.
    await a.manager.removeManagedToolSkill(input.toolId)
    expect(trash).not.toHaveBeenCalled()
    expect(await skillOf(b, 'content-2', 'Newer guide')).toBe(file)
    expect(readFileSync(file, 'utf8')).toBe(content('Newer guide'))
  })

  it('writes newer content with its own launcher, which the other installation then keeps', async () => {
    const a = installation('halo-a')
    const b = installation('halo-b')
    await skillOf(a)
    await skillOf(b, 'content-2', `Newer guide, run ${b.launcher}`)
    expect(readFileSync(file, 'utf8')).toBe(content(`Newer guide, run ${b.launcher}`))
    expect(mark()).toMatchObject({ contentKey: 'content-2', dependsOn: [b.launcher] })
    expect(a.manager.listStaleToolSkills()).toEqual([])
    expect(a.manager.listManagedToolSkillFolders()).toContain(dirname(file))
  })

  it('names its current runtime once Halo runs from another place, and is not stale again at the next start', async () => {
    const a = installation('halo-a')
    const before = join(root, 'apps', 'before', 'Halo')
    const after = join(root, 'apps', 'after', 'Halo')
    put(before, 'runtime')
    put(after, 'runtime')
    const start = (runtime: string) => a.manager.reconcileManagedToolSkill({ ...input, body: `Run ${a.launcher}`, contentKey: 'content-1', dependsOn: [a.launcher, runtime] })
    expect(await start(before)).toBe(file)
    rmSync(before)
    expect(a.manager.listStaleToolSkills()).toEqual([input.toolId])
    expect(await start(after)).toBe(file)
    expect(mark().dependsOn).toEqual([a.launcher, after])
    expect(a.manager.listStaleToolSkills()).toEqual([])
  })

  it('writes its own launcher once the one the skill names is gone', async () => {
    const a = installation('halo-a')
    const b = installation('halo-b')
    await skillOf(a)
    await skillOf(b)
    const legacy = mark()
    delete legacy.guideStamp
    writeFileSync(join(dirname(file), '.halo-tool-skill.json'), JSON.stringify(legacy))
    rmSync(a.launcher)
    expect(b.manager.listStaleToolSkills()).toEqual([input.toolId])
    await skillOf(b)
    expect(readFileSync(file, 'utf8')).toBe(content(`Run ${b.launcher}`))
    expect(mark().dependsOn).toEqual([b.launcher])
    expect(b.manager.listStaleToolSkills()).toEqual([])
  })

  it('leaves the folder to the installations still using it, and the last one trashes it', async () => {
    const a = installation('halo-a')
    const b = installation('halo-b')
    await skillOf(a)
    await skillOf(b)
    await a.manager.removeManagedToolSkill(input.toolId)
    expect(trash).not.toHaveBeenCalled()
    expect(Object.values(mark().users)).toEqual([[b.launcher]])
    expect(a.manager.listManagedToolSkillIds()).toEqual([])
    await b.manager.removeManagedToolSkill(input.toolId)
    expect(trash).toHaveBeenCalledOnce()
    expect(existsSync(dirname(file))).toBe(false)
  })

  it('does not keep the folder for an installation whose launchers are all gone', async () => {
    const a = installation('halo-a')
    const b = installation('halo-b')
    await skillOf(a)
    await skillOf(b)
    rmSync(join(root, 'halo-a'), { recursive: true })
    await b.manager.removeManagedToolSkill(input.toolId)
    expect(trash).toHaveBeenCalledOnce()
    expect(existsSync(dirname(file))).toBe(false)
  })

  it('takes its own folder back after its data folder was reset, without a second copy', async () => {
    const a = installation('halo-a')
    await skillOf(a)
    const reset = installation('halo-a', 'database-halo-a-after-reset')
    expect(await skillOf(reset)).toBe(file)
    expect(trash).not.toHaveBeenCalled()
    expect(Object.keys(mark().users)).toHaveLength(1)
    expect(readdirSync(join(root, '.agents', 'skills')).filter(name => !name.startsWith('.'))).toEqual([input.name])
  })

  it.each(['without a mark', 'with another tool\'s mark'] as const)('never writes into a same-named folder %s', async kind => {
    put(file, content('The user\'s own instructions'))
    if (kind !== 'without a mark') put(join(dirname(file), '.halo-tool-skill.json'), JSON.stringify({ managedBy: 'halo', version: 1, toolId: 'other.tool', digest: 'x', contentKey: 'x', dependsOn: [], users: {} }))
    const a = installation('halo-a')
    expect(await skillOf(a)).toBeNull()
    expect(readFileSync(file, 'utf8')).toBe(content('The user\'s own instructions'))
    await a.manager.removeManagedToolSkill(input.toolId)
    expect(trash).not.toHaveBeenCalled()
  })

  it('makes a folder the user edited theirs, for every installation', async () => {
    const a = installation('halo-a')
    const b = installation('halo-b')
    await skillOf(a)
    await skillOf(b)
    writeFileSync(file, content('Edited by the user'))
    await skillOf(b, 'content-2', 'Newer guide')
    await a.manager.removeManagedToolSkill(input.toolId)
    await b.manager.removeManagedToolSkill(input.toolId)
    expect(readFileSync(file, 'utf8')).toBe(content('Edited by the user'))
    expect(trash).not.toHaveBeenCalled()
  })

  it('moves the folder of an earlier name to the trash only once the shared folder exists', async () => {
    const a = installation('halo-a')
    const legacy = join(root, '.agents', 'skills', 'cli-example-a1b2c3', 'SKILL.md')
    await a.manager.reconcileManagedToolSkill({ ...input, name: 'cli-example-a1b2c3' })
    expect(existsSync(legacy)).toBe(true)
    trash.mockImplementationOnce(async (path: string) => {
      expect(existsSync(file)).toBe(true)
      renameSync(path, join(root, 'trash', 'legacy'))
    })
    expect(await skillOf(a)).toBe(file)
    expect(trash).toHaveBeenCalledOnce()
    expect(existsSync(legacy)).toBe(false)
    expect(a.manager.listSkillRecords(null).map(record => record.spec.name)).toEqual([input.name])
  })
})
