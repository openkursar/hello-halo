/**
 * An API-key account's model list follows its key: entering the key (paste,
 * leaving the field, Enter) asks the gateway once, a refusal is shown under the
 * key in the gateway's words, and nothing asks per keystroke.
 *
 * Runs the real app against a loopback gateway; no real key or network is used.
 * HALO_E2E_APP_ENTRY may name another build's main entry (see fixtures/electron.ts).
 * Each test is bound to a scenario of the models.key-model-list story.
 */
import { test as base, expect, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { cleanupTestConfigDir, createTestConfigDir, getAppEntryPath, launchElectronApp } from '../fixtures/electron'
import { startModelListGateway, type ModelListGateway } from '../fixtures/model-list-gateway'
import { navigateToSettings, waitForHomePage } from '../fixtures/helpers'
import type { AISource, AISourcesConfig } from '../../../src/shared/types/ai-sources'

const PROJECT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const MODELS = ['alpha-chat', 'model-a', 'beta-chat', 'model-b', 'model-c', 'zeta-chat']
const PREFERRED = ['model-b', 'model-a']

function accepts(scenario: string) {
  return { annotation: { type: 'acceptance', description: JSON.stringify({ caseId: `models.key-model-list.${scenario}`, evidence: 'app-e2e', mode: 'none', variant: {} }) } }
}

interface Fixtures {
  gateway: ModelListGateway
  launch: (options?: { sources?: Partial<AISource>[] }) => Promise<{ app: ElectronApplication; window: Page; profile: string }>
}

const test = base.extend<Fixtures>({
  gateway: async ({}, use) => {
    const gateway = await startModelListGateway(MODELS)
    try { await use(gateway) } finally { await gateway.close() }
  },
  launch: async ({ gateway }, use) => {
    const opened: Array<{ app: ElectronApplication; profile: string }> = []
    await use(async (options = {}) => {
      const entry = getAppEntryPath()
      const profile = createTestConfigDir(entry, [])
      const file = join(profile, '.halo/config.json')
      const config = JSON.parse(readFileSync(file, 'utf8'))
      config.api = { provider: 'openai', apiKey: '', apiUrl: 'http://127.0.0.1:9', model: 'not-configured' }
      const now = '2026-01-01T00:00:00.000Z'
      const sources = (options.sources ?? []).map((source, index) => ({
        id: `account-${index}`, name: `Account ${index}`, provider: 'custom', authType: 'api-key', apiUrl: gateway.baseUrl, apiKey: gateway.key,
        model: 'model-c', availableModels: [{ id: 'model-c', name: 'model-c' }], createdAt: now, updatedAt: now, ...source,
      }))
      config.aiSources = { version: 2, currentId: sources[0]?.id ?? null, sources }
      config.agent = { ...config.agent, sdkEngine: 'halo', configDirMode: 'custom', customConfigDir: join(profile, 'sdk-state') }
      config.modelConfigSkipped = true
      config.imChannels = { instances: [] }
      config.notificationChannels = {}
      writeFileSync(file, JSON.stringify(config, null, 2))
      const app = await launchElectronApp(entry, profile, { bootstrapDirectory: PROJECT })
      opened.push({ app, profile })
      const window = await app.firstWindow()
      await window.waitForLoadState('domcontentloaded')
      await waitForHomePage(window)
      await app.evaluate(({ ipcMain }, preset) => {
        ipcMain.removeHandler('auth:get-providers')
        ipcMain.handle('auth:get-providers', () => ({ success: true, data: [
          { type: 'gateway-key', displayName: 'Gateway key', description: 'A key for the company gateway', icon: 'landmark', iconBgColor: '#0d9488', recommended: false, enabled: true, preset },
        ] }))
      }, { baseUrl: gateway.baseUrl, apiType: 'chat_completions', preferredModels: PREFERRED, accountName: { en: 'Gateway' } })
      return { app, window, profile }
    })
    for (const { app, profile } of opened) {
      await app.close().catch(() => {})
      cleanupTestConfigDir(profile)
    }
  },
})

// Keys are encrypted at rest, so the accounts are read the way the app reads them.
const savedSources = (window: Page): Promise<AISource[]> => window.evaluate(async () => {
  const result = await (globalThis as unknown as { halo: { getConfig(): Promise<{ data?: { aiSources: AISourcesConfig } }> } }).halo.getConfig()
  return result.data?.aiSources.sources ?? []
})

const keyField = (window: Page): Locator => window.locator('#ai-model').locator('label').filter({ hasText: /^\s*API Key\s*$/ }).locator('..').locator('input')
const modelPicker = (window: Page): Locator => window.locator('#ai-model button[aria-haspopup="listbox"]')

async function openPresetForm(window: Page): Promise<Locator> {
  await navigateToSettings(window)
  const row = window.locator('[data-ai-provider-row="gateway-key"]')
  await row.getByRole('button').first().click()
  await expect(keyField(window)).toBeVisible()
  return row
}

test('typing a key asks nothing; leaving the field asks once and starts on the preferred model', accepts('entry-loads-list'), async ({ launch, gateway }) => {
  const { window } = await launch()
  await openPresetForm(window)
  // Before any list is read the form offers the preset's preferred models, not a shipped list.
  await expect(modelPicker(window)).toContainText('model-b')
  const key = keyField(window)
  await key.pressSequentially(gateway.key, { delay: 5 })
  expect(gateway.requests).toHaveLength(0)
  await expect(window.getByText(`Found ${MODELS.length} models`)).toHaveCount(0)

  await key.press('Tab')
  await expect(window.getByText(`Found ${MODELS.length} models`)).toBeVisible()
  expect(gateway.requests).toEqual([{ path: '/gateway/v1/models', authorized: true, status: 200 }])
  await expect(modelPicker(window)).toContainText('model-b')

  // Coming back to the unchanged key and leaving again asks nothing.
  await key.focus()
  await key.press('Tab')
  await window.waitForTimeout(300)
  expect(gateway.requests).toHaveLength(1)

  await modelPicker(window).click()
  const options = window.locator('#ai-model [role="listbox"] [role="option"]')
  await expect(options).toHaveCount(MODELS.length)
  await expect(options.nth(0)).toContainText('model-b')
  await expect(options.nth(1)).toContainText('model-a')
  await window.getByPlaceholder('Search models...').fill('zeta')
  await expect(options).toHaveCount(1)
  await options.click()
  await expect(modelPicker(window)).toContainText('zeta-chat')
})

test('pasting a key and pressing Enter each ask once', accepts('paste-and-enter'), async ({ launch, gateway }) => {
  const { app, window } = await launch()
  await openPresetForm(window)
  await app.evaluate(({ clipboard }, text) => clipboard.writeText(text), gateway.key)
  const key = keyField(window)
  await key.focus()
  await window.keyboard.press('ControlOrMeta+V')
  await expect(window.getByText(`Found ${MODELS.length} models`)).toBeVisible()
  expect(gateway.requests).toHaveLength(1)

  await key.fill(`${gateway.key}-changed`)
  await key.press('Enter')
  await expect.poll(() => gateway.requests.length).toBe(2)
  await expect(window.getByRole('alert').filter({ hasText: 'invalid key' })).toBeVisible()
  await expect(key).toHaveValue(`${gateway.key}-changed`)
})

test('a refusal shows under the key in the gateway\'s words, keeps the key, holds Add back and a Retry fixes it', accepts('refusal'), async ({ launch, gateway }) => {
  gateway.behave({ kind: 'refuse', status: 403, text: 'ip blacklist denied: this gateway does not serve your network' })
  const { window } = await launch()
  const row = await openPresetForm(window)
  const key = keyField(window)
  await key.fill(gateway.key)
  await key.press('Tab')
  const alert = window.getByRole('alert').filter({ hasText: 'ip blacklist denied' })
  await expect(alert).toContainText('The gateway refused this key: ip blacklist denied: this gateway does not serve your network')
  await expect(key).toHaveValue(gateway.key)
  // The account is not added with a model nobody read for this key...
  const add = row.getByRole('button', { name: 'Add', exact: true })
  await expect(alert).toContainText('Saving waits until the gateway accepts this key')
  await expect(add).toBeDisabled()
  // ...unless the person gives the model ID themselves, which stays possible.
  await window.getByLabel('Use custom model ID').check()
  await window.getByPlaceholder('Enter model ID').fill('my-own-model')
  await expect(add).toBeEnabled()
  await window.getByLabel('Use custom model ID').uncheck()
  await expect(add).toBeDisabled()

  // Leaving the field again does not ask again.
  await key.focus()
  await key.press('Tab')
  await window.waitForTimeout(300)
  expect(gateway.requests).toHaveLength(1)

  gateway.behave({ kind: 'list' })
  await alert.getByRole('button', { name: 'Retry' }).click()
  await expect(window.getByText(`Found ${MODELS.length} models`)).toBeVisible()
  await expect(alert).toHaveCount(0)
  await expect(add).toBeEnabled()
  expect(gateway.requests).toHaveLength(2)

  // Add pressed while another key's list loads, then refused: nothing is saved and the reason shows by Add.
  gateway.behave({ kind: 'refuse', status: 403, text: 'ip blacklist denied: this gateway does not serve your network', delayMs: 1500 })
  await key.fill(`${gateway.key}-second`)
  await add.click()
  await expect(alert).toBeVisible()
  await expect(alert).not.toContainText('Saving waits')
  await expect(row.getByRole('alert').filter({ hasText: 'Saving waits until the gateway accepts this key' })).toBeVisible()
  await expect(add).toBeDisabled()
  expect(await savedSources(window)).toHaveLength(0)
  await expect(key).toHaveValue(`${gateway.key}-second`)
})

test('a new key never keeps the previous key\'s list, and an unreachable gateway still lets the account be added', accepts('key-change-and-unreachable'), async ({ launch, gateway }) => {
  const { window } = await launch()
  const row = await openPresetForm(window)
  const key = keyField(window)
  await key.fill(gateway.key)
  await key.press('Tab')
  await expect(window.getByText(`Found ${MODELS.length} models`)).toBeVisible()
  const options = window.locator('#ai-model [role="listbox"] [role="option"]')

  // Another key goes back to what a new account offers, before and after it is asked.
  await key.fill(`${gateway.key}-other`)
  await expect(window.getByText(`Found ${MODELS.length} models`)).toHaveCount(0)
  await modelPicker(window).click()
  await expect(options).toHaveCount(PREFERRED.length)
  await window.keyboard.press('Escape')
  await key.press('Tab')
  await expect(window.getByRole('alert').filter({ hasText: 'The gateway refused this key' })).toBeVisible()
  await modelPicker(window).click()
  await expect(options).toHaveCount(PREFERRED.length)
  await window.keyboard.press('Escape')
  await expect(row.getByRole('button', { name: 'Add', exact: true })).toBeDisabled()

  // A gateway that cannot be reached says nothing about the key: the account is added with the offered model.
  gateway.behave({ kind: 'unreachable' })
  await key.fill(gateway.key)
  await key.press('Tab')
  await expect(window.getByRole('alert').filter({ hasText: 'Cannot reach server' })).toBeVisible()
  await expect(row.getByRole('button', { name: 'Add', exact: true })).toBeEnabled()
  await row.getByRole('button', { name: 'Add', exact: true }).click()
  await expect.poll(async () => (await savedSources(window)).length).toBe(1)
  const [saved] = await savedSources(window)
  expect(saved.model).toBe('model-b')
  expect(saved.availableModels).toEqual([{ id: 'model-b', name: 'model-b' }])
})

test('Add pressed while the list is loading waits for it and saves the preferred model, trimmed key, no shipped list', accepts('add-while-loading'), async ({ launch, gateway }) => {
  gateway.behave({ kind: 'list', delayMs: 1500 })
  const { window } = await launch()
  const row = await openPresetForm(window)
  await keyField(window).fill(`  ${gateway.key}\n`)
  const add = row.getByRole('button', { name: 'Add', exact: true })
  await add.click()
  // The offered models stay pickable while the list loads; the picker says it is loading and Add waits.
  await expect(modelPicker(window)).toHaveAttribute('aria-busy', 'true')
  await expect(modelPicker(window).getByLabel('Loading models…')).toBeVisible()
  await expect(add).toBeDisabled()
  await expect.poll(async () => (await savedSources(window)).length, { timeout: 15000 }).toBe(1)
  const [saved] = await savedSources(window)
  expect(saved).toMatchObject({ name: 'Gateway', model: 'model-b', apiKey: gateway.key, isPreset: true, apiUrl: gateway.baseUrl })
  expect(saved.availableModels.map(model => model.id)).toEqual(['model-b', 'model-a', 'alpha-chat', 'beta-chat', 'model-c', 'zeta-chat'])
  expect(gateway.requests).toHaveLength(1)
})

test('a custom model ID applied by hand is saved as the user\'s own and stays when the list is read again', accepts('typed-model'), async ({ launch, gateway }) => {
  const { window } = await launch()
  const row = await openPresetForm(window)
  await keyField(window).fill(gateway.key)
  await keyField(window).press('Tab')
  await expect(window.getByText(`Found ${MODELS.length} models`)).toBeVisible()
  await window.getByLabel('Use custom model ID').check()
  await window.getByPlaceholder('Enter model ID').fill('my-own-model')
  await window.getByRole('button', { name: 'Apply', exact: true }).click()
  await row.getByRole('button', { name: 'Add', exact: true }).click()
  await expect.poll(async () => (await savedSources(window)).length).toBe(1)
  const [saved] = await savedSources(window)
  expect(saved.model).toBe('my-own-model')
  expect(saved.availableModels[0]).toEqual({ id: 'my-own-model', name: 'my-own-model', userAdded: true })

  // Reading the list again keeps it, still the user's own.
  // The new account's card is already open once the form has closed.
  const card = window.locator('#ai-model [data-ai-source-id]').first()
  await expect(keyField(window)).toHaveCount(0)
  await card.getByRole('button', { name: 'Edit', exact: true }).click()
  await window.getByRole('button', { name: 'Fetch Models' }).click()
  await expect(window.getByText(`Found ${MODELS.length} models`)).toBeVisible()
  await card.getByRole('button', { name: 'Update', exact: true }).click()
  await expect.poll(async () => (await savedSources(window))[0].availableModels.length).toBe(MODELS.length + 1)
  expect((await savedSources(window))[0].availableModels.find(model => model.id === 'my-own-model')).toMatchObject({ userAdded: true })
})

test('editing a saved preset account asks nothing on its own, keeps its saved list and model, and a manual fetch keeps the model chosen', accepts('edit-keeps-choice'), async ({ launch, gateway }) => {
  const { window } = await launch({ sources: [{ name: 'Saved gateway', isPreset: true }] })
  await navigateToSettings(window)
  const card = window.locator('#ai-model [data-ai-source-id="account-0"]')
  await card.locator('[data-ai-source-header]').click()
  await card.getByRole('button', { name: 'Edit', exact: true }).click()
  const key = keyField(window)
  await expect(key).toHaveValue(gateway.key)
  // The app's own background refresh may already have asked; only what the form asks is counted.
  await window.waitForTimeout(500)
  const asked = gateway.requests.length
  await key.focus()
  await key.press('Tab')
  await window.waitForTimeout(400)
  expect(gateway.requests).toHaveLength(asked)

  // The same key written with stray whitespace is still the same key.
  await key.fill(` ${gateway.key} `)
  await key.press('Tab')
  await window.waitForTimeout(400)
  expect(gateway.requests).toHaveLength(asked)

  // A new key the gateway refuses leaves the saved list in place; a saved account may still take it, its card then says so.
  await key.fill(`${gateway.key}-new`)
  await key.press('Tab')
  await expect(window.getByRole('alert').filter({ hasText: 'The gateway refused this key' })).toBeVisible()
  await expect(modelPicker(window)).toContainText('model-c')
  await expect(window.getByText('Saving waits until the gateway accepts this key', { exact: false })).toHaveCount(0)
  const afterRefusal = gateway.requests.length
  await key.fill(gateway.key)
  await expect(card.getByRole('button', { name: 'Update', exact: true })).toBeEnabled()
  // Returning to a key after another one was read reads its list again.
  await key.press('Tab')
  await expect.poll(() => gateway.requests.length).toBe(afterRefusal + 1)
  await expect(modelPicker(window)).not.toHaveAttribute('aria-busy', 'true')

  const beforeManual = gateway.requests.length
  await window.getByRole('button', { name: 'Fetch Models' }).click()
  await expect.poll(() => gateway.requests.length).toBe(beforeManual + 1)
  // The saved choice outranks the preferred model while it is still listed.
  await expect(modelPicker(window)).toContainText('model-c')
  await card.getByRole('button', { name: 'Update', exact: true }).click()
  await expect.poll(async () => (await savedSources(window))[0].availableModels.length).toBe(MODELS.length)
  expect((await savedSources(window))[0]).toMatchObject({ model: 'model-c' })
})

test('the generic form sends a new key nowhere until its address is entered, then asks once', accepts('generic-address'), async ({ launch, gateway }) => {
  const { window } = await launch()
  await navigateToSettings(window)
  const form = window.locator('[data-ai-add-row]')
  await form.getByRole('button', { name: 'Add AI Provider', exact: true }).click()
  const url = window.locator('#ai-model').locator('label').filter({ hasText: /^\s*API URL\s*$/ }).locator('..').locator('input')
  await expect(url).toBeVisible()

  // The OpenAI-compatible entry's prefilled official address is only a default: a key entered there goes nowhere on its own.
  await keyField(window).fill(gateway.key)
  await keyField(window).press('Tab')
  await window.waitForTimeout(300)
  await expect(form.getByText('Loading models…')).toHaveCount(0)
  await expect(form.getByRole('alert')).toHaveCount(0)
  expect(gateway.requests).toHaveLength(0)

  await url.fill(gateway.baseUrl)
  await url.press('Tab')
  await expect(modelPicker(window)).toBeVisible()
  expect(gateway.requests).toHaveLength(1)

  // Committing the address again, unchanged, asks nothing.
  await url.focus()
  await url.press('Tab')
  await window.waitForTimeout(300)
  expect(gateway.requests).toHaveLength(1)

  // Save pressed straight from a re-entered key waits for the list that leaving the key starts.
  await keyField(window).fill(`${gateway.key}-draft`)
  await keyField(window).fill(gateway.key)
  await window.locator('#ai-model').getByRole('button', { name: 'Save', exact: true }).click()
  await expect.poll(async () => (await savedSources(window)).length).toBe(1)
  const [saved] = await savedSources(window)
  expect(saved).toMatchObject({ apiKey: gateway.key, apiUrl: gateway.baseUrl, model: MODELS[0] })
  expect(saved.availableModels.map(model => model.id).sort()).toEqual([...MODELS].sort())
  expect(gateway.requests).toHaveLength(2)
})

test('an account the gateway refused says so on its card, with the gateway\'s words and a way to edit', accepts('refused-card'), async ({ launch, gateway }) => {
  gateway.behave({ kind: 'refuse', status: 403, text: 'ip blacklist denied: not served here' })
  const { window } = await launch({ sources: [{ name: 'Refused gateway', isPreset: true, keyRejected: { detail: 'ip blacklist denied: not served here', at: '2026-12-01T00:00:00.000Z' } }] })
  await navigateToSettings(window)
  const card = window.locator('#ai-model [data-ai-source-id="account-0"]')
  await expect(card).toContainText('The gateway refused this account’s requests')
  await card.locator('[data-ai-source-header]').click()
  await expect(card.getByText('ip blacklist denied: not served here')).toBeVisible()
  await expect(card.getByRole('alert')).toHaveCount(0)
  await card.getByRole('button', { name: 'Edit', exact: true }).click()
  await expect(keyField(window)).toHaveValue(gateway.key)
})
