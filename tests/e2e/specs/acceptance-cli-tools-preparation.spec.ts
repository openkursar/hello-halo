import type { ElectronApplication } from '@playwright/test'
import { fileURLToPath } from 'node:url'
import type { CliCatalogTool } from '../../../src/shared/store/store-types'
import type { CliPackagePreviewView, CliToolsOverview } from '../../../src/shared/types/cli-tools'
import { expect, test } from '../fixtures/acceptance-app'
import { navigateToApps } from '../fixtures/helpers'
import { screenshots } from '../fixtures/cli-tools-screenshots'

const id = 'com.example.reports'
const arriving = 'com.example.notes'
const partner = 'com.example.charts'
const name = 'Example Reports'
const arrivingName = 'Example Notes'

interface PreparationControl {
  finish(): void
  writes: number
  notices?: Pick<CliToolsOverview, 'signature' | 'deliveryFailures'>
  release?: () => void
}

type TestProcess = typeof globalThis & { cliPreparation: PreparationControl }

function uiCase(caseId: string) {
  return { annotation: { type: 'acceptance', description: JSON.stringify({ caseId, evidence: 'ui', mode: 'scripted', variant: {} }) } }
}

async function holdPreparation(app: ElectronApplication) {
  const page = await app.firstWindow()
  await expect.poll(() => page.evaluate(async () => (await window.halo.getBootstrapStatus()).data?.extendedReady), { timeout: 30000 }).toBe(true)
  await app.evaluate(({ ipcMain, BrowserWindow }, { id, arriving, name, arrivingName, partner }) => {
    let preparing = true
    let disabled = false
    let installed = false
    const control: PreparationControl = { writes: 0, finish() {
      preparing = false
      for (const win of BrowserWindow.getAllWindows()) win.webContents.send('cli-tools:changed')
    } }
    ;(globalThis as TestProcess).cliPreparation = control
    const progress = () => preparing ? {
      preparation: {
        pending: { [arriving]: 'waiting' as const },
        names: { [arriving]: arrivingName },
      },
    } : {}
    const overview = (): CliToolsOverview => {
      const tools: CliToolsOverview['tools'] = [{
        id, name, current: preparing ? '1.0.0' : '2.0.0', status: disabled ? 'disabled' : 'available', disabled,
        revoked: false, delisted: false, hasPreset: true, adminManaged: false, commands: ['reports'],
        versions: [{ version: preparing ? '1.0.0' : '2.0.0', current: true, source: 'preset', commands: ['reports'], importedAt: '2026-01-01', inUse: false }],
      }]
      if (installed) tools.push({
        id: partner, name: 'Example Charts', current: '3.0.0', status: 'available', disabled: false,
        revoked: false, delisted: false, hasPreset: false, adminManaged: false, commands: ['charts'],
        versions: [{ version: '3.0.0', current: true, source: 'catalog', commands: ['charts'], importedAt: '2026-01-01', inUse: false }],
      })
      return { available: true, signature: 'off', deliveryFailures: [], ...control.notices, ...progress(), tools }
    }
    const catalogTool = (): CliCatalogTool => ({ id, displayName: name, source: 'upload', revoked: false, latest: '3.0.0',
      versions: [{ version: '3.0.0', supported: true, commands: ['reports'], size: 500, platforms: ['any'] }],
      installed: { current: preparing ? '1.0.0' : '2.0.0', versions: [preparing ? '1.0.0' : '2.0.0'], revoked: false },
    })
    const partnerTool = (): CliCatalogTool => ({ id: partner, displayName: 'Example Charts', source: 'partner', revoked: false, latest: '3.0.0',
      versions: [{ version: '3.0.0', supported: true, commands: ['charts'], size: 500, platforms: ['any'] }],
      installed: installed ? { current: '3.0.0', versions: ['3.0.0'], revoked: false } : null,
    })
    const handle = (channel: string, read: () => unknown) => {
      ipcMain.removeHandler(channel)
      ipcMain.handle(channel, async () => ({ success: true, data: await read() }))
    }
    const waitForRelease = () => { control.writes++; return new Promise<void>(resolve => { control.release = resolve }) }
    handle('store:get-capabilities', () => ({ catalog: true, cliTools: true }))
    handle('store:sync-cli-catalog', () => null)
    handle('cli-tools:overview', overview)
    handle('cli-tools:guide', () => ({ ok: true, data: { guide: 'Print a weekly report.', truncated: false } }))
    handle('store:get-cli-catalog', () => ({ tools: [catalogTool(), partnerTool()], ...progress() }))
    handle('cli-tools:set-disabled', async () => { await waitForRelease(); disabled = true; return { ok: true, data: overview() } })
    handle('store:install-cli-tool', async () => { await waitForRelease(); installed = true; return partnerTool() })
  }, { id, arriving, name, arrivingName, partner })
}

const finish = (app: ElectronApplication) => app.evaluate(() => (globalThis as TestProcess).cliPreparation.finish())
const writes = (app: ElectronApplication) => app.evaluate(() => (globalThis as TestProcess).cliPreparation.writes)
const release = (app: ElectronApplication) => app.evaluate(() => (globalThis as TestProcess).cliPreparation.release!())

test.use({ productConfigPath: fileURLToPath(new URL('../../../product.example.json', import.meta.url)), isolatedPath: true })

test('an installed tool stays readable and usable during preparation and changes once', uiCase('capabilities.command-line-tools.browse-preparing'), async ({ acceptanceApp, window }, info) => {
  test.setTimeout(120000)
  const { app } = acceptanceApp
  await holdPreparation(app)
  await navigateToApps(window)
  await window.getByRole('button', { name: 'Capability library', exact: true }).click()
  await window.getByRole('button', { name: 'Command-line tools', exact: true }).click()
  const card = window.getByTestId(`cli-tool-${id}`)
  await expect(card).toBeVisible()
  await expect(card).not.toContainText('Installing')
  const waitingCard = window.getByTestId(`cli-tool-arriving-${arriving}`)
  await expect(waitingCard).toContainText(arrivingName)
  await expect(waitingCard).toContainText('Waiting to install')
  await screenshots(window, 'cli-preparing-library', card, info)
  await waitingCard.click()
  const waitingDetail = window.getByTestId(`cli-tool-detail-${arriving}`)
  await expect(waitingDetail).toContainText(arrivingName)
  await expect(waitingDetail).toContainText('Waiting to install')
  await window.getByRole('button', { name: 'Back to capability library', exact: true }).click()
  await card.click()
  const detail = window.getByTestId(`cli-tool-detail-${id}`)
  await expect(detail).toContainText('Print a weekly report.')
  await expect(detail).not.toContainText('Installing')
  const disable = detail.getByRole('button', { name: 'Disable', exact: true })
  await expect(disable).toBeEnabled()
  await screenshots(window, 'cli-preparing-library-detail', detail, info)
  expect(await writes(app)).toBe(0)
  await disable.click()
  await expect.poll(() => writes(app)).toBe(1)
  await finish(app)
  await expect(detail).toContainText('v2.0.0')
  await window.getByRole('button', { name: 'Back to capability library', exact: true }).click()
  await card.hover()
  await expect(card.getByRole('button', { name: 'Disable', exact: true })).toBeDisabled()
  await release(app)
  await expect(card).toContainText('Disabled')
  expect(await writes(app)).toBe(1)
})

test('the library explains signing for all store tools and a rejected update of an installed version', uiCase('capabilities.command-line-tools.delivery-notices'), async ({ acceptanceApp, window }, info) => {
  test.setTimeout(120000)
  const { app } = acceptanceApp
  await holdPreparation(app)
  await finish(app)
  await app.evaluate(({ ipcMain }) => {
    const preview: CliPackagePreviewView = {
      previewId: 'preview', fileName: 'charts.hcli', id: 'com.example.charts', name: 'Example Charts', version: '1.0.0',
      commands: [{ name: 'charts', clash: null }], platforms: ['any'], archiveBytes: 500, payloadBytes: 900, files: 2,
      skill: { name: 'charts', description: 'Draw weekly charts.', source: 'package' },
      existing: { current: '0.9.0', currentSource: 'user-import' }, sameVersion: null,
    }
    ipcMain.removeHandler('cli-tools:pick-package')
    ipcMain.handle('cli-tools:pick-package', () => ({ success: true, data: { ok: true, data: preview } }))
    ipcMain.removeHandler('cli-tools:cancel-import')
    ipcMain.handle('cli-tools:cancel-import', () => ({ success: true }))
  })
  await navigateToApps(window)
  await window.getByRole('button', { name: 'Capability library', exact: true }).click()
  await window.getByRole('button', { name: 'Command-line tools', exact: true }).click()
  await expect(window.getByRole('button', { name: 'Install from Marketplace' })).toBeVisible()
  await window.getByRole('button', { name: 'Add', exact: true }).click()
  await window.getByRole('button', { name: 'Import a tool package' }).click()
  const dialog = window.getByRole('dialog', { name: 'Import command-line tool' })
  const note = dialog.getByTestId('cli-signature-note')
  await expect(dialog).toBeVisible()
  await expect(note).toBeHidden()
  await dialog.getByRole('button', { name: 'Details', exact: true }).click()
  await expect(note).toBeVisible()
  await expect(note).toHaveText('This build checks store tools against the store record, not a publisher signature.')
  await expect(dialog).toContainText('This package will replace the copy you imported (v0.9.0).')
  await expect(dialog.getByRole('checkbox')).toHaveCount(0)
  await screenshots(window, 'cli-import-signature', note, info)
  await dialog.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(dialog).toBeHidden()

  await app.evaluate(({ BrowserWindow }, id) => {
    const control = (globalThis as TestProcess).cliPreparation
    control.notices = {
      signature: 'broken',
      deliveryFailures: [
        { id, version: '2.0.0', code: 'DIGEST_MISMATCH' },
        { id, version: '3.0.0', code: 'DIGEST_MISMATCH' },
      ],
    }
    for (const win of BrowserWindow.getAllWindows()) win.webContents.send('cli-tools:changed')
  }, id)
  const warning = window.getByRole('note').filter({ hasText: 'Command-line tools' })
  await expect(warning).toBeVisible()
  await expect(warning).toHaveText('Command-line tools from the store cannot be installed because the signing keys cannot be used.')
  const card = window.getByTestId(`cli-tool-${id}`)
  await expect(card).toContainText('Needs attention')
  await screenshots(window, 'cli-store-signing-keys', warning, info)
  await card.click()
  const detail = window.getByTestId(`cli-tool-detail-${id}`)
  await expect(detail).toContainText('v2.0.0')
  await expect(detail.getByRole('button', { name: 'Disable', exact: true })).toBeEnabled()
  await expect(detail).toContainText('Update failed for 2.0.0. The installed copy is unchanged: The package was changed after it was published.')
  await expect(detail).toContainText('Version 3.0.0 from your administrator was not installed: The package was changed after it was published.')
  await screenshots(window, 'cli-update-failed', detail, info)
})

test('the marketplace follows installed tools and submits a first install only once during preparation', uiCase('marketplace.discover.cli-preparing'), async ({ acceptanceApp, window }, info) => {
  test.setTimeout(120000)
  const { app } = acceptanceApp
  await holdPreparation(app)
  await window.getByRole('button', { name: 'Store', exact: true }).first().click()
  await window.getByRole('button', { name: 'Command-line tools', exact: true }).click()
  const card = window.getByTestId(`store-cli-tool-${id}`)
  await expect(card).toContainText('Installed')
  await expect(card).toContainText('v1.0.0')
  await expect(card).not.toContainText(/Installing|Update available|v3\.0\.0/)
  await screenshots(window, 'cli-preparing-store', card, info)
  await card.click()
  const detail = window.getByTestId(`store-cli-tool-detail-${id}`)
  await expect(detail.getByRole('heading', { name: 'Commands', exact: true })).toBeVisible()
  await expect(detail).toContainText('v1.0.0')
  await expect(detail).not.toContainText(/Installing|Update to|v3\.0\.0/)
  await expect(detail.getByRole('button', { name: 'Installed', exact: true })).toBeDisabled()
  await screenshots(window, 'cli-preparing-store-detail', detail, info)
  const back = window.getByRole('button', { name: 'Back to Store', exact: true })
  await back.click()
  const partnerCard = window.getByTestId(`store-cli-tool-${partner}`)
  await partnerCard.click()
  const firstInstall = window.getByTestId(`store-cli-tool-detail-${partner}`)
  const install = firstInstall.getByRole('button', { name: 'Install', exact: true })
  await expect(install).toBeEnabled()
  expect(await writes(app)).toBe(0)
  await install.click()
  await expect.poll(() => writes(app)).toBe(1)
  await expect(firstInstall).toContainText('Installing')
  await expect(install).toHaveCount(0)
  await finish(app)
  await back.click()
  await expect(card).toContainText('v2.0.0')
  await card.click()
  await expect(detail).toContainText('v2.0.0')
  await expect(detail.getByRole('button', { name: 'Installed', exact: true })).toBeDisabled()
  await back.click()
  await partnerCard.click()
  await expect(firstInstall).toContainText('Installing')
  await expect(install).toHaveCount(0)
  await release(app)
  await expect(firstInstall.getByRole('button', { name: 'Installed', exact: true })).toBeDisabled()
  await back.click()
  await expect(partnerCard).toContainText('Installed')
  expect(await writes(app)).toBe(1)
})
