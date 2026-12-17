import { createHash } from 'node:crypto'
import { createReadStream, existsSync, readFileSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { join } from 'node:path'
import type { HaloAPI } from '../../../src/preload'
import type { EngineSessionBinding } from '../../../src/shared/types/engine-session'
import { acceptance, expect, sendAcceptanceMessage, test, waitForAcceptanceIdle } from '../fixtures/acceptance-app'
import { modelTool, type ModelRequest } from '../fixtures/acceptance-model'
import { expectUsageTotal, replyUsageDetails } from '../fixtures/acceptance-reply-usage'
import { navigateToChat, navigateToSettings } from '../fixtures/helpers'

const claudeVersion = '2.1.310'

test.use({ sdkEngine: 'anthropic', isolatedPath: true, aiSource: async ({ model }, use) => {
  await use({ provider: 'anthropic', apiType: 'anthropic_passthrough', apiUrl: model.url, apiKey: 'local-scripted-endpoint', model: 'claude-sonnet-4-5' })
} })
test.setTimeout(120000)

test('Claude Code accounts for two model calls and one real file write', acceptance('models.engines.cc-usage'), async ({ acceptanceApp, model, window }, info) => {
  const runtime = await realpath(process.env.HALO_ACCEPTANCE_CLAUDE_CLI!)
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(runtime)) hash.update(chunk)
  await info.attach('selected-claude-code-artifact', { body: JSON.stringify({ runtime, sha256: hash.digest('hex'), expectedVersion: claudeVersion }), contentType: 'application/json' })
  const availability = await window.evaluate(() => (window as unknown as { halo: HaloAPI }).halo.getEngineAvailability())
  expect(availability).toMatchObject({ success: true, data: {
    activeEngine: 'anthropic', degradedFrom: null,
    engines: expect.arrayContaining([expect.objectContaining({ engineId: 'anthropic', available: true, version: claudeVersion })]),
  } })

  const question = 'Write two lines to the isolated project note to verify this Claude Code turn.'
  const answer = 'The two-line project note was written successfully.'
  const content = 'Scripted usage evidence\nOne isolated file\n'
  const toolId = 'usage-claude-code-write'
  const target = join(acceptanceApp.profile, '.halo/temp/artifacts', 'claude-code-usage-note.txt')
  const observed: Array<{ protocol: ModelRequest['protocol']; kind: 'write' | 'result' | 'unexpected'; successful?: boolean }> = []
  expect(existsSync(target)).toBe(false)
  model.respond(request => {
    const result = request.toolResults.find(item => item.id === toolId)
    if (result) {
      observed.push({ protocol: request.protocol, kind: 'result', successful: !result.error })
      return { text: answer }
    }
    if (request.lastUserText.includes(question) && !observed.some(item => item.kind === 'write') && request.tools.includes('Write')) {
      observed.push({ protocol: request.protocol, kind: 'write' })
      return { tools: [modelTool(request, 'Write', { file_path: target, content }, toolId)] }
    }
    observed.push({ protocol: request.protocol, kind: 'unexpected' })
    return { text: 'The requested file tool did not complete.' }
  })

  await navigateToChat(window)
  const turn = await sendAcceptanceMessage(window, question)
  await expect(window.locator('.message-assistant [data-message-content]').last()).toHaveText(answer)
  await waitForAcceptanceIdle(window, turn.conversationId)
  expect(observed).toEqual([{ protocol: 'anthropic', kind: 'write' }, { protocol: 'anthropic', kind: 'result', successful: true }])
  expect(model.exchanges).toHaveLength(2)
  expect(model.exchanges.every(exchange => exchange.completed && !exchange.cancelled)).toBe(true)
  expect(readFileSync(target, 'utf8')).toBe(content)
  const conversation = await window.evaluate(async ({ spaceId, conversationId }) => {
    const saved = await (window as unknown as { halo: HaloAPI }).halo.getConversation(spaceId, conversationId)
    if (!saved.success || !saved.data) throw new Error('Could not read the persisted Claude Code conversation')
    return saved.data as { engineBinding?: EngineSessionBinding; messages: Array<{ id: string; role: string; content: string }> }
  }, { spaceId: turn.spaceId, conversationId: turn.conversationId })
  expect(conversation.engineBinding).toMatchObject({ engineId: 'anthropic', sessionId: expect.any(String) })
  const reply = conversation.messages.find(message => message.role === 'assistant' && message.content === answer)
  if (!reply) throw new Error('The completed Claude Code reply was not persisted')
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
  await expect(window.getByRole('heading', { name: 'AI usage on this device', level: 1, exact: true })).toBeVisible()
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
  const write = tools.locator('summary').filter({ hasText: /^Write files ×1$/ })
  await write.click()
  await expect(write.locator('..').getByRole('listitem')).toHaveText(/Succeeded/)
  const files = detail.getByText('File changes', { exact: true }).locator('..')
  await expect(files).toContainText('+2')
  await expect(files).toContainText('−0')
  await expect(files).toContainText('1 files')
  expect(model.exchanges).toHaveLength(2)
})
