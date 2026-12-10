/**
 * Unit Tests: services/agent/pi — executable resolution and version probe.
 *
 * `resolvePiExecutable` takes the environment as parameters, so the search
 * order (override → PATH → well-known install locations) is tested against
 * real fixture directories without touching the developer machine.
 */

import { describe, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import path from 'path'
import { probePiVersion, resolvePiExecutable } from '../../../../../src/main/services/agent/pi/resolve'
import { resolvePiModel, PI_PROVIDER } from '../../../../../src/main/services/agent/pi/routing'

let dirCounter = 0

function fixtureDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(path.join(tmpdir(), `pi-resolve-test-${dirCounter++}-`))
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

describe('resolvePiExecutable', () => {
  it('prefers the HALO_PI_PATH override', () => {
    const { dir, cleanup } = fixtureDir()
    try {
      const override = path.join(dir, 'custom-pi')
      writeFileSync(override, '#!/bin/sh\n')
      const found = resolvePiExecutable('linux', { pathEnv: '/nonexistent', homeDir: dir, haloPiPath: override })
      expect(found).toBe(override)
    } finally {
      cleanup()
    }
  })

  it('falls back to a well-known installer location when PATH has no pi', () => {
    const { dir, cleanup } = fixtureDir()
    try {
      const binDir = path.join(dir, '.pi', 'agent', 'bin')
      mkdirSync(binDir, { recursive: true })
      const pi = path.join(binDir, 'pi')
      writeFileSync(pi, '#!/bin/sh\n')
      const found = resolvePiExecutable('linux', { pathEnv: '/nonexistent', homeDir: dir })
      expect(found).toBe(pi)
    } finally {
      cleanup()
    }
  })

  it('finds pi on PATH before falling back to well-known locations', () => {
    const { dir, cleanup } = fixtureDir()
    try {
      const pathDir = path.join(dir, 'npm-global')
      mkdirSync(pathDir, { recursive: true })
      const onPath = path.join(pathDir, 'pi')
      writeFileSync(onPath, '#!/bin/sh\n')

      const binDir = path.join(dir, '.pi', 'agent', 'bin')
      mkdirSync(binDir, { recursive: true })
      writeFileSync(path.join(binDir, 'pi'), '#!/bin/sh\n')

      const found = resolvePiExecutable('linux', { pathEnv: pathDir, homeDir: dir })
      expect(found).toBe(onPath)
    } finally {
      cleanup()
    }
  })

  it('accepts pi.exe on Windows PATH entries', () => {
    const { dir, cleanup } = fixtureDir()
    try {
      const pathDir = path.join(dir, 'bin')
      mkdirSync(pathDir, { recursive: true })
      const pi = path.join(pathDir, 'pi.exe')
      writeFileSync(pi, 'MZ')
      const found = resolvePiExecutable('win32', { pathEnv: pathDir, homeDir: dir })
      expect(found).toBe(pi)
    } finally {
      cleanup()
    }
  })

  it('returns null when nothing is installed', () => {
    const { dir, cleanup } = fixtureDir()
    try {
      // An empty well-known list keeps the developer machine's own pi install
      // out of this assertion.
      expect(resolvePiExecutable('linux', { pathEnv: '/nonexistent', homeDir: dir, wellKnownDirs: [] })).toBeNull()
    } finally {
      cleanup()
    }
  })

  it('a dangling override falls through to the normal search', () => {
    const { dir, cleanup } = fixtureDir()
    try {
      const binDir = path.join(dir, '.pi', 'agent', 'bin')
      mkdirSync(binDir, { recursive: true })
      const pi = path.join(binDir, 'pi')
      writeFileSync(pi, '#!/bin/sh\n')
      const found = resolvePiExecutable('linux', {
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

  it('pins the anthropic provider for the loopback router', () => {
    expect(PI_PROVIDER).toBe('anthropic')
  })
})
