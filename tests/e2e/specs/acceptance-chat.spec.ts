import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { deflateSync } from 'node:zlib'
import { join } from 'node:path'
import { test, expect, acceptance, sendAcceptanceMessage, waitForAcceptanceIdle, readAcceptanceConversation } from '../fixtures/acceptance-app'
import { createModelGate, modelTool, startAcceptanceModel, type ModelRequest } from '../fixtures/acceptance-model'
import type { HaloAPI } from '../../../src/preload'
import { navigateToChat } from '../fixtures/helpers'
import { conversationRow, openManagedConversation, refreshConversationList, seedManagedConversation } from '../fixtures/acceptance-management'

test.setTimeout(90000)

test('space messages survive an application restart and remain available to the next turn', acceptance('chat.messages.persist'), async ({ acceptanceApp, model, window }) => {
  const token = randomUUID()
  let replies = 0
  const receivedContext: boolean[] = []
  model.respond(request => {
    if (request.lastUserText.includes(`Remember this reference: ${token}`)) return { text: `Reference saved: ${token}` }
    if (request.lastUserText.includes('Repeat the reference I gave you.')) {
      receivedContext.push(request.text.includes(`Remember this reference: ${token}`))
      replies++
      return { text: `The reference is ${token}` }
    }
    throw new Error(`Unexpected chat request ${request.sequence}`)
  })
  await navigateToChat(window)
  const first = await sendAcceptanceMessage(window, `Remember this reference: ${token}`)
  await expect(window.locator('.message-assistant').last()).toContainText(`Reference saved: ${token}`)
  await waitForAcceptanceIdle(window, first.conversationId)
  expect(await window.locator('textarea').first().inputValue()).toBe('')
  const second = await sendAcceptanceMessage(window, 'Repeat the reference I gave you.')
  expect(second.conversationId).toBe(first.conversationId)
  await expect(window.locator('.message-assistant').last()).toContainText(`The reference is ${token}`)
  await waitForAcceptanceIdle(window, first.conversationId)
  const saved = await readAcceptanceConversation(window, first.spaceId, first.conversationId)
  expect(saved.messages.filter(message => message.role === 'user')).toHaveLength(2)
  expect(saved.messages.filter(message => message.role === 'assistant').at(-1)?.content).toContain(token)

  const reopened = await acceptanceApp.restart()
  await navigateToChat(reopened)
  await reopened.getByText(saved.title, { exact: true }).first().click()
  await expect(reopened.locator('.message-assistant').last()).toContainText(`The reference is ${token}`)
  const resumed = await sendAcceptanceMessage(reopened, 'Repeat the reference I gave you.')
  expect(resumed.conversationId).toBe(first.conversationId)
  await expect(reopened.locator('.message-assistant').last()).toContainText(`The reference is ${token}`)
  await waitForAcceptanceIdle(reopened, resumed.conversationId)
  const afterRestart = await readAcceptanceConversation(reopened, first.spaceId, first.conversationId)
  expect(afterRestart.messages.filter(message => message.role === 'user')).toHaveLength(3)
  expect(replies).toBe(2)
  expect(receivedContext, 'The model must receive the original reference both before and after restart').toEqual([true, true])
})

for (const { engine, protocol } of [
  { engine: 'halo', protocol: 'openai' },
  { engine: 'anthropic', protocol: 'openai' },
  { engine: 'anthropic', protocol: 'anthropic' },
] as const) test.describe(`Live supplements on ${engine} through ${protocol}`, () => {
  test.use({ sdkEngine: engine })
  if (protocol === 'anthropic') test.use({ aiSource: async ({ model }, use) => use({
    provider: 'anthropic', apiKey: 'local-scripted-endpoint', apiUrl: model.url, model: 'gpt-4o', apiType: 'anthropic_passthrough',
  }) })
  const binding = engine === 'halo' ? acceptance('chat.messages.live-input') : acceptance('chat.messages.cc-live-input', { protocol })
  test('supplements sent while a real tool is running reach the next model step', binding, async ({ acceptanceApp, model, window }) => {
    const ready = join(acceptanceApp.profile, 'command-ready')
    const released = join(acceptanceApp.profile, 'command-released')
    const script = join(acceptanceApp.profile, 'wait-for-supplement.cjs')
    const initial = `Begin the work and wait for my supplement: ${randomUUID()}`
    const firstSupplement = `Include this late instruction: ${randomUUID()}`
    const secondSupplement = `Also preserve this second instruction: ${randomUUID()}`
    const answer = 'The controlled tool has finished.'
    const toolId = 'acceptance-wait-tool'
    writeFileSync(script, [
      'const fs = require("node:fs")',
      `fs.writeFileSync(${JSON.stringify(ready)}, 'ready')`,
      'const started = Date.now()',
      `const timer = setInterval(() => { if (fs.existsSync(${JSON.stringify(released)})) { clearInterval(timer); process.stdout.write('ACCEPTANCE_COMMAND_FINISHED'); } else if (Date.now() - started > 20000) { clearInterval(timer); process.stderr.write('The test did not release the command'); process.exitCode = 1; } }, 40)`,
    ].join('\n'))
    const command = `"${process.execPath}" "${script}"`
    const work: ModelRequest[] = []
    model.respond(request => {
      if (!request.tools.includes('Bash') || !request.text.includes(initial)) return { text: 'Auxiliary reply.' }
      work.push(request)
      if (work.length === 1) return { tools: [modelTool(request, 'Bash', { command, timeout: 30000, run_in_background: false }, toolId)] }
      return { text: answer }
    })

    await navigateToChat(window)
    const turn = await sendAcceptanceMessage(window, initial)
    try {
      await expect.poll(() => existsSync(ready), { timeout: 20000 }).toBe(true)
      await expect(window.getByTitle('Stop generation (Esc)', { exact: true })).toBeVisible()
      for (const supplement of [firstSupplement, secondSupplement]) {
        await window.locator('textarea').first().fill(supplement)
        await window.locator('[data-onboarding="send-button"]').click()
        await expect(window.locator('textarea').first()).toHaveValue('')
      }
      const readHistory = () => readAcceptanceConversation(window, turn.spaceId, turn.conversationId)
      await expect.poll(async () => (await readHistory()).messages.filter(message => message.role === 'user').map(message => message.content)).toEqual([initial, firstSupplement, secondSupplement])
      expect(work).toHaveLength(1)
      writeFileSync(released, 'continue')

      await expect(window.locator('.message-assistant').last()).toContainText(answer, { timeout: 30000 })
      await waitForAcceptanceIdle(window, turn.conversationId)
      const toolResult = work[1]?.toolResults.find(result => result.id === toolId)
      expect(toolResult).toMatchObject({ error: false, text: expect.stringContaining('ACCEPTANCE_COMMAND_FINISHED') })
      expect(work[1].protocol).toBe(protocol)
      const nextText = work[1].text
      expect(nextText.split(firstSupplement)).toHaveLength(2)
      expect(nextText.split(secondSupplement)).toHaveLength(2)
      expect(nextText.indexOf(firstSupplement)).toBeLessThan(nextText.indexOf(secondSupplement))
      if (engine === 'anthropic' && protocol === 'openai') {
        const supplementRoles = work[1].messages.filter(message => [firstSupplement, secondSupplement].some(text => JSON.stringify(message.content ?? '').includes(text))).map(message => message.role)
        expect(supplementRoles.every(role => role === 'user' || role === 'tool')).toBe(true)
      }
      expect(work).toHaveLength(2)
      expect(model.errors).toEqual([])

      const history = await window.evaluate(async ({ spaceId, conversationId }) => {
        const result = await (globalThis as unknown as { halo: HaloAPI }).halo.getConversation(spaceId, conversationId)
        return result.data as { engineBinding?: { engineId: string }; messages: Array<{ role: string; content: string }> }
      }, turn)
      expect(history.engineBinding).toMatchObject({ engineId: engine })
      expect(history.messages.filter(message => message.role === 'assistant').map(message => message.content)).toEqual([answer])
      expect(history.messages.filter(message => message.role === 'user').map(message => message.content)).toEqual([initial, firstSupplement, secondSupplement])
    } finally {
      writeFileSync(released, 'cleanup')
    }
  })
})

test('an image selected in the composer reaches the model and remains in message history', acceptance('chat.attachments.image'), async ({ model, window }) => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l1sAAAAASUVORK5CYII=', 'base64')
  let imageCount = 0
  model.respond(request => {
    expect(request.lastUserText).toContain('Check the attached image.')
    const parts = request.messages.filter(message => message.role === 'user').flatMap(message => Array.isArray(message.content) ? message.content : [])
    const images = parts.filter(part => part.type === 'image_url' || part.type === 'image')
    expect(images).toHaveLength(1)
    const image = images[0]
    if (image.type === 'image_url') expect(image.image_url.url).toMatch(/^data:image\/(png|jpeg|webp);base64,.+/)
    else expect(image.source).toMatchObject({ type: 'base64', data: expect.any(String) })
    imageCount++
    return { text: 'The attached image arrived with your message.' }
  })
  await navigateToChat(window)
  await window.locator('input[type="file"]').setInputFiles({ name: 'acceptance-image.png', mimeType: 'image/png', buffer: png })
  await expect(window.getByTitle('Remove image', { exact: true })).toBeVisible()
  const turn = await sendAcceptanceMessage(window, 'Check the attached image.')
  await expect(window.locator('.message-assistant').last()).toContainText('The attached image arrived with your message.')
  await waitForAcceptanceIdle(window, turn.conversationId)
  const history = await readAcceptanceConversation(window, turn.spaceId, turn.conversationId)
  expect(history.messages.find(message => message.role === 'user')?.images).toHaveLength(1)
  expect(imageCount).toBe(1)
  await window.getByRole('button', { name: 'Conversation', exact: true }).first().click()
  await expect(window.locator('.message-user img').first()).toBeVisible()
})

test('reading an empty image leaves the conversation usable for a follow-up', acceptance('chat.attachments.empty-tool-image'), async ({ acceptanceApp, model, window }) => {
  const image = join(acceptanceApp.profile, '.halo/temp/artifacts', 'empty-image.png')
  writeFileSync(image, '')
  model.respond(request => {
    if (request.lastUserText.includes('Continue after the unavailable image.')) return { text: 'The follow-up completed.' }
    const result = request.toolResults.find(item => item.id === 'read-empty-image')
    if (result) return { text: 'The image file is empty; no image was attached.' }
    return { tools: [modelTool(request, 'Read', { file_path: image }, 'read-empty-image')] }
  })
  await navigateToChat(window)
  const first = await sendAcceptanceMessage(window, `Read the image at ${image}.`)
  await expect(window.locator('.message-assistant').last()).toContainText('The image file is empty; no image was attached.')
  await waitForAcceptanceIdle(window, first.conversationId)
  const next = await sendAcceptanceMessage(window, 'Continue after the unavailable image.')
  expect(next.conversationId).toBe(first.conversationId)
  await expect(window.locator('.message-assistant').last()).toContainText('The follow-up completed.')
  await waitForAcceptanceIdle(window, next.conversationId)
  expect(model.exchanges).toHaveLength(3)
  expect(model.exchanges[1].request.toolResults.find(item => item.id === 'read-empty-image')?.text).toContain('No image was attached.')
  for (const exchange of model.exchanges) {
    const messages = JSON.stringify(exchange.request.messages)
    expect(messages).not.toContain('"type":"image"')
    expect(messages).not.toContain('"type":"image_url"')
  }
  const history = await readAcceptanceConversation(window, next.spaceId, next.conversationId)
  expect(history.messages.filter(message => message.role === 'user')).toHaveLength(2)
  expect(history.messages.at(-1)?.content).toContain('The follow-up completed.')
})

function imageBudgetPng(seed: number): Buffer {
  const chunk = (name: string, data: Buffer) => {
    const type = Buffer.from(name)
    const body = Buffer.concat([type, data])
    let crc = 0xffffffff
    for (const byte of body) {
      crc ^= byte
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0)
    }
    const header = Buffer.alloc(4)
    header.writeUInt32BE(data.length)
    const checksum = Buffer.alloc(4)
    checksum.writeUInt32BE((crc ^ 0xffffffff) >>> 0)
    return Buffer.concat([header, body, checksum])
  }
  const width = 768
  const height = 640
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 2
  const pixels = Buffer.alloc((width * 3 + 1) * height)
  createHash('shake256', { outputLength: pixels.length }).update(`image-budget-${seed}`).digest().copy(pixels)
  for (let row = 0; row < height; row++) pixels[row * (width * 3 + 1)] = 0
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), chunk('IDAT', deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))])
}

function imageDigest(data: string) {
  return createHash('sha256').update(data).digest('hex')
}

function imageParts(value: unknown): Array<Record<string, any>> {
  if (!value || typeof value !== 'object') return []
  const part = value as Record<string, any>
  if (part.type === 'image' && part.source?.type === 'base64') return [part]
  if (part.type === 'image_url' && typeof part.image_url?.url === 'string') return [part]
  return Object.values(part).flatMap(imageParts)
}

test('a refused deletion leaves the running answer intact', acceptance('conversations.organize.delete-running'), async ({ model, window }, info) => {
  const gate = createModelGate()
  model.respond(() => ({ text: 'Still working on this answer.', hold: gate.promise }))
  const chat = await seedManagedConversation(window, 'halo-temp', 'Ongoing review', [])
  await refreshConversationList(window)
  await openManagedConversation(window, chat.title, 'halo-temp', { empty: true })
  const turn = await sendAcceptanceMessage(window, 'Review this draft.', { expectedTarget: { spaceId: 'halo-temp', conversationId: chat.id } })
  try {
    await expect(window.locator('.message-assistant').last()).toContainText('Still working on this answer.')
    const saved = await readAcceptanceConversation(window, turn.spaceId, chat.id)
    for (const width of [1100, 390]) {
      await window.setViewportSize({ width, height: 800 })
      if (width === 390) {
        await window.getByTitle('Conversation history', { exact: true }).click()
        const row = window.locator('[data-item-index]').filter({ has: window.getByText(saved.title, { exact: true }) })
        await row.getByTitle('More', { exact: true }).click()
      } else {
        const row = conversationRow(window, saved.title)
        await row.hover()
        await row.getByTitle('More', { exact: true }).click()
      }
      await window.getByRole('button', { name: 'Delete', exact: true }).click()
      const warning = window.getByRole('alert').filter({ hasText: 'Stop the current task' })
      await expect(warning).toBeInViewport({ ratio: 1 })
      for (const theme of ['dark', 'light']) {
        await window.evaluate(light => document.documentElement.classList.toggle('light', light), theme === 'light')
        await window.screenshot({ path: info.outputPath(`delete-${theme}-${width}.png`), animations: 'disabled' })
      }
      await window.mouse.click(5, 80)
    }
    expect(model.exchanges[0]?.cancelled).not.toBe(true)
  } finally { gate.release() }
  await waitForAcceptanceIdle(window, chat.id)
  expect((await readAcceptanceConversation(window, turn.spaceId, chat.id)).messages.at(-1)?.content).toContain('Still working on this answer.')
})

const ownedMediaTest = test.extend({ privateSessionStorage: true })

ownedMediaTest('deleting a conversation reclaims only its own media after restart', acceptance('chat.attachments.owned-media'), async ({ acceptanceApp, model, window }) => {
  const original = imageBudgetPng(22)
  const file = join(acceptanceApp.profile, '.halo/temp/artifacts/shared.png')
  writeFileSync(file, original)
  const digest = createHash('sha256').update(original).digest('hex')
  const userData = await acceptanceApp.app.evaluate(({ app }) => app.getPath('userData'))
  expect(userData).toBe(join(acceptanceApp.profile, '.halo/electron-user-data'))
  const projects = join(userData, 'claude-config/projects')
  const chats = []
  let reads = 0
  model.respond(request => {
    if (request.lastUserText.includes('Recall the frame.')) return { text: 'Still available.' }
    if (request.toolResults.length) return { text: 'Saved frame.' }
    return { tools: [modelTool(request, 'Read', { file_path: file }, `read-frame-${++reads}`)] }
  })
  await navigateToChat(window)
  for (const title of ['First frame review', 'Second frame review']) {
    const chat = await seedManagedConversation(window, 'halo-temp', title, [])
    await refreshConversationList(window)
    await openManagedConversation(window, title, 'halo-temp', { empty: true })
    const turn = await sendAcceptanceMessage(window, title, { expectedTarget: { spaceId: 'halo-temp', conversationId: chat.id } })
    await expect(window.locator('.message-assistant').last()).toContainText('Saved frame.')
    await waitForAcceptanceIdle(window, turn.conversationId)
    const stored = await readAcceptanceConversation(window, turn.spaceId, turn.conversationId)
    const session = (stored as { sessionId?: string }).sessionId
    expect(session).toBeTruthy()
    const journals = readdirSync(projects, { recursive: true, encoding: 'utf8' }).filter(path => path.endsWith(`${session}.jsonl`))
    expect(journals).toHaveLength(1)
    const journal = join(projects, journals[0])
    const asset = join(journal.slice(0, -6), 'media', digest)
    const display = join(acceptanceApp.profile, '.halo/temp/conversations', `${turn.conversationId}.images`)
    expect(readFileSync(asset).equals(original)).toBe(true)
    expect(readdirSync(display).some(name => readFileSync(join(display, name)).equals(original))).toBe(true)
    chats.push({ turn, journal, asset, display, title: stored.title })
  }
  const [removed, kept] = chats
  expect(removed.journal).not.toBe(kept.journal)
  const reopened = await acceptanceApp.restart()
  await openManagedConversation(reopened, kept.title)
  const deletion = await reopened.evaluate(({ spaceId, conversationId }) =>
    (globalThis as unknown as { halo: HaloAPI }).halo.deleteConversation(spaceId, conversationId), removed.turn)
  expect(deletion.success).toBe(true)
  await expect.poll(() => [removed.journal, removed.asset, removed.display].filter(path => existsSync(path))).toEqual([])
  expect(readFileSync(file).equals(original)).toBe(true)
  expect(readFileSync(kept.asset).equals(original)).toBe(true)
  expect(existsSync(kept.display)).toBe(true)
  await sendAcceptanceMessage(reopened, 'Recall the frame.', { expectedTarget: kept.turn })
  await expect(reopened.locator('.message-assistant').last()).toContainText('Still available.')
  await waitForAcceptanceIdle(reopened, kept.turn.conversationId)
  expect(reads).toBe(2)
  const parts = imageParts(model.exchanges.at(-1)!.request.messages)
  expect(parts).toHaveLength(1)
  expect((parts[0].source?.data ?? parts[0].image_url.url.split(',')[1]) === original.toString('base64')).toBe(true)
})

const imageHistoryTest = test.extend({
  // Exercise transport and native restoration independently of automatic model compaction.
  aiSource: async ({ model, scriptedModel }, use) => {
    const source = { provider: 'openai', apiKey: 'local-scripted-endpoint', apiUrl: model.url, model: scriptedModel,
      modelOverrides: { [scriptedModel]: { contextWindow: 256_000, maxOutputTokens: 16_384 } } }
    await use(source)
  },
  model: async ({}, use) => {
    const endpoint = await startAcceptanceModel(52)
    try { await use(endpoint) } finally { await endpoint.close() }
  },
})

imageHistoryTest('large multi-turn Read image history reaches the router without blocking the conversation', acceptance('chat.attachments.image-history-budget'), async ({ acceptanceApp, model, window }, info) => {
  info.setTimeout(180000)
  const limit = 50 * 1024 * 1024
  const batchSize = 6
  const batches = 5
  const images = Array.from({ length: batches * batchSize }, (_, index) => {
    const file = join(acceptanceApp.profile, '.halo/temp/artifacts', `budget-${index}.png`)
    const png = imageBudgetPng(index)
    expect(png.length).toBeLessThan(5 * 1024 * 1024)
    writeFileSync(file, png)
    const data = png.toString('base64')
    return { file, digest: imageDigest(data), bytes: data.length, id: `budget-read-${index}` }
  })
  const decoded = await acceptanceApp.app.evaluate(({ nativeImage }, files) => files.map(file => {
    const image = nativeImage.createFromPath(file)
    return { empty: image.isEmpty(), ...image.getSize() }
  }), images.map(image => image.file))
  expect(decoded).toEqual(images.map(() => ({ empty: false, width: 768, height: 640 })))
  const total = images.reduce((sum, image) => sum + image.bytes, 0)
  expect(total).toBeGreaterThan(limit)
  const followUp = 'Continue after the large image history.'
  const checkpoint = `The review checkpoint is ${randomUUID()}.`
  const resume = 'Resume the review after restart.'
  const answer = 'The review resumed.'
  const completed = (batch: number) => `Image batch ${batch} completed.`
  const requestSizes = new Map<number, number>()
  model.respond((request, bytes) => {
    requestSizes.set(request.sequence, bytes)
    if (request.lastUserText.includes(resume)) return { text: answer }
    if (request.lastUserText.includes(followUp)) return { text: checkpoint }
    const batch = Number([...request.text.matchAll(/Read image batch (\d+)\./g)].at(-1)?.[1])
    if (!batch || !request.tools.includes('Read')) return { text: 'Auxiliary reply.' }
    const current = images.slice((batch - 1) * batchSize, batch * batchSize)
    if (request.toolResults.some(result => result.id === current.at(-1)?.id)) return { text: completed(batch) }
    return { tools: current.map(image => modelTool(request, 'Read', { file_path: image.file }, image.id)) }
  })

  const observations: Array<{ bytes: number; digests: string[]; omitted: number }> = []
  function checkRequest(request: ModelRequest, count?: number) {
    const bytes = requestSizes.get(request.sequence)!
    const parts = imageParts(request.messages)
    const digests = parts.map(part => imageDigest(part.source?.data ?? part.image_url.url.split(';base64,')[1]))
    const omitted = request.text.split('[Image omitted to fit the request size limit.]').length - 1
    observations.push({ bytes, digests, omitted })
    expect(bytes).toBeLessThanOrEqual(limit)
    if (count !== undefined) {
      expect(omitted + digests.length).toBe(count)
      expect(digests).toEqual(images.slice(omitted, count).map(image => image.digest))
      if (count < images.length) expect(omitted).toBe(0)
      else {
        expect(omitted).toBeGreaterThan(0)
        expect(digests.length).toBeGreaterThanOrEqual(batchSize)
        expect(bytes + images[omitted - 1].bytes).toBeGreaterThan(limit)
      }
    }
    // Replayed PNGs alone would exceed the evidence export limit. Keep their identities after verification.
    parts.forEach((part, index) => {
      if (part.source) part.source.data = `sha256:${digests[index]}`
      else part.image_url.url = `sha256:${digests[index]}`
    })
  }

  await navigateToChat(window)
  let first: Awaited<ReturnType<typeof sendAcceptanceMessage>> | undefined
  for (let batch = 1; batch <= batches; batch++) {
    const start = model.exchanges.length
    const turn = await sendAcceptanceMessage(window, `Read image batch ${batch}.`, { expectedTarget: first })
    first ??= turn
    await expect(window.locator('.message-assistant').last()).toContainText(completed(batch), { timeout: 30000 })
    await waitForAcceptanceIdle(window, first.conversationId)
    const requests = model.exchanges.slice(start).filter(exchange => exchange.request.tools.includes('Read'))
    expect(requests.length).toBe(2)
    checkRequest(requests[0].request, (batch - 1) * batchSize)
    checkRequest(requests[1].request, batch * batchSize)
  }
  if (!first) throw new Error('No image batch was submitted')
  const next = await sendAcceptanceMessage(window, followUp, { expectedTarget: first })
  await expect(window.locator('.message-assistant').last()).toContainText(checkpoint, { timeout: 30000 })
  await waitForAcceptanceIdle(window, next.conversationId)
  const continued = model.exchanges.find(exchange => exchange.reply?.text === checkpoint)!.request
  expect(continued.text.includes(completed(batches))).toBe(true)
  checkRequest(continued, images.length)
  const saved = await readAcceptanceConversation(window, first.spaceId, first.conversationId)
  const sessionId = (saved as { sessionId?: string }).sessionId
  expect(sessionId).toBeTruthy()
  const reopened = await acceptanceApp.restart()
  await navigateToChat(reopened)
  await reopened.getByText(saved.title, { exact: true }).first().click()
  await expect(reopened.locator('.message-assistant').last()).toContainText(checkpoint)
  const resumed = await sendAcceptanceMessage(reopened, resume, { expectedTarget: first })
  await expect(reopened.locator('.message-assistant').last()).toContainText(answer, { timeout: 30000 })
  await waitForAcceptanceIdle(reopened, resumed.conversationId)
  const afterRestart = model.exchanges.find(exchange => exchange.reply?.text === answer)!.request
  expect(afterRestart.text.includes(checkpoint)).toBe(true)
  checkRequest(afterRestart, images.length)
  const history = await readAcceptanceConversation(reopened, first.spaceId, first.conversationId)
  expect((history as { sessionId?: string }).sessionId).toBe(sessionId)
  expect(history.messages.filter(message => message.role === 'user')).toHaveLength(batches + 2)

  const projects = join(acceptanceApp.profile, 'sdk-state', 'projects')
  const journals = readdirSync(projects, { recursive: true, encoding: 'utf8' }).filter(path => path.endsWith(`${sessionId}.jsonl`))
  expect(journals).toHaveLength(1)
  const journalPath = join(projects, journals[0])
  const journal = readFileSync(journalPath, 'utf8')
  const media = join(journalPath.slice(0, -'.jsonl'.length), 'media')
  expect(Buffer.byteLength(journal)).toBeLessThan(total / 10)
  expect(readdirSync(media)).toHaveLength(images.length)
  for (const image of images) {
    const bytes = readFileSync(image.file)
    const digest = createHash('sha256').update(bytes).digest('hex')
    expect(imageDigest(bytes.toString('base64'))).toBe(image.digest)
    expect(journal.includes(digest), `Missing media reference for ${image.id}`).toBe(true)
    expect(readFileSync(join(media, digest)).equals(bytes)).toBe(true)
  }
  await info.attach('image-history-budget', { body: JSON.stringify({ originalBase64Bytes: total, retainedOriginalImages: images.length, observations }), contentType: 'application/json' })
})

test('stopping a streaming answer cancels its request and permits another turn', acceptance('chat.execution.stop-resume'), async ({ model, window }) => {
  const gate = createModelGate()
  model.respond(request => {
    if (request.lastUserText.includes('Keep working until I stop you.')) return { text: 'The response is still running.', hold: gate.promise }
    if (request.lastUserText.includes('Continue with a new request.')) return { text: 'The new request completed.' }
    throw new Error(`Unexpected stop-and-resume request ${request.sequence}`)
  })
  await navigateToChat(window)
  const first = await sendAcceptanceMessage(window, 'Keep working until I stop you.')
  await expect(window.locator('.message-assistant').last()).toContainText('The response is still running.')
  await window.getByTitle('Stop generation (Esc)', { exact: true }).click()
  const interruption = {
    type: 'error', errorType: 'interrupted', error: 'Stopped by user.',
    conversationId: first.conversationId, spaceId: first.spaceId,
  }
  await waitForAcceptanceIdle(window, first.conversationId, { expectedErrors: [interruption] })
  await expect.poll(() => model.exchanges[0]?.cancelled).toBe(true)
  expect(model.exchanges[0]?.completed).toBe(false)
  const next = await sendAcceptanceMessage(window, 'Continue with a new request.')
  expect(next.conversationId).toBe(first.conversationId)
  await expect(window.locator('.message-assistant').last()).toContainText('The new request completed.')
  await waitForAcceptanceIdle(window, next.conversationId, { expectedErrors: [interruption] })
  const history = await readAcceptanceConversation(window, next.spaceId, next.conversationId)
  expect(history.messages.filter(message => message.role === 'user')).toHaveLength(2)
  expect(history.messages.at(-1)?.content).toContain('The new request completed.')
})
