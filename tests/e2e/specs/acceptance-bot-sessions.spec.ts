import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { HaloAPI } from '../../../src/preload'
import { test, expect } from '../fixtures/acceptance-app'
import { managementAcceptance, openManagedPerson, seedManagedPerson } from '../fixtures/acceptance-management'

const product = resolve('product.json')
if (!process.env.HALO_E2E_PACKAGED_APP && existsSync(product)) test.use({ productConfigPath: product })

test('read and switch bot conversations from both entry points', managementAcceptance('channels.conversations.browse'), async ({ acceptanceApp }) => {
  const name = 'Studio assistant'
  const { id: appId } = await seedManagedPerson(acceptanceApp.window, name)
  const bound = await acceptanceApp.window.evaluate(appId => (window as unknown as { halo: HaloAPI }).halo.imChannelsCreateInstance({
    id: 'studio', type: 'wecom-bot', enabled: false, appId, config: { botId: 'studio', secret: 'fixture' },
    replyScope: 'all', owners: [], permissionEnabled: false,
  }), appId)
  expect(bound.success).toBe(true)

  const page = await acceptanceApp.restart(profile => {
    const runs = join(profile, '.halo', 'temp', '.halo', 'apps', appId, 'runs')
    mkdirSync(runs, { recursive: true })
    const sessions = ['Avery', 'Blair'].map((displayName, index) => {
      const lastActiveAt = Date.now() - (index + 1) * 60000
      const text = `Meeting notes for ${displayName}`
      const message = { role: 'assistant', content: [{ type: 'text', text }] }
      const line = { _ts: new Date(lastActiveAt).toISOString(), type: 'assistant', message }
      writeFileSync(join(runs, `chat-wecom-bot-direct-${displayName}.jsonl`), JSON.stringify(line) + '\n')
      return { appId, channel: 'wecom-bot', source: 'im', instanceId: 'studio', chatType: 'direct', chatId: displayName,
        displayName, lastActiveAt, messageCount: 1, proactive: false }
    })
    writeFileSync(join(profile, '.halo', 'im-sessions.json'), JSON.stringify(sessions))
  })
  await openManagedPerson(page, name)
  const device = await page.context().newCDPSession(page)
  const resize = (width: number) => device.send('Emulation.setDeviceMetricsOverride', { width, height: 844, deviceScaleFactor: 1, mobile: false })
  const contact = (name: string) => page.locator('div[role="button"]').filter({ has: page.getByText(name, { exact: true }) })
  const notes = (name: string) => page.locator('[data-message-id]').filter({ hasText: `Meeting notes for ${name}` })
  const back = page.getByRole('button', { name: 'Back', exact: true }).last()
  for (const entry of ['IM / Remote', 'Capabilities and settings']) {
    await resize(390)
    await page.getByRole('button', { name: entry, exact: true }).click()
    if (entry === 'Capabilities and settings') {
      await page.locator('section[aria-label="Bot Access"]').getByRole('button', { name: /2 contacts/ }).click()
    }
    await expect(contact('Blair')).toBeVisible()
    await expect(notes('Avery')).toBeHidden()
    await resize(640)
    await expect(notes('Avery')).toBeVisible()
    await expect(contact('Blair')).toBeVisible()
    await resize(390)
    const more = contact('Blair').getByTitle('More')
    await more.press('Enter')
    await expect(contact('Blair').getByRole('button', { name: 'Rename' })).toBeVisible()
    await expect(contact('Avery')).toBeVisible()
    await more.press('Enter')
    await contact('Blair').press('Enter')
    await expect(contact('Avery')).toBeHidden()
    await expect(notes('Blair')).toBeVisible()
    await expect(notes('Avery')).toBeHidden()
    await page.keyboard.press('Tab')
    await expect(back).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(notes('Blair')).toBeHidden()
    await expect(contact('Blair')).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(more).toBeFocused()
    await contact('Avery').getByText('Avery', { exact: true }).click()
    await expect(notes('Avery')).toBeVisible()
    await expect(notes('Blair')).toBeHidden()
    await back.click()
    await expect(contact('Avery')).toBeVisible()
    await expect(contact('Avery')).not.toBeFocused()
    await resize(640)
    await contact('Blair').getByText('Blair', { exact: true }).click()
    await expect(notes('Blair')).toBeVisible()
    await expect(contact('Avery').getByRole('checkbox')).not.toBeChecked()
    await expect(contact('Blair').getByRole('checkbox')).not.toBeChecked()
    await resize(639)
    await expect(contact('Blair')).toBeHidden()
    await expect(notes('Blair')).toBeVisible()
  }
})
