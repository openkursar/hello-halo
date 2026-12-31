/**
 * Git Bash Service Unit Tests
 *
 * Covers availability resolution so skipped setup does not mask a later real install.
 */

import { describe, it, expect, vi } from 'vitest'
import fs from 'fs'
import path from 'path'
import { resolveGitBashAvailability } from '../../../src/main/services/git-bash'

function withWindowsPlatform(test: () => void) {
  const originalEnv = { ...process.env }
  const resources = Object.getOwnPropertyDescriptor(process, 'resourcesPath')
  vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
  Object.defineProperty(process, 'resourcesPath', { configurable: true, value: path.join(globalThis.__HALO_TEST_DIR__, '应用 resources') })
  delete process.env.CLAUDE_CODE_GIT_BASH_PATH
  process.env.PATH = ''
  const exists = fs.existsSync
  vi.spyOn(fs, 'existsSync').mockImplementation(file => String(file).startsWith(globalThis.__HALO_TEST_DIR__) && exists(file))
  try {
    test()
  } finally {
    process.env = originalEnv
    if (resources) Object.defineProperty(process, 'resourcesPath', resources)
    else Reflect.deleteProperty(process, 'resourcesPath')
    vi.restoreAllMocks()
  }
}

describe('Git Bash Service', () => {
  describe('resolveGitBashAvailability', () => {
    it('uses the installed application shell without persisting its path across builds', () => {
      withWindowsPlatform(() => {
        const shell = path.join(process.resourcesPath, 'git-bash', 'bin', 'bash.exe')
        for (const file of ['bin/bash.exe', 'usr/bin/bash.exe', 'usr/bin/sh.exe', 'usr/bin/msys-2.0.dll', 'cmd/git.exe', 'mingw64/bin/git.exe']) {
          const target = path.join(process.resourcesPath, 'git-bash', file)
          fs.mkdirSync(path.dirname(target), { recursive: true })
          fs.writeFileSync(target, '')
        }
        const partial = path.join(globalThis.__HALO_TEST_DIR__, '.halo', 'git-bash', 'bin', 'bash.exe')
        fs.mkdirSync(path.dirname(partial), { recursive: true })
        fs.writeFileSync(partial, '')
        expect(resolveGitBashAvailability({ gitBash: { installed: true, path: partial } }).path).toBe(shell)
        const save = vi.fn()
        for (const config of [{}, { gitBash: { skipped: true } }]) {
          expect(resolveGitBashAvailability(config, save)).toMatchObject({
            path: shell, available: true, mockMode: false, needsSetup: false
          })
          process.env.CLAUDE_CODE_GIT_BASH_PATH = shell
        }
        expect(save).not.toHaveBeenCalled()
        const previous = path.join(globalThis.__HALO_TEST_DIR__, 'old shell.exe')
        fs.writeFileSync(previous, '')
        expect(resolveGitBashAvailability({ gitBash: { installed: true, path: previous } }, save).path).toBe(previous)
        expect(save).not.toHaveBeenCalled()
      })
    })

    it('uses a real system Git Bash even after the user previously skipped setup', () => {
      withWindowsPlatform(() => {
        process.env.CLAUDE_CODE_GIT_BASH_PATH = path.join(globalThis.__HALO_TEST_DIR__, 'mock-bash', 'bin', 'bash.cmd')
        process.env.PROGRAMFILES = path.join(globalThis.__HALO_TEST_DIR__, 'missing-program-files')
        process.env['PROGRAMFILES(X86)'] = path.join(globalThis.__HALO_TEST_DIR__, 'missing-program-files-x86')
        process.env.LOCALAPPDATA = path.join(globalThis.__HALO_TEST_DIR__, 'local-app-data')
        process.env.PATH = ''

        const gitDir = path.join(process.env.LOCALAPPDATA, 'Programs', 'Git', 'bin')
        const bashPath = path.join(gitDir, 'bash.exe')
        fs.mkdirSync(gitDir, { recursive: true })
        fs.writeFileSync(bashPath, '')

        const persistConfig = vi.fn()
        const status = resolveGitBashAvailability({
          gitBash: {
            installed: false,
            path: null,
            skipped: true
          }
        }, persistConfig)

        expect(status).toMatchObject({
          available: true,
          needsSetup: false,
          mockMode: false,
          path: bashPath,
          source: 'system',
          configUpdated: true
        })
        expect(persistConfig).toHaveBeenCalledWith({
          installed: true,
          path: bashPath,
          skipped: false
        })
      })
    })

    it('keeps mock mode only when skipped setup and no real Git Bash exists', () => {
      withWindowsPlatform(() => {
        process.env.CLAUDE_CODE_GIT_BASH_PATH = path.join(globalThis.__HALO_TEST_DIR__, 'mock-bash', 'bin', 'bash.cmd')
        process.env.PROGRAMFILES = path.join(globalThis.__HALO_TEST_DIR__, 'missing-program-files')
        process.env['PROGRAMFILES(X86)'] = path.join(globalThis.__HALO_TEST_DIR__, 'missing-program-files-x86')
        process.env.LOCALAPPDATA = path.join(globalThis.__HALO_TEST_DIR__, 'missing-local-app-data')
        process.env.PATH = ''

        const persistConfig = vi.fn()
        const status = resolveGitBashAvailability({
          gitBash: {
            installed: false,
            path: null,
            skipped: true
          }
        }, persistConfig)

        expect(status).toMatchObject({
          available: true,
          needsSetup: false,
          mockMode: true,
          path: null,
          source: 'mock'
        })
        expect(persistConfig).not.toHaveBeenCalled()
      })
    })
  })
})
