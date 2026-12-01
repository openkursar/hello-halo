import type { HaloAPI } from '../../../src/preload'
import { test, expect } from '../fixtures/acceptance-app'
import { openManagedConversation } from '../fixtures/acceptance-management'
import { captureEngineSetup, engineSetupVisualOutput, listOptionsInline } from '../fixtures/engine-setup'
import { navigateToSettings } from '../fixtures/helpers'

test.setTimeout(180000)

test('engine picker and setup card diagnostic screenshots', async ({ window }) => {
  test.skip(!engineSetupVisualOutput, 'Set HALO_ENGINE_SETUP_VISUAL_OUTPUT to take engine setup screenshots')
  const title = 'Engine setup screenshots'
  const created = await window.evaluate(title => (globalThis as unknown as { halo: HaloAPI }).halo.createConversation('halo-temp', title), title)
  expect(created.success).toBe(true)
  await window.reload()
  await openManagedConversation(window, title, 'halo-temp', { empty: true })

  await captureEngineSetup(window, 'conversation-engine-picker', async () => {
    await window.keyboard.press('Escape')
    await window.getByRole('button', { name: 'gpt-4o', exact: true }).first().click()
    const advanced = window.getByRole('button', { name: 'Advanced', exact: true }).last()
    if (await advanced.getAttribute('aria-expanded') !== 'true') await advanced.click()
    const picker = window.getByLabel('Conversation engine', { exact: true })
    await expect(picker).toBeEnabled()
    await listOptionsInline(picker)
    return picker
  })
  await window.keyboard.press('Escape')

  await navigateToSettings(window)
  for (const name of ['Codex', 'Claude Code']) {
    await captureEngineSetup(window, `${name === 'Codex' ? 'codex' : 'claude-code'}-setup-card`, async () => {
      const panel = window.getByRole('region', { name: `${name} setup`, exact: true })
      if (!await panel.isVisible()) {
        await window.locator('#advanced').scrollIntoViewIfNeeded()
        await window.getByRole('button', { name: `Set up ${name}`, exact: true }).click()
      }
      await expect(panel.getByRole('button', { name: 'Scan for installations', exact: true })).toBeVisible()
      return window.getByRole('group', { name, exact: true })
    })
  }
})
