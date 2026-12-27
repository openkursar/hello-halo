/**
 * Skipped writes never report success — REAL config.service and REAL controller
 * with an fs.readFileSync fault injected between the controller precheck read
 * (read #1 succeeds) and saveConfig's internal read (read #2 throws). Both
 * desktop IPC updateConfig and remote HTTP setConfig report success:false
 * (code CONFIG_UNREADABLE), do not record preferences, and never overwrite
 * the file on disk.
 */

import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, readFileSync as realNodeRead } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const fsControl = vi.hoisted(() => ({ active: false, reads: 0, targetPath: '' }))

let homeDir = ''
vi.mock('node:os', async orig => {
  const real = await orig<typeof import('node:os')>()
  return { ...real, homedir: () => homeDir }
})
vi.mock('os', async orig => {
  const real = await orig<typeof import('os')>()
  return { ...real, homedir: () => homeDir }
})
vi.mock('fs', async orig => {
  const real = await orig<typeof import('fs')>()
  return {
    ...real,
    readFileSync: (...args: unknown[]) => {
      const p = String(args[0])
      if (fsControl.active && p === fsControl.targetPath) {
        fsControl.reads += 1
        if (fsControl.reads >= 2) throw new Error('simulated second-read failure')
      }
      return (real.readFileSync as (...a: unknown[]) => unknown)(...args)
    },
  }
})

type ConfigSvc = typeof import('../../../../../src/main/foundation/config.service')
let svc: ConfigSvc
let ctrl: typeof import('../../../../../src/main/controllers/config.controller')
let settings: typeof import('../../../../../src/main/services/agent/observability/observability-settings')

beforeAll(async () => {
  homeDir = mkdtempSync(join(tmpdir(), 'obs-r13-skip-'))
  svc = await import('../../../../../src/main/foundation/config.service')
  ctrl = await import('../../../../../src/main/controllers/config.controller')
  settings = await import('../../../../../src/main/services/agent/observability/observability-settings')
})

beforeEach(() => {
  fsControl.active = false
  fsControl.reads = 0
  fsControl.targetPath = svc.getConfigPath()
  settings.__resetConfigSnapshotForTests()
  svc.saveConfig({ observability: { langfuse: { enabled: true, baseUrl: 'https://lf-a.example', publicKey: 'pk', secretKey: 'sk-obs' } } } as never)
  settings.__resetConfigSnapshotForTests()
  expect(svc.isConfigUnreadable()).toBe(false)
})

afterEach(() => {
  fsControl.active = false
  // Repair read failure by reading real file once so configReadFailed flag clears.
  svc.getConfig()
  vi.restoreAllMocks()
})

describe('skipped writes never report success (precheck good, internal read fails)', () => {
  it('desktop updateConfig refuses with CONFIG_UNREADABLE and does not overwrite the file', () => {
    const realReadFileSync = realNodeRead
    const configPath = svc.getConfigPath()
    const before = realReadFileSync(configPath, 'utf8')
    const maxTurnsBefore = svc.getConfig().agent?.maxTurns

    fsControl.active = true
    fsControl.reads = 0
    const r = ctrl.updateConfig({ agent: { maxTurns: 321 } }, undefined, true)
    fsControl.active = false

    expect(fsControl.reads).toBeGreaterThanOrEqual(2) // first read OK, second threw inside saveConfig
    expect(r.success).toBe(false)
    expect(r.code).toBe('CONFIG_UNREADABLE')
    expect(realReadFileSync(configPath, 'utf8')).toBe(before) // file untouched
    expect(svc.getConfig().agent?.maxTurns).toBe(maxTurnsBefore) // preference not recorded
  })

  it('remote setConfig refuses with CONFIG_UNREADABLE (not masked success) and does not overwrite file', () => {
    const realReadFileSync = realNodeRead
    const configPath = svc.getConfigPath()
    const before = realReadFileSync(configPath, 'utf8')

    fsControl.active = true
    fsControl.reads = 0
    const r = ctrl.setConfig({ observability: { langfuse: { enabled: false } } })
    fsControl.active = false

    expect(fsControl.reads).toBeGreaterThanOrEqual(2)
    expect(r.success).toBe(false)
    expect(r.code).toBe('CONFIG_UNREADABLE')
    expect(realReadFileSync(configPath, 'utf8')).toBe(before)
    expect(svc.getConfig().observability?.langfuse?.enabled).toBe(true) // toggle not persisted
  })

  it('unguarded startup saveConfig (non-strict) still skips silently without throwing', () => {
    fsControl.active = true
    fsControl.reads = 1 // fail the very next read inside saveConfig
    expect(() => svc.saveConfig({ agent: { maxTurns: 888 } } as never)).not.toThrow()
    fsControl.active = false
    expect(svc.getConfig().agent?.maxTurns).not.toBe(888)
  })
})
