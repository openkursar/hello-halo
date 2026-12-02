import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import type { AIGroup, AISource } from '../../../src/shared/types/ai-sources'
import { test, expect, acceptance } from '../fixtures/acceptance-app'
import { listManagedConversations, openManagedConversation, readManagedConversation } from '../fixtures/acceptance-management'
import { navigateToChat } from '../fixtures/helpers'

test.setTimeout(180000)

const NOTE = 'Current model has no vision — images will be read via local OCR (text only)'
const OPUS = 'claude-opus-5-5[1m]'
const GROUP: Pick<AIGroup, 'id' | 'name'> = { id: 'opus-group', name: 'Opus group' }

function account(id: string, name: string, model: string, label: string, url: string): AISource {
  return {
    id, name, provider: 'openai', authType: 'api-key', apiUrl: `${url}/v1`, apiKey: 'local-scripted-endpoint',
    // The scripted endpoint lists only its default model; typed models survive the startup list refresh.
    model, availableModels: [{ id: model, name: label, userAdded: true }],
    createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-01T00:00:00.000Z',
  }
}

async function newConversation(page: Page, title: string) {
  const before = new Set((await listManagedConversations(page)).map(conversation => conversation.id))
  await page.getByRole('button', { name: 'New', exact: true }).click()
  await expect.poll(async () => (await listManagedConversations(page)).filter(conversation => !before.has(conversation.id)).length).toBe(1)
  const id = (await listManagedConversations(page)).find(conversation => !before.has(conversation.id))!.id
  const active = page.locator('div.group.bg-secondary.font-medium').filter({ has: page.getByTitle('Pin', { exact: true }) })
  await expect(active).toHaveCount(1)
  // The row's actions take clicks only while it is hovered, and the new row may still be settling.
  await expect(async () => {
    await active.hover()
    await active.getByTitle('More', { exact: true }).click({ timeout: 1000 })
  }).toPass({ timeout: 15000, intervals: [100, 250, 500] })
  await page.getByRole('button', { name: 'Rename', exact: true }).click()
  const input = page.getByPlaceholder('Conversation title...', { exact: true })
  await input.fill(title)
  await input.press('Enter')
  await expect.poll(async () => (await readManagedConversation(page, 'halo-temp', id)).title).toBe(title)
  return id
}

function modelPicker(page: Page) {
  return page.locator('button[aria-label][title]').filter({ has: page.locator('svg.lucide-chevron-down') })
}

async function chooseAccountModel(page: Page, conversationId: string, accountName: string, label: string, modelId: string) {
  await expect(modelPicker(page)).toHaveCount(1)
  await modelPicker(page).click()
  await page.getByTitle('Switch model', { exact: true }).click()
  const header = page.getByTitle(accountName, { exact: true })
  if (await header.getAttribute('aria-expanded') !== 'true') await header.click()
  await header.locator('..').getByRole('button', { name: label, exact: true }).click()
  await expect(page.getByTitle('Switch model', { exact: true })).toHaveCount(0)
  await expect.poll(async () => (await readManagedConversation(page, 'halo-temp', conversationId)) as { modelSourceId?: string; modelId?: string })
    .toMatchObject({ modelId })
}

async function attachImage(page: Page) {
  const data = await page.evaluate(() => {
    const canvas = document.createElement('canvas')
    canvas.width = 120
    canvas.height = 40
    const context = canvas.getContext('2d')!
    context.fillStyle = 'white'
    context.fillRect(0, 0, canvas.width, canvas.height)
    context.fillStyle = 'black'
    context.fillText('note check', 8, 24)
    return canvas.toDataURL('image/png').split(',')[1]
  })
  const before = await page.getByTitle('Remove image', { exact: true }).count()
  await page.locator('input[type="file"]').setInputFiles({ name: 'note-check.png', mimeType: 'image/png', buffer: Buffer.from(data, 'base64') })
  await expect(page.getByTitle('Remove image', { exact: true })).toHaveCount(before + 1)
}

test('the OCR note follows the account or group this chat runs on, never the model chosen elsewhere', acceptance('chat.attachments.ocr-note'), async ({ acceptanceApp, model }) => {
  // The state the note used to misread: the group was chosen last, after a text-only account.
  let page = await acceptanceApp.restart(profile => {
    const file = join(profile, '.halo/config.json')
    const config = JSON.parse(readFileSync(file, 'utf8'))
    const url = model.url
    config.aiSources.sources.push(
      account('opus-one', 'Opus one', OPUS, 'Opus 1M', url),
      account('opus-two', 'Opus two', OPUS, 'Opus 1M', url),
      account('text-only', 'Text only', 'glm-5.3', 'GLM 5.3', url),
    )
    config.aiSources.groups = [{
      ...GROUP, strategy: 'priority',
      members: [{ sourceId: 'opus-one', modelId: OPUS }, { sourceId: 'opus-two', modelId: OPUS }],
      createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-01T00:00:00.000Z',
    }]
    config.aiSources.currentId = 'text-only'
    config.aiSources.currentGroupId = GROUP.id
    writeFileSync(file, JSON.stringify(config))
  })
  await navigateToChat(page)

  // A new chat starts on the group; both of its models read images.
  const groupChat = await newConversation(page, 'Group chat')
  expect(await readManagedConversation(page, 'halo-temp', groupChat)).toMatchObject({ modelSourceId: GROUP.id, modelId: 'halo-auto' })
  await attachImage(page)
  await expect(page.getByText(NOTE, { exact: true })).toHaveCount(0)
  await modelPicker(page).click()
  const imageInput = page.locator('dl > div').filter({ hasText: 'Image input' })
  await expect(imageInput.locator('dd')).toHaveText('Supported')
  await page.keyboard.press('Escape')
  await expect(page.getByTitle('Switch model', { exact: true })).toHaveCount(0)

  // A chat on the text-only account says its images will be read as text.
  const textChat = await newConversation(page, 'Text chat')
  await chooseAccountModel(page, textChat, 'Text only', 'GLM 5.3', 'glm-5.3')
  await attachImage(page)
  await expect(page.getByText(NOTE, { exact: true })).toBeVisible()

  // Choosing an image-capable model in another chat changes neither.
  const opusChat = await newConversation(page, 'Opus chat')
  await chooseAccountModel(page, opusChat, 'Opus one', 'Opus 1M', OPUS)
  await attachImage(page)
  await expect(page.getByText(NOTE, { exact: true })).toHaveCount(0)

  await openManagedConversation(page, 'Text chat', 'halo-temp', { empty: true })
  await attachImage(page)
  await expect(page.getByText(NOTE, { exact: true })).toBeVisible()

  page = await acceptanceApp.restart()
  await openManagedConversation(page, 'Group chat', 'halo-temp', { empty: true })
  await attachImage(page)
  await expect(page.getByText(NOTE, { exact: true })).toHaveCount(0)
})
