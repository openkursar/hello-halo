import { test, expect } from '../fixtures/electron'
import { navigateToRemoteSettings, clickRemoteToggle } from '../fixtures/helpers'
import { withRemoteDesktop } from '../fixtures/acceptance-remote-lifecycle'

test.describe('Remote Access', () => {
  test.setTimeout(60000)

  test('can navigate to settings and find remote access section', async ({ window }, testInfo) => {
    await navigateToRemoteSettings(window)
    await expect(window.locator('#remote').getByRole('heading', { name: 'Remote Access', exact: true })).toBeVisible()
    await window.screenshot({ path: testInfo.outputPath('remote-section.png') })
  })

  test('can enable LAN access and get local URL', async ({ window }, testInfo) => {
    await navigateToRemoteSettings(window)
    await clickRemoteToggle(window)
    const remote = window.locator('#remote')
    await expect(remote.getByText('Local Address', { exact: true })).toBeVisible()
    await expect(remote.locator('code').filter({ hasText: /^http:\/\/(localhost|127\.0\.0\.1):/ })).toBeVisible()
    await window.screenshot({ path: testInfo.outputPath('remote-lan-enabled.png') })
  })

  test('LAN access requires login and stops serving when disabled', {
    annotation: { type: 'acceptance', description: JSON.stringify({ caseId: 'remote.access.lan', evidence: 'app-e2e', mode: 'none', variant: {} }) }
  }, async ({ electronApp, window, browser }, info) => {
    await navigateToRemoteSettings(window)
    const toggle = window.locator('#remote').getByRole('switch')
    await expect(toggle).toHaveAttribute('aria-checked', 'false')
    await withRemoteDesktop({ app: electronApp, window }, browser, async remote => {
      const url = remote.url
      await expect(toggle).toHaveAttribute('aria-checked', 'true')
      expect((await remote.page.request.get(`${url}/api/spaces`)).status()).toBe(401)
      await remote.login()
      await expect(remote.page.getByRole('button', { name: 'Conversation', exact: true }).first()).toBeVisible()
      await clickRemoteToggle(window)
      await expect(toggle).toHaveAttribute('aria-checked', 'false')
      await expect(fetch(`${url}/api/spaces`, { signal: AbortSignal.timeout(3000) })).rejects.toMatchObject({ cause: { code: 'ECONNREFUSED' } })
    }, info)
  })

  test('can enable tunnel and get public URL', async ({ window }, testInfo) => {
    await navigateToRemoteSettings(window)
    await clickRemoteToggle(window)
    const remote = window.locator('#remote')
    await expect(remote.getByText('Local Address', { exact: true })).toBeVisible()
    await remote.getByRole('button', { name: 'Turn On', exact: true }).click()
    await expect(remote.locator('code').filter({ hasText: /^https:\/\// })).toBeVisible({ timeout: 30000 })
    await expect(remote.getByRole('button', { name: 'Turn Off', exact: true })).toBeVisible()
    const image = remote.getByRole('img', { name: 'QR Code', exact: true })
    await image.scrollIntoViewIfNeeded()
    await expect(image).toBeVisible()
    expect(await image.evaluate((element: HTMLImageElement) => element.complete && element.naturalWidth > 0)).toBe(true)
    await window.screenshot({ path: testInfo.outputPath('remote-tunnel-enabled.png') })
  })

  test('shows and hides the access password', { annotation: { type: 'acceptance', description: "{\"caseId\":\"remote.access.mask\",\"evidence\":\"app-e2e\",\"mode\":\"none\",\"variant\":{}}" } }, async ({ window }, testInfo) => {
    await navigateToRemoteSettings(window)
    await clickRemoteToggle(window)
    const remote = window.locator('#remote')
    await expect(remote.getByText('Access Password', { exact: true })).toBeVisible()
    const masked = remote.locator('code').filter({ hasText: /^•+$/ })
    await expect(masked).toBeVisible()
    await remote.getByRole('button', { name: 'Show', exact: true }).click()
    await expect(masked).toHaveCount(0)
    await expect(remote.getByRole('button', { name: 'Hide', exact: true })).toBeVisible()
    await remote.getByRole('button', { name: 'Hide', exact: true }).click()
    await expect(masked).toBeVisible()
    await window.screenshot({ path: testInfo.outputPath('remote-password-masked.png') })
  })

  test('can disable remote access', async ({ window }, testInfo) => {
    await navigateToRemoteSettings(window)
    await clickRemoteToggle(window)
    const address = window.locator('#remote').getByText('Local Address', { exact: true })
    await expect(address).toBeVisible()
    await clickRemoteToggle(window)
    await expect(address).toHaveCount(0)
    await expect(window.locator('#remote').getByRole('switch')).toHaveAttribute('aria-checked', 'false')
    await window.screenshot({ path: testInfo.outputPath('remote-disabled.png') })
  })

  test('keeps the public QR code hidden while LAN access has no running tunnel', { annotation: { type: 'acceptance', description: "{\"caseId\":\"remote.access.qr-scope\",\"evidence\":\"app-e2e\",\"mode\":\"none\",\"variant\":{}}" } }, async ({ window }, testInfo) => {
    await navigateToRemoteSettings(window)
    await clickRemoteToggle(window)
    const remote = window.locator('#remote')
    await expect(remote.getByText('Local Address', { exact: true })).toBeVisible()
    await expect(remote.getByRole('button', { name: 'Turn On', exact: true })).toBeVisible()
    await expect(remote.getByRole('img', { name: 'QR Code', exact: true })).toHaveCount(0)
    await expect(remote.getByText('Scan to Access', { exact: true })).toHaveCount(0)
    await window.screenshot({ path: testInfo.outputPath('remote-lan-without-public-qr.png') })
  })
})
