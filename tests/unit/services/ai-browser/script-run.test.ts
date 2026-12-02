/**
 * browser_run runs a skill's script from where the skill lives now. A digital
 * human written for an earlier version names `.claude/skills/<name>/…`, which
 * moved to `.agents/skills/<name>/…` in the same place; skill folders in the
 * home folder are allowed under either name, other folders still are not.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import type { BrowserContext } from '../../../../src/main/services/ai-browser/context'

const home = vi.hoisted(() => ({ path: '' }))
vi.mock('node:os', async importOriginal => {
  const actual = await importOriginal<typeof import('node:os')>()
  const homedir = () => home.path
  return { ...actual, homedir, default: { ...actual, homedir } }
})
vi.mock('electron', () => ({ nativeImage: {} }))
vi.mock('../../../../src/main/services/agent/resolved-sdk', () => ({
  tool: (name: string, description: string, schema: unknown, handler: unknown) => ({ name, description, schema, handler }),
}))

const { buildScriptTools } = await import('../../../../src/main/services/ai-browser/tools/script')

type Handler = (args: { file: string; params?: Record<string, unknown> }) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>

let root: string
let workDir: string
const evaluateScript = vi.fn(async (script: string) => script)

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'browser-run-'))
  home.path = join(root, 'home')
  workDir = join(root, 'space')
  mkdirSync(home.path, { recursive: true })
  mkdirSync(workDir, { recursive: true })
  evaluateScript.mockClear()
})
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

function write(path: string, body: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, body)
}

function run(file: string, scriptReadRefusal?: (physical: string) => string | undefined) {
  const ctx = { getActiveViewId: () => 'view-1', workDir, evaluateScript } as unknown as BrowserContext
  const [browserRun] = buildScriptTools(ctx, scriptReadRefusal) as unknown as Array<{ handler: Handler }>
  return browserRun.handler({ file, params: {} })
}

describe('browser_run skill files', () => {
  it('runs the moved script when a digital human names the old skill folder', async () => {
    write(join(workDir, '.agents', 'skills', 'todo-list', 'index.js'), 'async () => "moved"')
    const result = await run('.claude/skills/todo-list/index.js')
    expect(result.isError).toBeUndefined()
    expect(evaluateScript).toHaveBeenCalledWith('async () => "moved"', [{}], expect.any(Number))
  })

  it('prefers a script still at the path it was asked for', async () => {
    write(join(workDir, '.claude', 'skills', 'x', 'index.js'), 'async () => "old"')
    write(join(workDir, '.agents', 'skills', 'x', 'index.js'), 'async () => "new"')
    await run('.claude/skills/x/index.js')
    expect(evaluateScript).toHaveBeenCalledWith('async () => "old"', [{}], expect.any(Number))
  })

  it('reports the asked path when the skill is not in the same place', async () => {
    write(join(home.path, '.agents', 'skills', 'x', 'index.js'), 'async () => 1')
    const result = await run('.claude/skills/x/index.js')
    expect(result.isError).toBe(true)
    expect(result.content[0].text).toContain(join(workDir, '.claude', 'skills', 'x', 'index.js'))
    expect(evaluateScript).not.toHaveBeenCalled()
  })

  it('requires the current turn to permit the final file before reading a moved script', async () => {
    const moved = join(workDir, '.agents', 'skills', 'demo', 'page.js')
    write(moved, 'fixture')
    const refuse = vi.fn(() => 'Not available in this turn.')
    const result = await run('.claude/skills/demo/page.js', refuse)
    expect(refuse).toHaveBeenCalledWith(realpathSync(moved))
    expect(result).toMatchObject({ isError: true, content: [{ text: 'Not available in this turn.' }] })
    expect(evaluateScript).not.toHaveBeenCalled()
  })

  it('checks and reads the target of an in-root alias', async () => {
    const target = join(workDir, 'page.js')
    write(target, 'fixture')
    const alias = join(workDir, 'alias.js')
    symlinkSync(target, alias)
    const permit = vi.fn(() => undefined)
    expect((await run(alias, permit)).isError).toBeUndefined()
    expect(permit).toHaveBeenCalledWith(realpathSync(target))
    expect(evaluateScript).toHaveBeenCalledWith('fixture', [{}], expect.any(Number))
  })

  it('denies a skill alias whose physical file is not in an allowed root', async () => {
    const target = join(root, 'other', 'fixture.js')
    write(target, 'fixture')
    const skill = join(home.path, '.agents', 'skills', 'demo')
    mkdirSync(skill, { recursive: true })
    const alias = join(skill, 'page.js')
    symlinkSync(target, alias)
    expect((await run(alias)).isError).toBe(true)
    expect(evaluateScript).not.toHaveBeenCalled()
  })

  it('runs a script of a skill in the home folder', async () => {
    const file = join(home.path, '.agents', 'skills', 'room-search', 'index.js')
    write(file, 'async () => 1')
    const result = await run(file)
    expect(result.isError).toBeUndefined()
    expect(evaluateScript).toHaveBeenCalledOnce()
  })

  it('still refuses a skills folder outside the workspace and the home folder', async () => {
    const file = join(root, 'elsewhere', '.agents', 'skills', 'x', 'index.js')
    write(file, 'async () => 1')
    const result = await run(file)
    expect(result.isError).toBe(true)
    expect(result.content[0].text).toContain('Path not allowed')
    expect(evaluateScript).not.toHaveBeenCalled()
  })
})
