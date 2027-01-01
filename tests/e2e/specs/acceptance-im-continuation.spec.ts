import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { Page } from '@playwright/test'
import type { HaloAPI } from '../../../src/preload'
import { buildImSessionKey, parseNativeChatKey } from '../../../src/shared/apps/im-keys'
import { acceptance, sendAcceptanceMessage, waitForAcceptanceIdle } from '../fixtures/acceptance-app'
import { expect, OWNER_ID, showImConversation, test, waitForGuestChannel, waitForImIdle } from '../fixtures/acceptance-guest'
import { imageBudgetPng, imageDigest } from '../fixtures/acceptance-image-history'
import { openManagedPerson } from '../fixtures/acceptance-management'
import { modelTool, type ModelRequest } from '../fixtures/acceptance-model'

test.setTimeout(180000)
test.use({ sdkEngine: 'halo', aiSource: async ({ model }, use) => {
  await use({ provider: 'anthropic', model: 'claude-sonnet-4-5-20250929', apiUrl: model.url, apiKey: 'local-scripted-endpoint' })
} })

function journal(profile: string, sessionId: string) {
  const projects = join(profile, 'sdk-state', 'projects')
  const paths = readdirSync(projects, { recursive: true, encoding: 'utf8' }).filter(path => basename(path) === `${sessionId}.jsonl`)
  expect(paths).toHaveLength(1)
  return readFileSync(join(projects, paths[0]), 'utf8')
}

function checkedImages(messages: ModelRequest['messages'], toolIds: string[]) {
  const blocks = messages.flatMap(message => Array.isArray(message.content) ? message.content : [])
  const results = blocks.filter(block => block.type === 'tool_result')
  expect(blocks.filter(block => block.type === 'tool_use').map(call => call.id)).toEqual(toolIds)
  expect(results.map(result => result.tool_use_id)).toEqual(toolIds)
  expect(results.some(result => result.is_error)).toBe(false)
  const images: Array<{ id: string; digest: string }> = []
  for (const result of results) {
    if (!Array.isArray(result.content)) continue
    for (const part of result.content) {
      if (part.type !== 'image') continue
      const digest = imageDigest(part.source.data)
      images.push({ id: result.tool_use_id, digest })
      // Keep image identities rather than exporting every repeated PNG in the model trace.
      part.source.data = `sha256:${digest}`
    }
  }
  return images
}

test('continue an image-heavy WeCom conversation in the client and reopen the independent copy',
  acceptance('channels.conversations.fork-image-history'), async ({ acceptanceApp, guestApp, wecom, model, window }, info) => {
    const { appId, spaceId, workDir, profile } = guestApp
    const limit = 16 * 1024 * 1024
    // Read supplies full-size tool results, independent of compression for newly received IM attachments.
    const files = [0, 1, 2, 3, 4, 5, 6, 7, 8, 5].map((seed, index) => {
      const file = join(workDir, `inspection-${index}.png`)
      const png = imageBudgetPng(seed)
      writeFileSync(file, png)
      const data = png.toString('base64')
      return { file, id: `inspection-${index}`, digest: imageDigest(data), bytes: data.length }
    })
    const originalImages = files.map(({ id, digest }) => ({ id, digest }))
    const imageBytes = files.reduce((total, file) => total + file.bytes, 0)
    expect(imageBytes - files[5].bytes).toBeGreaterThan(limit)
    const receipt = join(workDir, 'receipt.txt')
    const toolIds = [...files.map(file => file.id), 'save-receipt']
    const first = 'Inspect the images and save a receipt for batch cedar-742.'
    const reviewed = 'I recorded the inspection of batch cedar-742.'
    const followUp = 'Keep the latest image for the report. Do not change the receipt.'
    const continued = 'The latest image is selected for the report.'
    const resume = 'Which batch is going in the report?'
    const answer = 'The report covers batch cedar-742.'
    const work: ModelRequest[] = []
    model.respond(request => {
      if (!request.tools.includes('Read')) return { text: 'Inspection report' }
      work.push(request)
      if (request.lastUserText.includes(resume)) return { text: answer }
      if (request.lastUserText.includes(followUp)) return { text: continued }
      if (work.length === 1 && request.lastUserText.includes(first)) return { tools: [
        ...files.map(({ file, id }) => modelTool(request, 'Read', { file_path: file }, id)),
        modelTool(request, 'Write', { file_path: receipt, content: 'Inspected' }, 'save-receipt'),
      ] }
      return { text: reviewed }
    })

    async function transcript(page: Page, conversationId: string) {
      const result = await page.evaluate(input => (globalThis as unknown as { halo: HaloAPI }).halo.appChatTranscript(input), { appId, spaceId, conversationId })
      expect(result.success).toBe(true)
      const data = result.data!
      expect(data.engineBinding).toMatchObject({ engineId: 'halo', sessionId: expect.any(String) })
      expect(data.messages.some(message => message.error || message.source === 'continuity-notice')).toBe(false)
      return { sessionId: data.engineBinding!.sessionId, messages: data.messages }
    }

    const sent = await wecom.sendText({ senderId: OWNER_ID, chatId: OWNER_ID, chatType: 'direct', text: first })
    await wecom.waitForReply({ requestId: sent.requestId, chatId: OWNER_ID, contains: reviewed })
    await waitForImIdle(window, guestApp, OWNER_ID)
    const sourceId = buildImSessionKey(appId, 'wecom-bot', 'direct', OWNER_ID)
    const source = await transcript(window, sourceId)
    const replyCount = wecom.replies.length
    expect(work.length).toBe(2)
    expect(checkedImages(work[1].messages, toolIds)).toEqual(originalImages)
    expect(readFileSync(receipt, 'utf8')).toBe('Inspected')
    writeFileSync(receipt, 'Signed off after inspection')

    const page = await acceptanceApp.restart()
    const original = journal(profile, source.sessionId)
    const records = original.trimEnd().split('\n').map(line => JSON.parse(line))
    expect(records.some(record => record.type === 'compact_checkpoint')).toBe(false)
    expect(checkedImages(records.map(record => record.message).filter(Boolean), toolIds)).toEqual(originalImages)
    await waitForGuestChannel(page, guestApp, wecom)
    await showImConversation(page, guestApp, OWNER_ID, reviewed)
    await page.getByRole('button', { name: 'Continue in client', exact: true }).click()
    await expect(page.locator('.message-assistant [data-message-content]').last()).toHaveText(reviewed)

    async function ask(client: Page, question: string, reply: string, conversationId?: string) {
      const before = work.length
      const turn = await sendAcceptanceMessage(client, question, { expectedTarget: conversationId ? { conversationId, spaceId } : undefined })
      await expect(client.locator('.message-assistant [data-message-content]').last()).toHaveText(reply, { timeout: 30000 })
      await waitForAcceptanceIdle(client, turn.conversationId)
      await expect(client.getByRole('dialog')).toHaveCount(0)
      expect(await client.evaluate(() => (globalThis as unknown as { acceptanceProbe: { tools: string[] } }).acceptanceProbe.tools)).toEqual([])
      expect(readFileSync(receipt, 'utf8')).toBe('Signed off after inspection')
      expect(work.length).toBe(before + 1)
      const request = work[before]
      expect(request.protocol).toBe('anthropic')
      expect(request.lastUserText).toContain(question)
      const context = conversationId ? [first, reviewed, followUp, continued, question] : [first, reviewed, question]
      for (const text of context) expect(request.text.split(text)).toHaveLength(2)
      const images = checkedImages(request.messages, toolIds)
      for (const [index, result] of work[1].toolResults.entries()) {
        expect(request.toolResults[index].text).toContain(result.text)
      }
      const saved = await transcript(client, turn.conversationId)
      return { conversationId: turn.conversationId, images, ...saved }
    }

    const copy = await ask(page, followUp, continued)
    expect(parseNativeChatKey(copy.conversationId)).toMatchObject({ appId, kind: 'local' })
    expect(copy.sessionId).not.toBe(source.sessionId)
    const checkpointLine = journal(profile, copy.sessionId).split('\n', 1)[0]
    const checkpointBytes = Buffer.byteLength(checkpointLine) + 1 // JSONL includes the newline.
    expect(checkpointBytes).toBeLessThanOrEqual(limit)
    const checkpoint = JSON.parse(checkpointLine)
    expect(checkpoint.type).toBe('compact_checkpoint')
    const retained = checkedImages(checkpoint.messages, toolIds)
    expect(retained).not.toContainEqual(originalImages[0])
    expect(retained).not.toContainEqual(originalImages[5])
    expect(retained).toContainEqual(originalImages[4])
    expect(retained.at(-1)).toEqual(originalImages.at(-1))
    expect(copy.images).toEqual(retained)

    const reopened = await acceptanceApp.restart()
    await openManagedPerson(reopened, guestApp.appName)
    await reopened.getByTitle('Opens the conversation with this digital human in the workspace chat', { exact: true }).click()
    await expect(reopened.locator('.message-assistant [data-message-content]').last()).toHaveText(continued)
    const resumed = await ask(reopened, resume, answer, copy.conversationId)
    expect(resumed.sessionId).toBe(copy.sessionId)
    expect(resumed.images).toEqual(retained)
    expect(resumed.messages.map(message => message.content)).toEqual([...source.messages.map(message => message.content), followUp, continued, resume, answer])
    expect(await transcript(reopened, sourceId)).toEqual(source)
    expect(journal(profile, source.sessionId) === original).toBe(true)
    expect(wecom.replies).toHaveLength(replyCount)
    await info.attach('im-copy-image-history', { body: JSON.stringify({ imageBytes, checkpointBytes, originalImages, retained, reopenedSameCopy: true }), contentType: 'application/json' })
  })
