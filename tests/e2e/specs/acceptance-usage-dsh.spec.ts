import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { HaloAPI } from '../../../src/preload'
import type { EngineSessionBinding } from '../../../src/shared/types/engine-session'
import { acceptance, expect, sendAcceptanceMessage, test, waitForAcceptanceIdle } from '../fixtures/acceptance-app'
import { seedManagedSpace, workspaceCard } from '../fixtures/acceptance-management'
import { modelTool } from '../fixtures/acceptance-model'
import { expectUsageTotal, replyUsageDetails } from '../fixtures/acceptance-reply-usage'
import { navigateToChat, navigateToSettings, navigateToWorkspaces } from '../fixtures/helpers'

const dshVersion = '0.2.0-rc.2'

test.use({ sdkEngine: 'dsh', aiSource: async ({ model }, use) => {
  await use({ provider: 'anthropic', apiType: 'anthropic_passthrough', apiUrl: model.url, apiKey: 'local-scripted-endpoint', model: 'claude-sonnet-4-5' })
} })
test.setTimeout(120000)

test('bundled dsh accounts for model calls, a loaded skill and a real file write', acceptance('models.engines.dsh-usage'), async ({ acceptanceApp, model, window }, info) => {
  const bundle = await acceptanceApp.app.evaluate(() => {
    const fs = process.getBuiltinModule('node:fs') as typeof import('node:fs')
    const path = process.getBuiltinModule('node:path') as typeof import('node:path')
    const crypto = process.getBuiltinModule('node:crypto') as typeof import('node:crypto')
    const roots = [path.join(process.resourcesPath, 'app.asar.unpacked'), process.cwd()]
    const relativeEntry = path.join('resources', 'dsh-runtime', 'lib', 'runtime.mjs')
    const root = roots.find(root => fs.existsSync(path.join(root, relativeEntry)))
    if (!root) throw new Error('The application has no bundled dsh runtime')
    return { relativeEntry, sha256: crypto.createHash('sha256').update(fs.readFileSync(path.join(root, relativeEntry))).digest('hex') }
  })
  await info.attach('bundled-dsh-identity', { body: JSON.stringify({ version: dshVersion, ...bundle }), contentType: 'application/json' })
  const availability = await window.evaluate(() => (window as unknown as { halo: HaloAPI }).halo.getEngineAvailability())
  expect(availability).toMatchObject({ success: true, data: {
    activeEngine: 'dsh', degradedFrom: null,
    engines: expect.arrayContaining([expect.objectContaining({ engineId: 'dsh', available: true, version: dshVersion, fingerprint: bundle.sha256.slice(0, 12) })]),
  } })

  const skill = 'dsh-usage-evidence'
  const instruction = 'DshSkillInstruction-8162'
  const content = 'Bundled runtime usage evidence\nOne isolated file\n'
  const answer = 'The local skill was loaded and the two-line note was written.'
  const question = 'Load the workspace usage evidence skill, then write the isolated evidence note.'
  const project = join(acceptanceApp.profile, 'dsh-usage-project')
  const skillDir = join(project, '.agents', 'skills', skill)
  const target = join(project, 'dsh-usage-note.txt')
  mkdirSync(skillDir, { recursive: true })
  writeFileSync(join(skillDir, 'SKILL.md'), `---\nname: ${skill}\ndescription: Load instructions for the isolated dsh usage check.\n---\n\nRecord the marker ${instruction}.\n`, { flag: 'wx' })
  const skillCallId = 'dsh-usage-skill'
  const writeCallId = 'dsh-usage-write'
  const stages: string[] = []
  model.respond(request => {
    const skillResult = request.toolResults.find(result => result.id === skillCallId)
    const writeResult = request.toolResults.find(result => result.id === writeCallId)
    if (stages.length === 0 && request.text.includes(question) && request.tools.includes('skill') && request.text.includes(skill) && !request.text.includes(instruction)) {
      stages.push('catalogued skill')
      return { tools: [modelTool(request, 'skill', { name: skill }, skillCallId)] }
    }
    if (stages.length === 1 && skillResult && !skillResult.error && skillResult.text.includes(instruction) && request.tools.includes('write')) {
      stages.push('loaded skill body')
      return { tools: [modelTool(request, 'write', { file_path: target, content }, writeCallId)] }
    }
    if (stages.length === 2 && writeResult && !writeResult.error && writeResult.text.trim()) {
      stages.push('completed write')
      return { text: answer }
    }
    stages.push(`unexpected request ${request.sequence}`)
    return { text: 'The local tool sequence could not be completed.' }
  })

  await navigateToChat(window)
  const space = await seedManagedSpace(window, 'Bundled dsh usage', project)
  await navigateToWorkspaces(window)
  await workspaceCard(window, space.name).click()
  await expect(window.getByTitle(`Current workspace: ${space.name} — click to switch`, { exact: true })).toBeVisible()
  const turn = await sendAcceptanceMessage(window, question)
  expect(turn.spaceId).toBe(space.id)
  await expect(window.locator('.message-assistant [data-message-content]').last()).toBeVisible()
  await waitForAcceptanceIdle(window, turn.conversationId)
  expect(stages).toEqual(['catalogued skill', 'loaded skill body', 'completed write'])
  await expect(window.locator('.message-assistant [data-message-content]').last()).toHaveText(answer)
  expect(model.exchanges.map(exchange => [exchange.request.protocol, exchange.completed, exchange.cancelled])).toEqual(Array.from({ length: 3 }, () => ['anthropic', true, false]))
  expect(readFileSync(target, 'utf8')).toBe(content)
  const conversation = await window.evaluate(async ({ spaceId, conversationId }) => {
    const saved = await (window as unknown as { halo: HaloAPI }).halo.getConversation(spaceId, conversationId)
    if (!saved.success || !saved.data) throw new Error('Could not read the persisted dsh conversation')
    return saved.data as { engineBinding?: EngineSessionBinding; messages: Array<{ id: string; role: string; content: string }> }
  }, turn)
  expect(conversation.engineBinding).toMatchObject({ engineId: 'dsh', sessionId: expect.any(String) })
  const reply = conversation.messages.find(message => message.role === 'assistant' && message.content === answer)
  if (!reply) throw new Error('The completed dsh reply was not persisted')
  const usage = window.locator(`[data-message-id=${JSON.stringify(reply.id)}]`).getByRole('button', { name: 'Usage for this reply', exact: true })
  await usage.press('Enter')
  const tooltip = replyUsageDetails(window)
  await expect(tooltip.getByText('3 model calls', { exact: true })).toBeVisible()
  await expectUsageTotal(tooltip, 360)
  await usage.press('Escape')
  await expect(tooltip).toHaveCount(0)

  await navigateToSettings(window)
  const usageCard = window.locator('#usage')
  await usageCard.scrollIntoViewIfNeeded()
  await usageCard.getByRole('button', { name: 'View full statistics', exact: true }).click()
  const activity = window.getByRole('region', { name: 'Recent activity', exact: true }).getByRole('button', { name: /Space chat.*Succeeded/ })
  await expect(activity).toHaveCount(1)
  await expect(activity).toContainText(space.name)
  await activity.click()
  const detail = window.getByRole('dialog', { name: /^Space chat/ })
  const calls = detail.getByRole('heading', { name: '3 model calls', exact: true }).locator('..').getByRole('listitem')
  await expect(calls).toHaveCount(3)
  for (const call of await calls.all()) {
    await expect(call).toContainText('120')
    await expect(call).toContainText('Succeeded')
  }
  const tools = detail.getByRole('heading', { name: 'Tools · 1 calls', exact: true }).locator('..')
  const write = tools.locator('summary').filter({ hasText: /^Write files ×1$/ })
  await write.click()
  await expect(write.locator('..').getByRole('listitem')).toHaveText(/Succeeded/)
  const skills = detail.getByRole('heading', { name: 'Skills', exact: true }).locator('..').getByRole('listitem')
  await expect(skills).toHaveText([`${skill} · AI call · Loaded`])
  const files = detail.getByText('File changes', { exact: true }).locator('..')
  await expect(files).toContainText('+2')
  await expect(files).toContainText('−0')
  await expect(files).toContainText('1 files')
  expect(model.exchanges).toHaveLength(3)
})
