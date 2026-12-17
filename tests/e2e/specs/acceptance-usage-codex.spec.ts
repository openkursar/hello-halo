import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { HaloAPI } from '../../../src/preload'
import type { EngineSessionBinding } from '../../../src/shared/types/engine-session'
import { acceptance, expect, sendAcceptanceMessage, test as base, waitForAcceptanceIdle } from '../fixtures/acceptance-app'
import { startCodexPatchModel } from '../fixtures/acceptance-codex-patch-model'
import { expectUsageTotal, replyUsageDetails } from '../fixtures/acceptance-reply-usage'
import { navigateToChat, navigateToSettings } from '../fixtures/helpers'

const codexVersion = '0.132.0'
const fixtureModel = 'gpt-5.3-codex'
const test = base.extend<{ patchModel: Awaited<ReturnType<typeof startCodexPatchModel>> }>({
  patchModel: async ({}, use) => {
    const model = await startCodexPatchModel()
    try { await use(model) } finally { await model.close() }
  },
})

test.use({
  sdkEngine: 'codex',
  isolatedPath: true,
  diagnoseShutdown: true,
  prepareProfile: async ({}, use) => {
    await use(profile => {
      const codexHome = join(profile, '.halo', 'codex')
      mkdirSync(codexHome, { recursive: true })
      // Native marketplace startup would contact GitHub independently of the loopback model.
      writeFileSync(join(codexHome, 'config.toml'), '[features]\nplugins = false\n', { flag: 'wx' })
    })
  },
  aiSource: async ({ patchModel }, use) => {
    await use({ provider: 'openai', apiType: 'responses', apiUrl: patchModel.url, apiKey: 'local-scripted-endpoint', model: fixtureModel })
  },
})
test.setTimeout(120000)

test('Codex accounts for two model calls and one native file patch', acceptance('models.engines.codex-usage'), async ({ acceptanceApp, model, patchModel, window }, info) => {
  const identity = JSON.parse(readFileSync(process.env.HALO_ACCEPTANCE_CODEX_PROVENANCE!, 'utf8'))
  await info.attach('selected-codex-artifact', { body: JSON.stringify({ version: identity.version, platform: identity.platform, arch: identity.arch, sha256: identity.sha256 }), contentType: 'application/json' })
  const availability = await window.evaluate(() => (window as unknown as { halo: HaloAPI }).halo.getEngineAvailability())
  expect(availability).toMatchObject({ success: true, data: {
    activeEngine: 'codex', degradedFrom: null,
    engines: expect.arrayContaining([expect.objectContaining({ engineId: 'codex', available: true, version: codexVersion })]),
  } })

  const question = 'Create the two-line local evidence file with the patch tool.'
  const answer = 'The native patch created the two-line note.'
  const name = 'codex-usage-note.txt'
  const content = 'Native Codex patch evidence\nOne isolated file\n'
  const target = join(acceptanceApp.profile, '.halo/temp/artifacts', name)
  const patch = `*** Begin Patch\n*** Add File: ${name}\n${content.trimEnd().split('\n').map(line => `+${line}`).join('\n')}\n*** End Patch\n`
  const toolId = 'codex-usage-patch'
  const stages: string[] = []
  expect(existsSync(target)).toBe(false)
  patchModel.respond(request => {
    const result = request.results.find(item => item.id === toolId)
    if (stages.length === 0 && request.prompt.includes(question) && request.tools.includes('apply_patch')) {
      stages.push('advertised patch')
      return { callId: toolId, patch }
    }
    if (stages.length === 1 && result?.text.includes(name)) {
      stages.push('returned patch result')
      return { text: answer }
    }
    stages.push('unexpected request')
    return { text: 'The native patch did not complete.' }
  })

  await navigateToChat(window)
  const turn = await sendAcceptanceMessage(window, question)
  expect(turn.spaceId).toBe('halo-temp')
  await expect(window.locator('.message-assistant [data-message-content]').last()).toBeVisible()
  await waitForAcceptanceIdle(window, turn.conversationId)
  await info.attach('codex-scripted-patch-exchange', { body: JSON.stringify({ exchanges: patchModel.exchanges.map(({ request, ...exchange }) => ({ ...exchange, model: request.model, prompted: request.prompt.includes(question), patchAdvertised: request.tools.includes('apply_patch'), results: request.results })), errors: patchModel.errors }, null, 2), contentType: 'application/json' })
  expect(patchModel.errors).toEqual([])
  expect(stages).toEqual(['advertised patch', 'returned patch result'])
  await expect(window.locator('.message-assistant [data-message-content]').last()).toHaveText(answer)
  expect(patchModel.exchanges.map(exchange => [exchange.request.model, exchange.completed])).toEqual([[fixtureModel, true], [fixtureModel, true]])
  expect(model.exchanges).toHaveLength(0)
  expect(readFileSync(target, 'utf8')).toBe(content)
  const conversation = await window.evaluate(async ({ spaceId, conversationId }) => {
    const saved = await (window as unknown as { halo: HaloAPI }).halo.getConversation(spaceId, conversationId)
    if (!saved.success || !saved.data) throw new Error('Could not read the persisted Codex conversation')
    return saved.data as { engineBinding?: EngineSessionBinding; messages: Array<{ id: string; role: string; content: string }> }
  }, turn)
  expect(conversation.engineBinding).toMatchObject({ engineId: 'codex', sessionId: expect.any(String) })
  const reply = conversation.messages.find(message => message.role === 'assistant' && message.content === answer)
  if (!reply) throw new Error('The completed Codex reply was not persisted')
  const usage = window.locator(`[data-message-id=${JSON.stringify(reply.id)}]`).getByRole('button', { name: 'Usage for this reply', exact: true })
  await usage.press('Enter')
  const tooltip = replyUsageDetails(window)
  await expect(tooltip.getByText('2 model calls', { exact: true })).toBeVisible()
  await expectUsageTotal(tooltip, 240)
  await usage.press('Escape')
  await expect(tooltip).toHaveCount(0)

  await navigateToSettings(window)
  const usageCard = window.locator('#usage')
  await usageCard.scrollIntoViewIfNeeded()
  await usageCard.getByRole('button', { name: 'View full statistics', exact: true }).click()
  const activity = window.getByRole('region', { name: 'Recent activity', exact: true }).getByRole('button', { name: /Space chat.*Succeeded/ })
  await expect(activity).toHaveCount(1)
  await activity.click()
  const detail = window.getByRole('dialog', { name: /^Space chat/ })
  const calls = detail.getByRole('heading', { name: '2 model calls', exact: true }).locator('..').getByRole('listitem')
  await expect(calls).toHaveCount(2)
  for (const call of await calls.all()) {
    await expect(call).toContainText('120')
    await expect(call).toContainText('Succeeded')
  }
  const tools = detail.getByRole('heading', { name: 'Tools · 1 calls', exact: true }).locator('..')
  const edit = tools.locator('summary').filter({ hasText: /^Edit files ×1$/ })
  await edit.click()
  await expect(edit.locator('..').getByRole('listitem')).toHaveText(/Succeeded/)
  const files = detail.getByText('File changes', { exact: true }).locator('..')
  await expect(files).toContainText('+2')
  await expect(files).toContainText('−0')
  await expect(files).toContainText('1 files')
  expect(patchModel.exchanges).toHaveLength(2)
})
