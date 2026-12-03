import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const native = vi.hoisted(() => ({
  isPackaged: true,
  isInApplicationsFolder: vi.fn(),
  getLoginItemSettings: vi.fn(),
  setLoginItemSettings: vi.fn(),
}))
vi.mock('electron', () => ({ app: native }))
vi.mock('../../../src/main/foundation/credential-safety', () => ({ isCredentialAtRestSafe: () => false }))

import { applyAutoLaunchDefault, getAutoLaunch, getConfig, getConfigPath, saveConfig, setAutoLaunch } from '../../../src/main/foundation/config.service'

const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
const execPath = Object.getOwnPropertyDescriptor(process, 'execPath')!
let enabled: boolean

function boot(): void {
  applyAutoLaunchDefault(getConfig().system)
}

beforeEach(() => {
  vi.stubEnv('HALO_DATA_DIR', join(globalThis.__HALO_TEST_DIR__, '.halo'))
  vi.stubEnv('HALO_SERVER_MODE', '')
  vi.stubEnv('HALO_E2E_TEST', '')
  Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' })
  native.isPackaged = true
  enabled = false
  native.isInApplicationsFolder.mockReset().mockReturnValue(true)
  native.getLoginItemSettings.mockReset().mockImplementation(() => ({ openAtLogin: enabled, executableWillLaunchAtLogin: enabled }))
  native.setLoginItemSettings.mockReset().mockImplementation(({ openAtLogin }) => { enabled = openAtLogin })
})
afterEach(() => {
  Object.defineProperty(process, 'platform', platform)
  Object.defineProperty(process, 'execPath', execPath)
  vi.unstubAllEnvs()
})

it.each(['fresh', 'upgrade'])('enables the %s profile once and leaves later OS opt-outs alone', profile => {
  if (profile === 'upgrade') saveConfig({ system: { autoLaunch: false }, appearance: { theme: 'dark' } })
  boot()
  expect(native.setLoginItemSettings.mock.calls).toEqual([[{ openAtLogin: true, openAsHidden: true }]])
  expect(getConfig().system).toMatchObject({ autoLaunch: true, autoLaunchDefaultApplied: true })
  if (profile === 'upgrade') expect(getConfig().appearance.theme).toBe('dark')
  enabled = false
  native.getLoginItemSettings.mockClear()
  boot()
  expect(native.getLoginItemSettings).not.toHaveBeenCalled()
  expect(native.setLoginItemSettings).toHaveBeenCalledTimes(1)
  expect(getAutoLaunch()).toBe(false)
})

it('leaves an existing login item as registered even if the old preference says off', () => {
  enabled = true
  boot()
  expect(native.setLoginItemSettings).not.toHaveBeenCalled()
  expect(getConfig().system).toEqual({ autoLaunch: true, autoLaunchDefaultApplied: true })
})

it('honors an explicit choice made before deferred startup and survives a stale settings save', () => {
  const old = getConfig().system
  setAutoLaunch(false)
  saveConfig({ system: old })
  boot()
  expect(native.setLoginItemSettings.mock.calls.map(([settings]) => settings.openAtLogin)).toEqual([false])
  expect(getConfig().system.autoLaunchDefaultApplied).toBe(true)
})

it('uses the effective Windows startup approval, including when the executable path contains spaces', () => {
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
  const executable = 'C:\\Program Files\\Halo\\Halo.exe'
  Object.defineProperty(process, 'execPath', { ...execPath, value: executable })
  native.getLoginItemSettings.mockImplementation(() => ({ openAtLogin: true, executableWillLaunchAtLogin: enabled }))
  boot()
  expect(native.isInApplicationsFolder).not.toHaveBeenCalled()
  expect(native.getLoginItemSettings).toHaveBeenCalledWith({ path: `"${executable}"` })
  expect(enabled).toBe(true)
  enabled = false
  boot()
  expect(getAutoLaunch()).toBe(false)
  expect(native.setLoginItemSettings).toHaveBeenCalledTimes(1)
})

it.each(['dev', 'e2e', 'server', 'linux', 'outside Applications'])('does not register or consume the default in %s', mode => {
  if (mode === 'dev') native.isPackaged = false
  if (mode === 'e2e') vi.stubEnv('HALO_E2E_TEST', '1')
  if (mode === 'server') vi.stubEnv('HALO_SERVER_MODE', 'true')
  if (mode === 'linux') Object.defineProperty(process, 'platform', { ...platform, value: 'linux' })
  if (mode === 'outside Applications') native.isInApplicationsFolder.mockReturnValue(false)
  boot()
  expect(native.getLoginItemSettings).not.toHaveBeenCalled()
  expect(native.setLoginItemSettings).not.toHaveBeenCalled()
  expect(existsSync(getConfigPath())).toBe(false)
})

it.each(['read throws', 'write throws', 'requires approval'])('does not retry or report an enabled login item when the OS %s', outcome => {
  if (outcome === 'read throws') native.getLoginItemSettings.mockImplementation(() => { throw new Error('unavailable') })
  if (outcome === 'write throws') native.setLoginItemSettings.mockImplementation(() => { throw new Error('denied') })
  if (outcome === 'requires approval') native.setLoginItemSettings.mockImplementation(() => {})
  boot()
  expect(getConfig().system).toEqual({ autoLaunch: false, autoLaunchDefaultApplied: true })
  native.getLoginItemSettings.mockClear()
  native.setLoginItemSettings.mockClear()
  boot()
  expect(native.getLoginItemSettings).not.toHaveBeenCalled()
  expect(native.setLoginItemSettings).not.toHaveBeenCalled()
})

it.each(['unreadable', 'unwritable'])('leaves the OS alone when configuration is %s', problem => {
  if (problem === 'unreadable') writeFileSync(getConfigPath(), '{broken')
  else mkdirSync(`${getConfigPath()}.tmp`)
  boot()
  expect(native.getLoginItemSettings).not.toHaveBeenCalled()
  expect(native.setLoginItemSettings).not.toHaveBeenCalled()
  if (problem === 'unreadable') expect(readFileSync(getConfigPath(), 'utf8')).toBe('{broken')
})
