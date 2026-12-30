import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { linkSkillsForClaudeCode } from '../../../../src/main/services/agent/engine-skill-links'
import type { SkillCatalogEntry } from '../../../../src/shared/types/skills'

vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return { ...fs, renameSync: vi.fn(fs.renameSync) }
})

describe('Claude Code skill link directory', () => {
  let base: string
  let views: string

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'halo-skill-links-'))
    views = join(base, 'views')
  })
  afterEach(() => { rmSync(base, { recursive: true, force: true }); vi.restoreAllMocks() })

  function folderSkill(name: string): SkillCatalogEntry {
    const dir = join(base, 'skills', name)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${name}\n---\n`)
    return { name, description: name, source: { kind: 'file', path: join(dir, 'SKILL.md') } }
  }
  function flatCommand(name: string): SkillCatalogEntry {
    const file = join(base, 'commands', `${name}.md`)
    mkdirSync(join(base, 'commands'), { recursive: true })
    writeFileSync(file, `Instructions for ${name}\n`)
    return { name, description: name, source: { kind: 'file', path: file } }
  }

  it('links folder skills as skills and single files as commands, pointing at the real files', () => {
    const report = folderSkill('report')
    const note = flatCommand('note')
    const view = linkSkillsForClaudeCode([report, note], views)!
    expect(readdirSync(join(view, '.claude', 'skills'))).toEqual(['report'])
    expect(readdirSync(join(view, '.claude', 'commands'))).toEqual(['note.md'])
    expect(realpathSync(join(view, '.claude', 'skills', 'report'))).toBe(realpathSync(join(base, 'skills', 'report')))
    expect(readFileSync(join(view, '.claude', 'skills', 'report', 'SKILL.md'), 'utf8')).toContain('name: report')
    expect(readFileSync(join(view, '.claude', 'commands', 'note.md'), 'utf8')).toBe('Instructions for note\n')
  })

  it('follows later edits because it links instead of copying folders', () => {
    const report = folderSkill('report')
    const view = linkSkillsForClaudeCode([report], views)!
    writeFileSync(report.source.path, 'edited')
    expect(readFileSync(join(view, '.claude', 'skills', 'report', 'SKILL.md'), 'utf8')).toBe('edited')
  })

  it('reuses one directory for the same skills and builds another when they change', () => {
    const report = folderSkill('report')
    const first = linkSkillsForClaudeCode([report], views)!
    expect(linkSkillsForClaudeCode([report], views)).toBe(first)
    const second = linkSkillsForClaudeCode([report, folderSkill('plan')], views)!
    expect(second).not.toBe(first)
    expect(readdirSync(join(second, '.claude', 'skills')).sort()).toEqual(['plan', 'report'])
    expect(readdirSync(views).filter(name => name.startsWith('.building-'))).toEqual([])
  })

  it('does not depend on the order of the catalog', () => {
    const entries = [folderSkill('b'), folderSkill('a'), flatCommand('c')]
    expect(linkSkillsForClaudeCode([...entries].reverse(), views)).toBe(linkSkillsForClaudeCode(entries, views))
  })

  it('removes views no session used for two weeks at the first use of a run, and keeps recent ones', async () => {
    const skill = folderSkill('old')
    const command = flatCommand('note')
    const old = linkSkillsForClaudeCode([skill, command], views)!
    const scripts = join(base, 'skills', 'old', 'scripts')
    mkdirSync(scripts)
    writeFileSync(join(scripts, 'run.js'), 'local edits')
    const recent = linkSkillsForClaudeCode([folderSkill('recent')], views)!
    const longAgo = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000)
    utimesSync(old, longAgo, longAgo)
    vi.resetModules()
    const nextRun = await import('../../../../src/main/services/agent/engine-skill-links')
    nextRun.linkSkillsForClaudeCode([folderSkill('new')], views)
    expect(() => lstatSync(old)).toThrow()
    expect(lstatSync(recent).isDirectory()).toBe(true)
    expect(readFileSync(skill.source.path, 'utf8')).toContain('name: old')
    expect(readFileSync(join(scripts, 'run.js'), 'utf8')).toBe('local edits')
    expect(readFileSync(command.source.path, 'utf8')).toBe('Instructions for note\n')
  })

  it('discards a partial build without touching the skill already linked', () => {
    const skill = folderSkill('duplicate')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(linkSkillsForClaudeCode([skill, skill], views)).toBeUndefined()
    expect(warn).toHaveBeenCalledOnce()
    expect(readdirSync(views)).toEqual([])
    expect(readFileSync(skill.source.path, 'utf8')).toContain('name: duplicate')
  })

  it('leaves unexpected contents and redirected containers untouched', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const old = join(views, 'a'.repeat(24))
    const redirected = join(views, 'b'.repeat(24))
    const outside = join(base, 'outside')
    mkdirSync(join(old, '.claude', 'skills', 'real'), { recursive: true })
    mkdirSync(redirected)
    mkdirSync(join(outside, 'skills'), { recursive: true })
    const link = join(outside, 'skills', 'external')
    symlinkSync(old, link, 'junction')
    symlinkSync(outside, join(redirected, '.claude'), 'junction')
    for (const view of [old, redirected]) utimesSync(view, 1, 1)
    expect(linkSkillsForClaudeCode([folderSkill('new')], views)).toBeDefined()
    expect(warn).toHaveBeenCalledTimes(2)
    expect(lstatSync(link).isSymbolicLink()).toBe(true)
    expect(lstatSync(join(old, '.claude', 'skills', 'real')).isDirectory()).toBe(true)
  })

  it.each(['.md', '笔记..md', ' note.md', 'note .md'])('preserves a Windows view containing an unrecognized command %s', (name) => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
    Object.defineProperty(process, 'platform', { value: 'win32' })
    try {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const old = join(views, 'a'.repeat(24))
      const commands = join(old, '.claude', 'commands')
      mkdirSync(commands, { recursive: true })
      writeFileSync(join(commands, 'valid.md'), 'cached')
      writeFileSync(join(commands, name), 'keep')
      utimesSync(old, 1, 1)
      expect(linkSkillsForClaudeCode([flatCommand('new')], views)).toBeDefined()
      expect(readFileSync(join(commands, name), 'utf8')).toBe('keep')
      expect(readFileSync(join(commands, 'valid.md'), 'utf8')).toBe('cached')
      expect(warn).toHaveBeenCalledOnce()
    } finally {
      Object.defineProperty(process, 'platform', platform)
    }
  })

  async function restoredView() {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const skill = folderSkill('report')
    const view = linkSkillsForClaudeCode([skill], views)!
    const slot = join('.claude', 'skills', skill.name)
    writeFileSync(join(view, '.DS_Store'), 'keep')
    utimesSync(view, 1, 1)
    vi.resetModules()
    const next = await import('../../../../src/main/services/agent/engine-skill-links')
    function expand() {
      unlinkSync(join(view, slot))
      mkdirSync(join(view, slot))
      writeFileSync(join(view, slot, 'SKILL.md'), 'context: fork')
    }
    return { view, slot, expand, request: () => next.linkSkillsForClaudeCode([skill], views) }
  }

  it('preserves a restored directory even behind clutter and relinks the current source only on demand', async () => {
    const { view, slot, expand, request } = await restoredView()
    expand()
    const next = await import('../../../../src/main/services/agent/engine-skill-links')
    next.linkSkillsForClaudeCode([folderSkill('other')], views)
    expect(readFileSync(join(view, slot, 'SKILL.md'), 'utf8')).toBe('context: fork')
    expect(request()).toBe(view)
    expect(realpathSync(join(view, slot))).toBe(realpathSync(join(base, 'skills', 'report')))
    const retained = join(views, readdirSync(views).find(name => name.startsWith('.retained-'))!)
    utimesSync(retained, 1, 1)
    vi.resetModules()
    const later = await import('../../../../src/main/services/agent/engine-skill-links')
    later.linkSkillsForClaudeCode([folderSkill('later')], views)
    expect(readFileSync(join(retained, slot, 'SKILL.md'), 'utf8')).toBe('context: fork')
    expect(readFileSync(join(retained, '.DS_Store'), 'utf8')).toBe('keep')
  })

  it('does not move a view for clutter or recheck it after delivery', async () => {
    const { view, expand, request } = await restoredView()
    expect(request()).toBe(view)
    expand()
    utimesSync(view, 1, 1)
    expect(request()).toBe(view)
    expect(readdirSync(views)).toHaveLength(1)
    expect(readFileSync(join(view, '.DS_Store'), 'utf8')).toBe('keep')
  })

  it('does not follow or relocate a redirected skills container', async () => {
    const { view, request } = await restoredView()
    const skills = join(view, '.claude', 'skills')
    renameSync(skills, join(base, 'original'))
    symlinkSync(join(base, 'skills'), skills, 'junction')
    expect(request()).toBeUndefined()
    expect(lstatSync(skills).isSymbolicLink()).toBe(true)
    expect(readdirSync(views)).toHaveLength(1)
  })

  it.each(['preserve', 'publish'])('retries a failed %s without handing out a stale or absent view', async stage => {
    const { view, slot, expand, request } = await restoredView()
    expand()
    const fs = await vi.importActual<typeof import('node:fs')>('node:fs')
    if (stage === 'publish') vi.mocked(renameSync).mockImplementationOnce(fs.renameSync)
    vi.mocked(renameSync).mockImplementationOnce(() => { throw Object.assign(new Error('denied'), { code: 'EPERM' }) })
    expect(request()).toBeUndefined()
    if (stage === 'preserve') expect(lstatSync(view).mtimeMs).toBeLessThan(2000)
    expect(request()).toBe(view)
    expect(lstatSync(join(view, slot)).isSymbolicLink()).toBe(true)
    expect(readdirSync(views).filter(name => name.startsWith('.retained-'))).toHaveLength(1)
  })

  it('prunes only once per run, so a view handed out earlier in the run stays even when it ages', () => {
    const inUse = linkSkillsForClaudeCode([folderSkill('in-use')], views)!
    const longAgo = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000)
    utimesSync(inUse, longAgo, longAgo)
    linkSkillsForClaudeCode([folderSkill('another')], views)
    expect(lstatSync(inUse).isDirectory()).toBe(true)
  })

  it('copies single-file commands where links are unavailable, and tells copies apart by their version', () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
    Object.defineProperty(process, 'platform', { value: 'win32' })
    try {
      const note = flatCommand('note')
      const report = folderSkill('report')
      const first = linkSkillsForClaudeCode([note, report], views)!
      expect(lstatSync(join(first, '.claude', 'commands', 'note.md')).isSymbolicLink()).toBe(false)
      expect(lstatSync(join(first, '.claude', 'skills', 'report')).isSymbolicLink()).toBe(true)
      writeFileSync(note.source.path, 'newer instructions')
      const later = new Date(Date.now() + 5000)
      utimesSync(note.source.path, later, later)
      const second = linkSkillsForClaudeCode([note, report], views)!
      expect(second).not.toBe(first)
      expect(readFileSync(join(second, '.claude', 'commands', 'note.md'), 'utf8')).toBe('newer instructions')
    } finally {
      Object.defineProperty(process, 'platform', platform)
    }
  })

  it('has nothing to link for an empty set or for names that cannot be file names', () => {
    expect(linkSkillsForClaudeCode([], views)).toBeUndefined()
    const bad: SkillCatalogEntry = { name: '../escape', description: '', source: { kind: 'file', path: join(base, 'x', 'SKILL.md') } }
    expect(linkSkillsForClaudeCode([bad], views)).toBeUndefined()
    expect(() => lstatSync(views)).toThrow()
  })

  it('degrades to no extra directory, with one warning, when the directory cannot be built', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const blocker = join(base, 'blocker')
    writeFileSync(blocker, 'a file where the directory should go')
    expect(linkSkillsForClaudeCode([folderSkill('report')], join(blocker, 'views'))).toBeUndefined()
    expect(warn).toHaveBeenCalledOnce()
  })
})
