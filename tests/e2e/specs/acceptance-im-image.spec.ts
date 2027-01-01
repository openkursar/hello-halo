import { existsSync, readFileSync, readdirSync, utimesSync } from 'node:fs'
import { join, relative, isAbsolute } from 'node:path'
import { acceptance, readAcceptanceErrors } from '../fixtures/acceptance-app'
import { expect, imTranscript, OWNER_ID, showImConversation, test, waitForGuestChannel, waitForImIdle } from '../fixtures/acceptance-guest'
import { imageBudgetPng } from '../fixtures/acceptance-image-history'

test.setTimeout(120000)
test.use({
  sdkEngine: 'halo',
  electronEnvironment: { forProfile: profile => ({ TEMP: profile, TMP: profile, TMPDIR: profile }) },
  aiSource: async ({ model }, use) => {
    await use({ provider: 'anthropic', model: 'claude-sonnet-4-5-20250929', apiUrl: model.url, apiKey: 'local-scripted-endpoint' })
  },
})

test.describe('non-vision WeCom image input', () => {
  test.use({ aiSource: async ({ model }, use) => {
    await use({ provider: 'openai', model: 'deepseek-chat', apiUrl: model.url, apiKey: 'local-scripted-endpoint' })
  } })

  test('the OCR attachment retains the original bytes without sending image blocks',
    acceptance('channels.media.wecom-ocr-original'), async ({ guestApp, wecom, model, window }, info) => {
      const png = imageBudgetPng(24)
      const question = 'Inspect the original screenshot.'
      const answer = 'The screenshot is available.'
      model.respond(request => ({ text: request.lastUserText.includes(question) ? answer : 'Screenshot' }))
      const sent = await wecom.sendText({ senderId: OWNER_ID, chatId: OWNER_ID, chatType: 'direct', text: question, png })
      await wecom.waitForReply({ requestId: sent.requestId, chatId: OWNER_ID, contains: answer })
      await waitForImIdle(window, guestApp, OWNER_ID)
      const work = model.exchanges.filter(exchange => exchange.request.lastUserText.includes(question))
      expect(work.length).toBe(1)
      const { request } = work[0]
      expect(request.messages.some(message => Array.isArray(message.content) && message.content.some(part =>
        part.type === 'image' || part.type === 'image_url'))).toBe(false)
      const path = request.lastUserText.match(/<halo_attachments>[\s\S]*?\n1\. ([^\n]+\.png) \(inspection\.png\)/)?.[1]
      expect(path).toBeTruthy()
      const within = relative(guestApp.profile, path!)
      expect(isAbsolute(within) || within.startsWith('..')).toBe(false)
      expect(within.split(/[\\/]/)).toContain('attachments')
      expect(readFileSync(path!).equals(png)).toBe(true)
      const history = await imTranscript(window, guestApp, OWNER_ID)
      const input = history.messages.find(message => message.role === 'user')!
      expect(input.images?.[0].data === png.toString('base64')).toBe(true)
      expect(input.images?.[0].mediaType).toBe('image/png')
      await info.attach('wecom-ocr-image', { body: JSON.stringify({ originalBytes: png.length, originalForOcr: true }), contentType: 'application/json' })
    })
})

test('a WeCom mixed message delivers a smaller JPEG to the model and keeps the original PNG',
  acceptance('channels.media.wecom-mixed-image'), async ({ acceptanceApp, guestApp, wecom, model, window }, info) => {
    const png = imageBudgetPng(23)
    expect(png.length).toBeGreaterThan(1024 * 1024)
    const question = 'Inspect this image for the morning report.'
    const answer = 'The morning report image arrived.'
    model.respond(request => ({ text: request.lastUserText.includes(question) ? answer : 'Image inspection' }))
    const sent = await wecom.sendText({ senderId: OWNER_ID, chatId: OWNER_ID, chatType: 'direct', text: question, png })
    const reply = await wecom.waitForReply({ requestId: sent.requestId, chatId: OWNER_ID, contains: answer })
    await waitForImIdle(window, guestApp, OWNER_ID)
    expect(wecom.replies.filter(item => item.finished)).toEqual([reply])
    expect(wecom.mediaDownloads).toBe(1)
    expect(await readAcceptanceErrors(window)).toEqual([])

    const work = model.exchanges.filter(exchange => exchange.request.lastUserText.includes(question))
    expect(work.length).toBe(1)
    const { request } = work[0]
    expect(request.protocol).toBe('anthropic')
    const images = request.messages.filter(message => message.role === 'user')
      .flatMap(message => Array.isArray(message.content) ? message.content : []).filter(part => part.type === 'image')
    expect(images.length).toBe(1)
    const { type, media_type: mediaType, data } = images[0].source
    expect({ type, mediaType }).toEqual({ type: 'base64', mediaType: 'image/jpeg' })
    const jpeg = Buffer.from(data, 'base64')
    expect(jpeg.subarray(0, 3).toString('hex')).toBe('ffd8ff')
    expect(jpeg.length).toBeLessThan(png.length)
    const dimensions = await window.evaluate(async encoded => {
      const image = new Image()
      image.src = `data:image/jpeg;base64,${encoded}`
      await image.decode()
      return { width: image.naturalWidth, height: image.naturalHeight }
    }, data)
    expect(dimensions).toEqual({ width: 768, height: 640 })

    const dir = join(guestApp.profile, 'halo-wecom')
    const files = readdirSync(dir).filter(file => file.endsWith('-inspection.png'))
    expect(files).toHaveLength(1)
    const original = join(dir, files[0])
    expect(request.lastUserText).toContain(original)
    expect(readFileSync(original).equals(png)).toBe(true)
    const history = await imTranscript(window, guestApp, OWNER_ID)
    const inputs = history.messages.filter(message => message.role === 'user')
    expect(inputs.length).toBe(1)
    expect(inputs[0].content).toContain(question)
    expect(inputs[0].content).toContain(original)
    expect(history.messages.filter(message => message.role === 'assistant').map(message => message.content)).toEqual([answer])
    expect(history.messages.some(message => message.error)).toBe(false)
    const source = png.toString('base64')
    expect(inputs[0].images?.[0].data === source).toBe(true)
    const reopened = await acceptanceApp.restart(() => {
      const expired = new Date(Date.now() - 25 * 60 * 60 * 1000)
      utimesSync(original, expired, expired)
    })
    await waitForGuestChannel(reopened, guestApp, wecom)
    expect(existsSync(original)).toBe(false)
    const restored = (await imTranscript(reopened, guestApp, OWNER_ID)).messages.find(message => message.role === 'user')!
    expect(restored.images?.[0].mediaType).toBe('image/png')
    expect(restored.images?.[0].data === source).toBe(true)
    await showImConversation(reopened, guestApp, OWNER_ID, answer)
    const bubble = reopened.locator(`[data-message-id="${restored.id}"] img[alt="inspection.png"]`)
    await expect(bubble).toBeVisible()
    expect(await bubble.evaluate(async (element, data) => {
      const image = element as HTMLImageElement
      await image.decode()
      return image.currentSrc === `data:image/png;base64,${data}`
    }, source)).toBe(true)
    await info.attach('wecom-inbound-image', { body: JSON.stringify({ downloads: wecom.mediaDownloads, originalBytes: png.length,
      modelBytes: jpeg.length, mediaType, ...dimensions, originalUnchanged: true, originalAfterCleanup: true }), contentType: 'application/json' })
  })
