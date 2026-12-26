import { expect, test } from '@playwright/test'
import { serveDeviceDirectory } from '../fixtures/acceptance-device-directory'

test.use({ channel: 'chrome', locale: 'en-US', viewport: { width: 390, height: 844 } })

test('switch desktops from ordinary Web using only a prefixed third-party directory', {
  annotation: { type: 'acceptance', description: JSON.stringify({
    caseId: 'relay.browser.directory-third-party', evidence: 'ui', mode: 'scripted', variant: {},
  }) },
}, async ({ page }) => {
  const provider = await serveDeviceDirectory()
  const openDirectory = async (name: string) => {
    await expect(page).toHaveURL(provider.url)
    await expect(page.getByText(`Workspace ${name}`, { exact: true })).toBeVisible()
    await page.locator('header button:has(.lucide-monitor)').click()
    await expect(page.getByRole('button', { name: new RegExp(`${name}.*Current`) })).toBeVisible()
    await expect(page.locator('#add-device, button[aria-label^="Remove "]')).toHaveCount(0)
  }
  try {
    await page.goto(provider.url)
    await openDirectory('Alpha')
    await page.getByRole('button', { name: /Beta/ }).click()
    await openDirectory('Beta')
    provider.rejectNextSelection()
    const alpha = page.getByRole('button', { name: /Alpha/ })
    await alpha.click()
    await expect(page.getByRole('alert')).toBeVisible()
    await expect(page.getByRole('button', { name: /Beta.*Current/ })).toBeVisible()
    await page.reload()
    await openDirectory('Beta')
    await alpha.click()
    await openDirectory('Alpha')
    expect(provider.selections).toEqual([{ deviceId: 'desktop-b' }, { deviceId: 'desktop-a' }, { deviceId: 'desktop-a' }])
    expect(provider.documents).toEqual(['desktop-a', 'desktop-b', 'desktop-b', 'desktop-a'])
    expect(provider.unexpected).toEqual([])
  } finally { provider.close() }
})
