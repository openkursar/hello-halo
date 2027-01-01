import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from '../fixtures/acceptance-app'
import { captureEngineSetup, engineSetupVisualOutput } from '../fixtures/engine-setup'
import { navigateToSettings } from '../fixtures/helpers'

test.use({
  isolatedPath: true,
  electronEnvironment: {
    forProfile(profile) {
      const file = join(profile, 'pi')
      if (!existsSync(file)) {
        writeFileSync(file, '#!/bin/sh\necho "$1" >> "$HOME/pi-probes"\necho 1.8.0\n', { mode: 0o755 })
      }
      return { HALO_PI_PATH: file }
    },
  },
})

const binding = { annotation: { type: 'acceptance', description: JSON.stringify({
  caseId: 'models.engines.pi-setup', evidence: 'app-e2e', mode: 'none',
}) } }

test('connect a local Pi installation and recover a moved executable', binding, async ({ acceptanceApp, window }) => {
  const { profile } = acceptanceApp
  const config = () => JSON.parse(readFileSync(join(profile, '.halo', 'config.json'), 'utf8')).agent
  const probes = join(profile, 'pi-probes')
  const file = join(profile, 'pi')
  const moved = join(profile, 'moved pi')
  await navigateToSettings(window)
  const card = window.getByRole('group', { name: 'Pi', exact: true })
  await expect(card.getByText(/choose Pi in a conversation/)).toBeVisible()
  await card.getByRole('button', { name: 'Set up Pi' }).click()
  if (engineSetupVisualOutput) await captureEngineSetup(window, 'pi', async () => card)
  await card.getByRole('button', { name: 'Scan for installations' }).click()
  await expect(card.getByText(file, { exact: true })).toBeVisible()
  expect(existsSync(probes)).toBe(false)
  await card.getByRole('button', { name: 'Connect', exact: true }).click()
  await expect(card.getByText(/Pi 1\.8\.0/)).toBeVisible()
  expect(config()).toMatchObject({ sdkEngine: 'halo', piRuntime: { selectedPath: file } })
  await expect(card.getByRole('radio')).toHaveCount(0)
  const restarted = await acceptanceApp.restart()
  await navigateToSettings(restarted)
  const saved = restarted.getByRole('group', { name: 'Pi', exact: true })
  await saved.getByRole('button', { name: 'Set up Pi' }).click()
  await expect(saved.getByText(/Pi 1\.8\.0/)).toBeVisible()
  expect(readFileSync(probes, 'utf8').trim()).toBe('--version')
  renameSync(file, moved)
  await restarted.reload()
  await navigateToSettings(restarted)
  await saved.getByRole('button', { name: 'Set up Pi' }).click()
  await expect(saved.getByRole('alert')).toBeVisible()
  await saved.getByText('Enter path manually').click()
  await saved.getByLabel('Pi executable path').fill(moved)
  await saved.getByRole('button', { name: 'Connect', exact: true }).click()
  await expect.poll(() => config().piRuntime.selectedPath).toBe(moved)
  await expect(saved.getByRole('alert')).toBeHidden()
  expect(config().sdkEngine).toBe('halo')
})
