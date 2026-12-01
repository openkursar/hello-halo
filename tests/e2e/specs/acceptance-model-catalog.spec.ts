/**
 * An API-key account's model list follows its gateway: new models appear, a
 * model the gateway stopped listing is withdrawn with a notice, a model the
 * person typed stays, a refusal is shown on the account's card, and a gateway
 * that has no list or fails is not asked again at every event.
 *
 * The real app runs against a loopback gateway that serves an OpenAI-style
 * model list and, on request, refuses; no real key, model or network is used.
 * Refreshes are triggered through the app's own refresh interface; the startup
 * read happens by itself and is waited for, never slept on.
 * HALO_E2E_APP_ENTRY may name another build's main entry (see fixtures/electron.ts).
 */
import { test as base, expect, type ElectronApplication, type Page } from '@playwright/test'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { cleanupTestConfigDir, createTestConfigDir, getAppEntryPath, launchElectronApp } from '../fixtures/electron'
import { startModelListGateway, type ModelListGateway } from '../fixtures/model-list-gateway'
import { navigateToChat, navigateToSettings, waitForHomePage } from '../fixtures/helpers'
import type { AISource, AISourcesConfig, ModelOption } from '../../../src/shared/types/ai-sources'

const PROJECT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const ACCOUNT = 'account-0'
const HTML_404 = '<html><head><title>HTTP Status 404 – Not Found</title></head><body><h1>HTTP Status 404 – Not Found</h1></body></html>'

function acceptance(caseId: string, variant: Record<string, string> = {}) {
  return { annotation: { type: 'acceptance', description: JSON.stringify({ caseId, evidence: 'app-e2e', mode: 'none', variant }) } }
}

const listed = (...ids: string[]): ModelOption[] => ids.map(id => ({ id, name: id }))

interface Fixtures {
  /** The ids the gateway lists; the test changes them in place. */
  catalog: string[]
  gateway: ModelListGateway
  launch: (account?: Partial<AISource>) => Promise<{ app: ElectronApplication; window: Page }>
}

const test = base.extend<Fixtures>({
  catalog: async ({}, use) => { await use(['model-a', 'model-b', 'model-c']) },
  gateway: async ({ catalog }, use) => {
    const gateway = await startModelListGateway(catalog)
    try { await use(gateway) } finally { await gateway.close() }
  },
  launch: async ({ gateway }, use) => {
    const opened: Array<{ app: ElectronApplication; profile: string }> = []
    await use(async (account = {}) => {
      const entry = getAppEntryPath()
      const profile = createTestConfigDir(entry, [])
      const file = join(profile, '.halo/config.json')
      const config = JSON.parse(readFileSync(file, 'utf8'))
      config.api = { provider: 'openai', apiKey: '', apiUrl: 'http://127.0.0.1:9', model: 'not-configured' }
      const now = '2026-01-01T00:00:00.000Z'
      const source: AISource = {
        id: ACCOUNT, name: 'Company gateway', provider: 'custom', authType: 'api-key', apiUrl: gateway.baseUrl, apiKey: gateway.key,
        model: 'model-a', availableModels: listed('model-a', 'model-c'), createdAt: now, updatedAt: now, ...account,
      }
      config.aiSources = { version: 2, currentId: source.id, sources: [source] }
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
      return { app, window }
    })
    for (const { app, profile } of opened) {
      await app.close().catch(() => {})
      cleanupTestConfigDir(profile)
    }
  },
})

test.setTimeout(120000)

type Halo = {
  getConfig(): Promise<{ data?: { aiSources: AISourcesConfig } }>
  refreshStaleModelCatalogs(): Promise<unknown>
  refreshAISourcesConfig(): Promise<{ modelRefresh?: { failedSourceIds: string[]; degradedSourceIds: string[] } }>
  aiSourcesUpdateSource(id: string, updates: Partial<AISource>): Promise<{ success: boolean }>
}

// Keys are encrypted at rest, so the account is read the way the app reads it.
const saved = (window: Page): Promise<AISource> => window.evaluate(async id => {
  const result = await (globalThis as unknown as { halo: Halo }).halo.getConfig()
  return result.data!.aiSources.sources.find(source => source.id === id)!
}, ACCOUNT)

/** The ask the app makes at an event: a read only if the account's schedule says it is due. */
const askAtEvent = (window: Page) => window.evaluate(() => (globalThis as unknown as { halo: Halo }).halo.refreshStaleModelCatalogs())
/** The person's own "refresh models": asks at once. */
const askNow = (window: Page) => window.evaluate(() => (globalThis as unknown as { halo: Halo }).halo.refreshAISourcesConfig())
const change = (window: Page, updates: Partial<AISource>) => window.evaluate(([id, patch]) =>
  (globalThis as unknown as { halo: Halo }).halo.aiSourcesUpdateSource(id as string, patch as Partial<AISource>), [ACCOUNT, updates] as const)

/** Nothing further reaches the gateway however long it is given. */
async function expectNoFurtherRequests(window: Page, gateway: ModelListGateway, count: number): Promise<void> {
  await askAtEvent(window)
  await window.waitForTimeout(800)
  await askAtEvent(window)
  await window.waitForTimeout(800)
  expect(gateway.requests).toHaveLength(count)
}

const ids = (source: AISource): string[] => source.availableModels.map(model => model.id)

test('models the gateway lists appear without any action, and a fresh list is not read again at the next event', acceptance('models.accounts.catalog-new'), async ({ launch, gateway, catalog }) => {
  catalog.push('model-d')
  const { window } = await launch()
  await expect.poll(async () => ids(await saved(window)), { timeout: 30000 }).toEqual(['model-a', 'model-b', 'model-c', 'model-d'])
  const account = await saved(window)
  expect(account).toMatchObject({ model: 'model-a', name: 'Company gateway' })
  expect(account.modelReplacement).toBeUndefined()
  expect(account.withdrawnModels).toBeUndefined()
  expect(gateway.requests).toEqual([{ path: '/gateway/v1/models', authorized: true, status: 200 }])

  // The picker the person chooses from offers the new models too.
  await navigateToChat(window)
  await window.getByRole('button', { name: 'model-a', exact: true }).click()
  await window.getByTitle('Switch model', { exact: true }).click()
  await expect(window.getByText('model-d', { exact: true }).first()).toBeVisible()

  await expectNoFurtherRequests(window, gateway, 1)
})

test('a model the gateway stopped listing is withdrawn and the account moves on with a notice', acceptance('models.accounts.catalog-withdrawn'), async ({ launch, catalog }) => {
  catalog.splice(0, catalog.length, 'model-b', 'model-c')
  const { window } = await launch({ model: 'model-a', availableModels: listed('model-a', 'model-b'), liveCatalog: true })
  await expect.poll(async () => (await saved(window)).model, { timeout: 30000 }).toBe('model-b')
  const account = await saved(window)
  expect(ids(account)).toEqual(['model-b', 'model-c'])
  expect(account.withdrawnModels?.map(model => model.id)).toEqual(['model-a'])
  expect(account.modelReplacement).toMatchObject({ from: 'model-a', to: 'model-b' })

  await navigateToChat(window)
  await window.getByRole('button', { name: 'model-b', exact: true }).click()
  await expect(window.getByText('model-a is no longer offered, so this account now uses model-b.', { exact: true })).toBeVisible()
})

for (const history of ['typed-now', 'saved-before'] as const) {
  test(`a model the person typed stays, even as the account's own model (${history})`, acceptance('models.accounts.catalog-typed', { history }), async ({ launch, catalog }) => {
    catalog.splice(0, catalog.length, 'model-a', 'model-b')
    // An account saved by this version marks its typed model and the list it holds; one saved before cannot tell.
    const typed: ModelOption = history === 'typed-now' ? { id: 'my-own-model', name: 'my-own-model', userAdded: true } : { id: 'my-own-model', name: 'my-own-model' }
    const { window } = await launch({
      model: 'my-own-model',
      availableModels: [typed, ...listed('model-a')],
      ...(history === 'typed-now' ? { liveCatalog: true as const } : {}),
    })
    await expect.poll(async () => ids(await saved(window)), { timeout: 30000 }).toContain('model-b')
    const account = await saved(window)
    expect(account.model).toBe('my-own-model')
    expect(ids(account)).toEqual(['my-own-model', 'model-a', 'model-b'])
    expect(account.availableModels[0]).toEqual({ id: 'my-own-model', name: 'my-own-model', userAdded: true })
    expect(account.modelReplacement).toBeUndefined()
    expect(account.withdrawnModels).toBeUndefined()
  })
}

test('a failing gateway changes nothing, is not asked at every event, and is asked at once when the person refreshes', acceptance('models.accounts.catalog-failing'), async ({ launch, gateway }) => {
  gateway.behave({ kind: 'refuse', status: 503, text: 'upstream busy' })
  const { window } = await launch()
  await expect.poll(() => gateway.requests.length, { timeout: 30000 }).toBe(1)
  expect(ids(await saved(window))).toEqual(['model-a', 'model-c'])
  expect((await saved(window)).keyRejected).toBeUndefined()

  await expectNoFurtherRequests(window, gateway, 1)

  const failed = await askNow(window)
  expect(gateway.requests).toHaveLength(2)
  expect(failed.modelRefresh?.failedSourceIds).toEqual([ACCOUNT])
  expect(ids(await saved(window))).toEqual(['model-a', 'model-c'])

  gateway.behave({ kind: 'list' })
  const recovered = await askNow(window)
  expect(recovered.modelRefresh?.failedSourceIds).toEqual([])
  expect(ids(await saved(window))).toEqual(['model-a', 'model-b', 'model-c'])
})

test('a refused account says so on its card in the gateway\'s words, loses nothing, and the notice clears when the gateway accepts it again', acceptance('models.accounts.catalog-refused'), async ({ launch, gateway }) => {
  const reason = 'ip blacklist denied: this gateway does not serve your network'
  gateway.behave({ kind: 'refuse', status: 403, text: reason })
  const { window } = await launch()
  await expect.poll(async () => (await saved(window)).keyRejected?.detail, { timeout: 30000 }).toBe(reason)
  const account = await saved(window)
  expect(ids(account)).toEqual(['model-a', 'model-c'])
  expect(account.apiKey).toBe(gateway.key)

  await navigateToSettings(window)
  const card = window.locator(`#ai-model [data-ai-source-id="${ACCOUNT}"]`)
  await expect(card).toContainText('The gateway refused this account’s requests')
  await card.locator('[data-ai-source-header]').click()
  await expect(card.getByText(reason, { exact: true })).toBeVisible()

  gateway.behave({ kind: 'list' })
  await askNow(window)
  await expect.poll(async () => (await saved(window)).keyRejected, { timeout: 15000 }).toBeUndefined()
  await expect(card).not.toContainText('The gateway refused this account’s requests')
  expect(ids(await saved(window))).toEqual(['model-a', 'model-b', 'model-c'])
})

for (const changed of ['key', 'address'] as const) {
  test(`a gateway with no model list is not asked again until its ${changed} changes`, acceptance('models.accounts.catalog-no-list', { changed }), async ({ launch, gateway }) => {
    gateway.behave({ kind: 'refuse', status: 404, text: HTML_404 })
    const { window } = await launch()
    await expect.poll(() => gateway.requests.length, { timeout: 30000 }).toBe(1)
    const before = await saved(window)
    expect(ids(before)).toEqual(['model-a', 'model-c'])
    expect(before.keyRejected).toBeUndefined()

    await expectNoFurtherRequests(window, gateway, 1)

    // Another key, or another address (the stub under a second prefix), is a different thing to ask.
    const elsewhere = `${gateway.baseUrl.replace(/\/gateway\/v1$/, '')}/elsewhere/v1`
    await change(window, changed === 'key' ? { apiKey: `${gateway.key}-new` } : { apiUrl: elsewhere })
    await askAtEvent(window)
    await expect.poll(() => gateway.requests.length, { timeout: 15000 }).toBe(2)
    expect(gateway.requests[1].path).toBe(changed === 'key' ? '/gateway/v1/models' : '/elsewhere/v1/models')
    expect(ids(await saved(window))).toEqual(['model-a', 'model-c'])

    await expectNoFurtherRequests(window, gateway, 2)
  })
}
