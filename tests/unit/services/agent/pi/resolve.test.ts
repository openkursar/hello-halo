import { describe, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import path from 'path'
import { probePiVersion, findPiInstallations, piCommand, selectedPiExecutable, checkPiInstallation } from '../../../../../src/main/services/agent/pi/resolve'
import { resolvePiModel, PI_PROVIDER } from '../../../../../src/main/services/agent/pi/routing'

let dirCounter = 0

function fixtureDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(path.join(tmpdir(), `pi-resolve-test-${dirCounter++}-`))
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

describe('findPiInstallations', () => {
  it('prefers the HALO_PI_PATH override', async () => {
    const { dir, cleanup } = fixtureDir()
    try {
      const override = path.join(dir, 'custom-pi')
      writeFileSync(override, '#!/bin/sh\n')
      const [found] = await findPiInstallations('linux', { pathEnv: '/nonexistent', homeDir: dir, haloPiPath: override })
      expect(found).toBe(override)
    } finally {
      cleanup()
    }
  })

  it('falls back to a well-known installer location when PATH has no pi', async () => {
    const { dir, cleanup } = fixtureDir()
    try {
      const binDir = path.join(dir, '.pi', 'agent', 'bin')
      mkdirSync(binDir, { recursive: true })
      const pi = path.join(binDir, 'pi')
      writeFileSync(pi, '#!/bin/sh\n')
      const [found] = await findPiInstallations('linux', { pathEnv: '/nonexistent', homeDir: dir, haloPiPath: '', wellKnownDirs: [binDir] })
      expect(found).toBe(pi)
    } finally {
      cleanup()
    }
  })

  it('finds pi on PATH before falling back to well-known locations', async () => {
    const { dir, cleanup } = fixtureDir()
    try {
      const pathDir = path.join(dir, 'npm-global')
      mkdirSync(pathDir, { recursive: true })
      const onPath = path.join(pathDir, 'pi')
      writeFileSync(onPath, '#!/bin/sh\n')

      const binDir = path.join(dir, '.pi', 'agent', 'bin')
      mkdirSync(binDir, { recursive: true })
      writeFileSync(path.join(binDir, 'pi'), '#!/bin/sh\n')

      const [found] = await findPiInstallations('linux', { pathEnv: pathDir, homeDir: dir, haloPiPath: '' })
      expect(found).toBe(onPath)
    } finally {
      cleanup()
    }
  })

  it('accepts pi.exe on Windows PATH entries', async () => {
    const { dir, cleanup } = fixtureDir()
    try {
      const pathDir = path.join(dir, 'bin')
      mkdirSync(pathDir, { recursive: true })
      const pi = path.join(pathDir, 'pi.exe')
      writeFileSync(pi, 'MZ')
      const [found] = await findPiInstallations('win32', { pathEnv: pathDir, homeDir: dir, haloPiPath: '' })
      expect(found).toBe(pi)
    } finally {
      cleanup()
    }
  })

  it('returns an empty list when nothing is installed', async () => {
    const { dir, cleanup } = fixtureDir()
    try {
      // An empty well-known list keeps the developer machine's own pi install
      // out of this assertion.
      expect(await findPiInstallations('linux', { pathEnv: '.', homeDir: dir, haloPiPath: '', wellKnownDirs: [] })).toEqual([])
    } finally {
      cleanup()
    }
  })

  it('a dangling override falls through to the normal search', async () => {
    const { dir, cleanup } = fixtureDir()
    try {
      const binDir = path.join(dir, '.pi', 'agent', 'bin')
      mkdirSync(binDir, { recursive: true })
      const pi = path.join(binDir, 'pi')
      writeFileSync(pi, '#!/bin/sh\n')
      const [found] = await findPiInstallations('linux', {
        pathEnv: '/nonexistent',
        homeDir: dir,
        haloPiPath: path.join(dir, 'missing-pi'),
      })
      expect(found).toBe(pi)
    } finally {
      cleanup()
    }
  })
})

describe('local installation selection', () => {
  it.skipIf(process.platform === 'win32')('never runs a candidate on discovery or re-runs a saved one for status', async () => {
    const { dir, cleanup } = fixtureDir()
    try {
      const file = path.join(dir, 'pi')
      const log = path.join(dir, 'probes')
      writeFileSync(file, '#!/bin/sh\necho "$1" >> "' + log + '"\necho 1.8.0\n', { mode: 0o755 })
      const paths = await findPiInstallations('linux', { pathEnv: dir, wellKnownDirs: [dir], haloPiPath: '' })
      expect(paths).toEqual([file])
      const selected = await checkPiInstallation(file)
      expect(selected?.version).toBe('1.8.0')
      expect(await selectedPiExecutable(selected!)).toBe(file)
      expect(await selectedPiExecutable(selected!)).toBe(file)
      expect(readFileSync(log, 'utf8')).toBe('--version\n')
      writeFileSync(file, 'changed')
      expect(await selectedPiExecutable(selected!)).toBeNull()
      rmSync(file)
      expect(await selectedPiExecutable(selected!)).toBeNull()
      expect(await checkPiInstallation(dir)).toBeNull()
      expect(await checkPiInstallation('pi')).toBeNull()
    } finally { cleanup() }
  })

  it('quotes Windows shims and rejects command expansion for both probe and launch', () => {
    const shim = 'C:\\Program Files\\pi.cmd'
    expect(piCommand(shim, ['--version'], 'win32').args.at(-1)).toBe('""' + shim + '" "--version""')
    expect(() => piCommand(shim, ['--model', '%PATH%'], 'win32')).toThrow()
    expect(piCommand('pi.exe', ['--version'], 'win32').windowsVerbatimArguments).toBe(false)
  })
})

describe('probePiVersion', () => {
  it('parses a semver from pi --version output', async () => {
    const version = await probePiVersion('/fake/pi', async () => ({ stdout: '1.8.0\n', code: 0 }))
    expect(version).toBe('1.8.0')
  })

  it('returns null when the binary fails', async () => {
    expect(await probePiVersion('/fake/pi', async () => ({ stdout: '', code: 1 }))).toBeNull()
    expect(await probePiVersion('/fake/pi', async () => { throw new Error('ENOENT') })).toBeNull()
    expect(await probePiVersion('/fake/pi', async () => ({ stdout: 'garbage', code: 0 }))).toBeNull()
  })
})

describe('resolvePiModel', () => {
  it('sends the credential model verbatim', () => {
    expect(resolvePiModel('opt-model', 'cred-model')).toEqual({ model: 'cred-model', fellBack: false })
    expect(resolvePiModel('opt-model', undefined)).toEqual({ model: 'opt-model', fellBack: false })
  })

  it('falls back when no model is named', () => {
    const saved = process.env.HALO_PI_DEFAULT_MODEL
    delete process.env.HALO_PI_DEFAULT_MODEL
    try {
      expect(resolvePiModel(undefined, undefined)).toEqual({ model: 'claude-sonnet-4-20250514', fellBack: true })
    } finally {
      if (saved !== undefined) process.env.HALO_PI_DEFAULT_MODEL = saved
    }
  })

  it('keeps router credentials separate from the built-in provider', () => {
    expect(PI_PROVIDER).not.toBe('anthropic')
  })
})
