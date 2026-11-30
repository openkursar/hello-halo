/**
 * A computer that never had a command-line tool, on a build that ships none:
 * preparing at startup reads and creates nothing, and the skill sync stays
 * idle until the first tool arrives. Skills left from an earlier store are
 * still cleaned up.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, writeFileSync } from 'fs'
import { join } from 'path'
import { makeTempDir, removeTree } from '../services/cli-tools/helpers'

let dir: string

function fakeManager(managedIds: string[] = []) {
  return {
    reconcileManagedToolSkill: vi.fn(async () => '/skills/tool/SKILL.md'),
    removeManagedToolSkill: vi.fn(async () => undefined),
    listManagedToolSkillIds: vi.fn(() => managedIds),
    sweepStrayToolSkills: vi.fn(async () => undefined),
    listStaleToolSkills: vi.fn(() => [] as string[]),
  }
}

async function start(manager: ReturnType<typeof fakeManager>) {
  vi.resetModules()
  const host = await import('../../../src/main/services/cli-tools')
  const presetDir = join(dir, 'preset')
  mkdirSync(presetDir)
  writeFileSync(join(presetDir, 'README.md'), 'no tools in this build\n')
  host.initCliTools({ root: join(dir, 'cli'), runtimePath: process.execPath, presetDir })
  const { createCliToolSkillStartup } = await import('../../../src/main/bootstrap/cli-tool-skills')
  const startup = createCliToolSkillStartup(join(dir, 'cli', 'skill-sync-stamp'))
  startup.attachManager(manager)
  await startup.prepareInBackground()
  await new Promise(resolve => setTimeout(resolve, 300))
  return { host, startup }
}

beforeEach(() => {
  dir = makeTempDir()
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
})

afterEach(() => {
  vi.restoreAllMocks()
  removeTree(dir)
})

describe('cli tools on a computer that has none', () => {
  it('prepares nothing and creates no tool directory until the first tool, which then gets its skill', async () => {
    const manager = fakeManager()
    const { host, startup } = await start(manager)
    expect(existsSync(join(dir, 'cli'))).toBe(false)
    expect(manager.reconcileManagedToolSkill).not.toHaveBeenCalled()
    expect((await host.getCliToolsOverview()).tools).toEqual([])
    expect(existsSync(join(dir, 'cli'))).toBe(false)

    const script = join(dir, 'hello.js')
    writeFileSync(script, 'console.log("hi")\n')
    await host.registerExternalProgram({ path: script, interpreter: 'halo-node', command: 'hello', name: 'Hello' })
    await vi.waitFor(() => expect(manager.reconcileManagedToolSkill).toHaveBeenCalledTimes(1), { timeout: 3000 })
    expect(existsSync(join(dir, 'cli', 'skill-sync-stamp'))).toBe(true)
    await startup.dispose()
  })

  it('still removes a tool skill left from an earlier store', async () => {
    const manager = fakeManager(['com.example.gone'])
    const { startup } = await start(manager)
    await vi.waitFor(() => expect(manager.removeManagedToolSkill).toHaveBeenCalledWith('com.example.gone'), { timeout: 3000 })
    await startup.dispose()
  })
})
