import { expect, test } from '@playwright/test'
import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { cleanupTestConfigDir, createTestConfigDir, getAppEntryPath, launchElectronApp } from '../fixtures/electron'
import { navigateToChat, navigateToSettings } from '../fixtures/helpers'

const observer = fileURLToPath(new URL('../fixtures/login-item.cjs', import.meta.url))

test('the startup switch reflects the login item changed in Halo or outside the app', {
  annotation: { type: 'acceptance', description: JSON.stringify({ caseId: 'settings.start-at-login.switch', evidence: 'integration', mode: 'none', variant: {} }) },
}, async () => {
  test.skip(process.platform !== 'darwin' && process.platform !== 'win32', 'Desktop login items require macOS or Windows')
  const entry = getAppEntryPath()
  const profile = createTestConfigDir(entry, [])
  const file = join(profile, 'login-item.json')
  const state = () => JSON.parse(readFileSync(file, 'utf8')) as { enabled: boolean; writes: boolean[] }
  writeFileSync(file, JSON.stringify({ enabled: true, writes: [] }))
  const app = await launchElectronApp(entry, profile, { bootstrapObserver: observer, env: { HALO_E2E_LOGIN_ITEM: file } })
  try {
    const window = await app.firstWindow()
    await navigateToSettings(window)
    const toggle = window.locator('#system').getByText('Automatically run Halo when system starts', { exact: true }).locator('../..').getByRole('switch')
    await expect(toggle).toHaveAttribute('aria-checked', 'true')
    expect(state().writes).toEqual([])
    await toggle.click()
    await expect.poll(state).toEqual({ enabled: false, writes: [false] })
    await expect(toggle).toHaveAttribute('aria-checked', 'false')
    await toggle.click()
    await expect.poll(state).toEqual({ enabled: true, writes: [false, true] })

    await navigateToChat(window)
    const reads = () => statSync(`${file}.reads`).size
    const beforeReopening = reads()
    writeFileSync(file, JSON.stringify({ enabled: false, registered: process.platform === 'win32', writes: state().writes }))
    await navigateToSettings(window)
    await expect.poll(reads).toBeGreaterThan(beforeReopening)
    await expect(toggle).toHaveAttribute('aria-checked', 'false')
    expect(state().writes).toEqual([false, true])
  } finally {
    await app.close()
    cleanupTestConfigDir(profile)
  }
})
