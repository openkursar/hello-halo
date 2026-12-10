import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { HaloAPI } from '../../../src/preload'
import { test, expect } from '../fixtures/acceptance-app'
import { openManagedConversation } from '../fixtures/acceptance-management'
import { expectSetupCardInView } from '../fixtures/engine-setup'

test.use({ startupObserver: fileURLToPath(new URL('../fixtures/runtime-idle-observer.cjs', import.meta.url)) })

const binding = { annotation: { type: 'acceptance', description: JSON.stringify({ caseId: 'models.engines.setup-entry', evidence: 'app-e2e', mode: 'none', variant: { entry: 'conversation' } }) } }

test('an engine that is not set up opens its setup from the conversation engine picker', binding, async ({ acceptanceApp, window, model }, info) => {
  const title = 'Engine setup entry'
  const created = await window.evaluate(title => (globalThis as unknown as { halo: HaloAPI }).halo.createConversation('halo-temp', title), title)
  expect(created.success).toBe(true)
  const conversationId = (created.data as { id: string }).id
  // A conversation created through the API reaches the list on its next read.
  await window.reload()
  await openManagedConversation(window, title, 'halo-temp', { empty: true })

  await window.getByRole('button', { name: 'gpt-4o', exact: true }).click()
  await window.getByRole('button', { name: 'Advanced', exact: true }).click()
  const picker = window.getByLabel('Conversation engine', { exact: true })
  await expect(picker).toBeEnabled()
  for (const [engine, label] of [['anthropic', 'Claude Code'], ['codex', 'Codex SDK']] as const) {
    const option = picker.locator(`option[value="${engine}"]`)
    await expect(option).toHaveText(`${label} · Set up…`)
    await expect(option).toBeEnabled()
  }
  await expect(picker.locator('option', { hasText: 'Unavailable' })).toHaveCount(0)
  await info.attach('conversation-engine-picker', { body: await window.screenshot(), contentType: 'image/png' })

  await picker.selectOption('codex')
  const panel = window.getByRole('region', { name: 'Codex setup', exact: true })
  await expectSetupCardInView(window, panel)
  await expect(window.getByRole('alertdialog')).toHaveCount(0)
  await info.attach('codex-setup-from-picker', { body: await window.screenshot(), contentType: 'image/png' })

  const saved = await window.evaluate(id => (globalThis as unknown as { halo: HaloAPI }).halo.getConversation('halo-temp', id), conversationId)
  expect(saved.success).toBe(true)
  expect((saved.data as { engineOverride?: string }).engineOverride).toBeUndefined()
  const config = JSON.parse(readFileSync(join(acceptanceApp.profile, '.halo', 'config.json'), 'utf8'))
  expect(config.agent.sdkEngine).toBe('halo')
  expect(config.agent.codexRuntime?.selectedPath).toBeUndefined()
  expect(model.exchanges).toHaveLength(0)

  // The same observer as the idle-settings case: only listing Halo's own runtime folders is allowed.
  const observation = JSON.parse(readFileSync(join(acceptanceApp.profile, '.halo', 'runtime-idle-observation.json'), 'utf8'))
  expect(observation.pid).toBe(acceptanceApp.app.process().pid)
  expect(observation.truncated).toBe(false)
  const allowedRoots = ['claude-code', 'codex'].map(name => join(acceptanceApp.profile, '.halo', 'runtimes', name))
  expect(observation.operations.filter((item: { operation: string; path: string }) => item.operation !== 'opendir' || !allowedRoots.includes(item.path))).toEqual([])
  expect(observation.children).toEqual([])
  await info.attach('setup-entry-runtime-observation', { body: JSON.stringify(observation), contentType: 'application/json' })
})
