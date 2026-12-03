import type { Page } from '@playwright/test'
import type { HaloAPI } from '../../../src/preload'
import { test, expect } from '../fixtures/acceptance-app'
import { openManagedConversation } from '../fixtures/acceptance-management'
import { captureEngineSetup, engineSetupVisualOutput, listOptionsInline } from '../fixtures/engine-setup'
import { SCRIPTED_MODEL } from '../fixtures/acceptance-scripted-model'

test.setTimeout(120000)

const binding = (caseId: string) => ({ annotation: { type: 'acceptance', description: JSON.stringify({ caseId, evidence: 'app-e2e', mode: 'none', variant: { entry: 'conversation' } }) } })

interface StoredSelection { modelSourceId?: string; modelId?: string; engineOverride?: string }

async function createConversation(window: Page, title: string): Promise<string> {
  const created = await window.evaluate(title => (globalThis as unknown as { halo: HaloAPI }).halo.createConversation('halo-temp', title), title)
  expect(created.success).toBe(true)
  return (created.data as { id: string }).id
}

async function readConversation(window: Page, id: string): Promise<StoredSelection> {
  const read = await window.evaluate(id => (globalThis as unknown as { halo: HaloAPI }).halo.getConversation('halo-temp', id), id)
  expect(read.success).toBe(true)
  return read.data as StoredSelection
}

async function openEnginePicker(window: Page) {
  await window.getByRole('button', { name: SCRIPTED_MODEL, exact: true }).first().click()
  const advanced = window.getByRole('button', { name: 'Advanced', exact: true }).last()
  if (await advanced.getAttribute('aria-expanded') !== 'true') await advanced.click()
  const picker = window.getByLabel('Conversation engine', { exact: true })
  await expect(picker).toBeEnabled()
  return picker
}

test.describe('a remembered model account that was removed', () => {
  test.use({ selectedModel: 'removed-account-model' })

  test('does not block changing the conversation engine', binding('models.engines.removed-account'), async ({ window, model }, info) => {
    const title = 'Removed account engine change'
    const id = await createConversation(window, title)
    const pinned = await window.evaluate(id => (globalThis as unknown as { halo: HaloAPI }).halo.updateConversation('halo-temp', id, { modelSourceId: 'acceptance-selected', modelId: 'removed-account-model' }), id)
    expect(pinned.success).toBe(true)
    const removed = await window.evaluate(() => (globalThis as unknown as { halo: HaloAPI }).halo.aiSourcesDeleteSource('acceptance-selected'))
    expect(removed.success).toBe(true)
    await window.reload()
    await openManagedConversation(window, title, 'halo-temp', { empty: true })

    const picker = await openEnginePicker(window)
    await picker.selectOption('halo')
    await window.getByRole('button', { name: 'Change engine', exact: true }).click()
    await expect.poll(async () => (await readConversation(window, id)).engineOverride).toBe('halo')
    await expect(window.getByText('The selected model account is unavailable', { exact: false })).toHaveCount(0)
    await info.attach('engine-changed-after-account-removed', { body: await window.screenshot(), contentType: 'image/png' })

    const saved = await readConversation(window, id)
    expect(saved.modelSourceId).toBe('acceptance-selected')
    expect(saved.modelId).toBe('removed-account-model')
    expect(model.exchanges).toHaveLength(0)
  })
})

test.describe('a model account Codex cannot use', () => {
  test.use({ aiSource: async ({ model }, use) => use({ provider: 'anthropic', apiKey: 'local-scripted-endpoint', apiUrl: model.url, model: SCRIPTED_MODEL, apiType: 'anthropic_passthrough' }) })

  test('greys Codex out and says why under the conversation engine picker', binding('models.engines.account-reason'), async ({ window, model }, info) => {
    const title = 'Engine account reason'
    const id = await createConversation(window, title)
    await window.reload()
    await openManagedConversation(window, title, 'halo-temp', { empty: true })

    const picker = await openEnginePicker(window)
    const codex = picker.locator('option[value="codex"]')
    await expect(codex).toBeDisabled()
    await expect(codex).toHaveText('Codex SDK · Incompatible account')
    const reason = window.getByText('Codex SDK needs an OpenAI-compatible model account (Chat Completions or Responses).', { exact: true })
    await expect(reason).toBeVisible()
    await expect(window.getByText(/cannot be used\.$|cannot use a load-balancing group/)).toHaveCount(0)
    await info.attach('conversation-engine-account-reason', { body: await window.screenshot(), contentType: 'image/png' })
    expect((await readConversation(window, id)).engineOverride).toBeUndefined()
    expect(model.exchanges).toHaveLength(0)

    if (engineSetupVisualOutput) {
      await window.keyboard.press('Escape')
      await captureEngineSetup(window, 'conversation-engine-account-reason', async () => {
        await window.keyboard.press('Escape')
        const shown = await openEnginePicker(window)
        await expect(window.getByText('Codex SDK needs an OpenAI-compatible model account (Chat Completions or Responses).', { exact: true })).toBeVisible()
        await listOptionsInline(shown)
        return shown
      })
    }
  })
})
