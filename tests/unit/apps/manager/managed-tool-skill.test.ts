import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import type { PathLike, RmOptions } from 'node:fs'
import { dirname, join } from 'node:path'
import { createDatabaseManager } from '../../../../src/main/platform/store/database-manager'
import { AppManagerStore } from '../../../../src/main/apps/manager/store'
import { createAppManagerService } from '../../../../src/main/apps/manager/service'
import { MIGRATION_NAMESPACE, migrations } from '../../../../src/main/apps/manager/migrations'
import { readSkillPackage, writeSkillPackage } from '../../../../src/main/services/skills'
import { isLegacyCliSkillOfStore } from '../../../../src/main/services/cli-tools/skills'

vi.mock('node:os', async importOriginal => ({
  ...await importOriginal<typeof import('node:os')>(), homedir: () => globalThis.__HALO_TEST_DIR__,
}))

/** Halo quitting between writing a mark and renaming it into place: the temporary file stays where it was written. */
const crash = vi.hoisted(() => ({ nextMark: false, left: new Set<string>() }))
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return {
    ...fs,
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

  it('trashes only the tool skills an earlier installation left, never one a record names or another program\'s', async () => {
    await manager.reconcileManagedToolSkill(input)
    const skills = join(root, '.agents', 'skills')
    const named = (name: string, body: string) => `---\nname: "${name}"\ndescription: "d"\n---\n\n${body}`
    put(join(skills, 'cli-example-old', 'SKILL.md'), named('cli-example-old', 'stray of this installation'))
    put(join(skills, 'cli-example-elsewhere', 'SKILL.md'), named('cli-example-elsewhere', 'skill of another installation'))
    put(join(skills, 'cli-example-old-file.md'), named('cli-example-old-file', 'stray of this installation'))
    const isStray = vi.fn((text: string) => text.includes('stray') || text === content('Original instructions'))
    await manager.sweepStrayToolSkills(isStray)
    expect(existsSync(join(skills, 'cli-example-old'))).toBe(false)
    expect(trash).toHaveBeenCalledTimes(1)
    expect(existsSync(join(skills, 'cli-example-elsewhere', 'SKILL.md'))).toBe(true)
    expect(existsSync(join(skills, 'cli-example-old-file.md'))).toBe(true)
    // The skill this installation manages is named by its record, whatever its text.
    expect(existsSync(file)).toBe(true)
  })

  it('trashes an earlier installation\'s own folder, never a copy the user made of it under another name', async () => {
    const storeRoot = join(root, 'halo', 'cli')
    const launcher = join(storeRoot, 'tools', input.toolId, 'bin', 'example')
    const earlier = (name: string, notes = '') => [
      '---', `name: "${name}"`, 'description: "Example CLI"', '---', '',
      `<!-- Installed by Halo for ${input.toolId} (install a1b2c3). Halo rewrites this file when the tool changes. -->`, '',
      'Run the tool by the absolute path below, quoted, wherever the guide writes its command name:', '',
      `- \`example\`: \`${launcher}\``, '', notes,
    ].join('\n')
    const skills = join(root, '.agents', 'skills')
    put(join(skills, 'example-npm-example-a1b2c3', 'SKILL.md'), earlier('example-npm-example-a1b2c3'))
    put(join(skills, 'my-example', 'SKILL.md'), earlier('my-example', 'My own notes: always pass --team ops.'))
    // Copied by hand without touching the header: the folder no longer says which skill it is.
    put(join(skills, 'copy-a1b2c3', 'SKILL.md'), earlier('example-npm-example-a1b2c3'))
    await manager.sweepStrayToolSkills((text, folderName) => isLegacyCliSkillOfStore(text, folderName, storeRoot))
    expect(existsSync(join(skills, 'example-npm-example-a1b2c3'))).toBe(false)
    expect(trash).toHaveBeenCalledOnce()
    expect(existsSync(join(skills, 'my-example', 'SKILL.md'))).toBe(true)
    expect(existsSync(join(skills, 'copy-a1b2c3', 'SKILL.md'))).toBe(true)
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

  it('retries a journaled trash operation after restart when there is no namesake', async () => {
    await manager.reconcileManagedToolSkill(input)
    trash.mockRejectedValueOnce(new Error('Trash unavailable'))
    await expect(manager.removeManagedToolSkill(input.toolId)).rejects.toThrow('Trash unavailable')
    restart()
    await manager.removeManagedToolSkill(input.toolId)
    expect(trash).toHaveBeenCalledTimes(2)
    expect(manager.listManagedToolSkillIds()).toEqual([])
    expect(existsSync(file)).toBe(false)
  })

  it('abandons a journaled trash operation after restart when a personal namesake appeared', async () => {
    await manager.reconcileManagedToolSkill(input)
    trash.mockRejectedValueOnce(new Error('Trash unavailable'))
    await expect(manager.removeManagedToolSkill(input.toolId)).rejects.toThrow('Trash unavailable')
    const removalId = currentRecord().userOverrides.skill?.managedTool?.removalId
    expect(removalId).toBeDefined()
    expect(readFileSync(file, 'utf8')).toBe(content(input.body))
    renameSync(dirname(file), join(dirname(dirname(file)), '.halo-managed-tool-skills', removalId!))
    put(file, content(input.body))
    restart()
    expect(manager.listManagedToolSkillIds()).toEqual([input.toolId])
    await manager.removeManagedToolSkill(input.toolId)
    expect(trash).toHaveBeenCalledTimes(1)
    expect(manager.listManagedToolSkillIds()).toEqual([])
    expect(readFileSync(file, 'utf8')).toBe(content(input.body))
    expect(readFileSync(join(dirname(dirname(file)), '.halo-managed-tool-skills', removalId!, 'SKILL.md'), 'utf8')).toBe(content(input.body))
    rmSync(dirname(file), { recursive: true })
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
