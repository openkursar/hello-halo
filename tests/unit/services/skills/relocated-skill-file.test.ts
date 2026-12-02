/**
 * A file named inside a skill's earlier `.claude/skills` folder is found where
 * the skill lives now, `.agents/skills` in the same place, and nowhere else.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { relocatedSkillFile } from '../../../../src/main/services/skills'

let root: string
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'skills-relocated-')) })
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

function write(path: string): string {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, 'async () => 1')
  return path
}

describe('relocatedSkillFile', () => {
  it('finds a file the old folder named in the same place under .agents/skills', () => {
    const space = join(root, 'space')
    const moved = write(join(space, '.agents', 'skills', 'todo-list', 'index.js'))
    expect(relocatedSkillFile(join(space, '.claude', 'skills', 'todo-list', 'index.js'))).toBe(moved)
  })

  it('keeps nested files of the skill in place', () => {
    const moved = write(join(root, '.agents', 'skills', 'lint-fix', 'scripts', 'run.js'))
    expect(relocatedSkillFile(join(root, '.claude', 'skills', 'lint-fix', 'scripts', 'run.js'))).toBe(moved)
  })

  it('never looks in another place, even when the skill is there', () => {
    write(join(root, 'home', '.agents', 'skills', 'room-search', 'index.js'))
    expect(relocatedSkillFile(join(root, 'space', '.claude', 'skills', 'room-search', 'index.js'))).toBeNull()
  })

  it('answers null when nothing is at the new place or the path names no skill file', () => {
    write(join(root, '.agents', 'skills', 'x', 'other.js'))
    expect(relocatedSkillFile(join(root, '.claude', 'skills', 'x', 'index.js'))).toBeNull()
    expect(relocatedSkillFile(join(root, '.claude', 'skills', 'x'))).toBeNull()
    expect(relocatedSkillFile(join(root, 'scripts', 'index.js'))).toBeNull()
  })

  it('does not follow .. out of the skills folder', () => {
    write(join(root, '.agents', 'escape.js'))
    expect(relocatedSkillFile(join(root, '.claude', 'skills', 'x', '..', '..', 'escape.js'))).toBeNull()
  })

  it('treats a folder at the new place as absent', () => {
    mkdirSync(join(root, '.agents', 'skills', 'x', 'index.js'), { recursive: true })
    expect(relocatedSkillFile(join(root, '.claude', 'skills', 'x', 'index.js'))).toBeNull()
  })

  it('answers null for a folder name no skill could be installed under', () => {
    write(join(root, '.agents', 'skills', 'nul', 'index.js'))
    expect(relocatedSkillFile(join(root, '.claude', 'skills', 'nul', 'index.js'))).toBeNull()
  })
})
