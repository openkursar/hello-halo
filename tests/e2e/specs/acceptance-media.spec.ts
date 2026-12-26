import { copyFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test, expect, acceptance, sendAcceptanceMessage, waitForAcceptanceIdle, readAcceptanceConversation, type AcceptanceApp } from '../fixtures/acceptance-app'
import { createModelGate, startAcceptanceModel, type AcceptanceModel, type ModelRequest } from '../fixtures/acceptance-model'
import type { HaloAPI } from '../../../src/preload'
import type { AISourcesConfig } from '../../../src/shared/types/ai-sources'
import { replyWithModelTool } from '../fixtures/acceptance-tool-discovery'
import { navigateToChat } from '../fixtures/helpers'

const audioModel = 'gpt-6.3-astra'
const excerpt = { start: 0.25, end: 1.75 }
const unavailable = 'You cannot hear audio with the current model.'

test.use({
  isolatedPath: true,
  scriptedModel: audioModel,
  aiSource: async ({ model, scriptedModel }, use) => use({
    provider: 'openai', apiType: 'responses', apiKey: 'local-scripted-endpoint', apiUrl: model.url, model: scriptedModel,
  }),
})

// The two 4 fps clips reverse the one-second color fields and differ by an octave.
// The M4A contains only the original AAC track.
function recording(app: AcceptanceApp, source: 'media-tone.mp4' | 'media-reversed.mp4' | 'media-tone.m4a' | 'media-events.mp4' = 'media-tone.mp4') {
  const path = join(app.profile, '.halo/temp/artifacts', source.endsWith('m4a') ? 'tone.m4a' : 'clip.mp4')
  copyFileSync(fileURLToPath(new URL(`../fixtures/${source}`, import.meta.url)), path)
  return path
}

function scriptRead(model: AcceptanceModel, path: string, mode: 'audio' | 'both', id: string, text: string, hold?: Promise<void>, protocol: ModelRequest['protocol'] = 'responses') {
  const issues: string[] = []
  const input = { path, mode, ...excerpt, ...(mode === 'both' ? { interval: 1 } : {}) }
  const start = model.exchanges.length
  model.respond(request => {
    if (request.toolResults.some(item => item.id === id)) return { text, hold }
    return replyWithModelTool(request, 'read_media', input, id, issues)
  })
  return () => {
    expect(issues).toEqual([])
    const exchanges = model.exchanges.slice(start)
    const result = exchanges.find(exchange => exchange.reply?.text === text)
    expect(result?.request.protocol).toBe(protocol)
    expect(result?.request.toolResults.some(item => item.id === id)).toBe(true)
    if (!start) {
      const initial = JSON.stringify(exchanges[0].request.body.input ?? exchanges[0].request.body.messages)
      expect(initial.includes(readFileSync(path, 'base64'))).toBe(false)
      expect(/"type":"(input_audio|input_image|input_file|image_url|image|audio)"/.test(initial)).toBe(false)
    }
    return result!
  }
}

function output(request: ModelRequest, id: string) {
  expect(request.body.model).toBe(audioModel)
  const matches = request.body.input.filter((item: Record<string, unknown>) => item.type === 'function_call_output' && item.call_id === id)
  expect(matches.length).toBe(1)
  const parts: Array<Record<string, any>> = matches[0].output
  expect(Array.isArray(parts), `Ordered media output for ${id}`).toBe(true)
  return parts
}

async function colors(app: AcceptanceApp, urls: string[]) {
  return app.app.evaluate(({ nativeImage }, images) => images.map(url => {
    const image = nativeImage.createFromDataURL(url)
    const [blue, green, red] = image.toBitmap()
    if (red > 200 && blue < 50 && green < 50) return 'red'
    if (blue > 200 && red < 50 && green < 50) return 'blue'
    return 'unexpected pixel'
  }), urls)
}

function checkAudio(parts: Array<Record<string, any>>, frequency: number, { start, end } = excerpt) {
  const duration = end - start
  const index = parts.findIndex(part => part.type === 'input_audio')
  expect(index).toBeGreaterThan(0)
  expect(parts[index - 1].text).toContain(`Audio from ${start.toFixed(6)} to ${end.toFixed(6)} s`)
  const prefix = 'data:audio/wav;base64,'
  const audio = parts[index]
  expect(Object.keys(audio).sort()).toEqual(['audio_url', 'type'])
  expect(typeof audio.audio_url === 'string' && audio.audio_url.startsWith(prefix)).toBe(true)
  checkWav(audio.audio_url.slice(prefix.length), duration, frequency)
}

function checkWav(encoded: string, duration: number, frequency: number) {
  const bytes = Buffer.from(encoded, 'base64')
  expect(bytes.toString('base64') === encoded).toBe(true)
  expect(bytes.toString('ascii', 0, 4)).toBe('RIFF')
  expect(bytes.toString('ascii', 8, 12)).toBe('WAVE')
  const stride = bytes.readUInt16LE(32)
  const rate = bytes.readUInt32LE(24)
  expect(stride).toBe(4)
  expect(rate).toBe(24000)
  expect(bytes.length).toBe(44 + Math.round(duration * rate) * stride)
  let cycles = 0
  for (let i = 44 + stride; i < bytes.length; i += stride) {
    if (bytes.readInt16LE(i - stride) <= 0 && bytes.readInt16LE(i) > 0) cycles++
  }
  expect(Math.abs(cycles / duration - frequency)).toBeLessThan(3)
}

async function checkClip(app: AcceptanceApp, request: ModelRequest, id: string, reversed = false) {
  const parts = output(request, id)
  const media = parts.filter(part => part.type !== 'input_text')
  expect(media.map(part => part.type)).toEqual(['input_image', 'input_image', 'input_audio'])
  const frames = media.filter(part => part.type === 'input_image')
  for (const [index, frame] of frames.entries()) {
    expect(parts[parts.indexOf(frame) - 1]?.text).toContain(`Frame at ${index}.250000 s`)
  }
  expect(await colors(app, frames.map(part => part.image_url))).toEqual(reversed ? ['blue', 'red'] : ['red', 'blue'])
  checkAudio(parts, reversed ? 880 : 440)
}

test('read a replacement and reopen both timed media results', acceptance('chat.media.review'), async ({ acceptanceApp, model }) => {
  await reviewRecording(acceptanceApp, model, false)
})

test('review a replacement with the packaged decoder across restart', acceptance('chat.media.packaged-review'), async ({ acceptanceApp, model }) => {
  await reviewRecording(acceptanceApp, model, true)
})

async function reviewRecording(acceptanceApp: AcceptanceApp, model: AcceptanceModel, packaged: boolean) {
  const { window } = acceptanceApp
  expect(await acceptanceApp.app.evaluate(({ app }) => app.isPackaged)).toBe(packaged)
  await navigateToChat(window)
  const answer = 'The original passage is available.'
  const original = scriptRead(model, recording(acceptanceApp), 'both', 'call_original', answer)
  const turn = await sendAcceptanceMessage(window, 'Check clip.mp4 from 0.25 to 1.75 seconds with sound and one frame per second.')
  await expect(window.locator('.message-assistant').last()).toContainText(answer, { timeout: 30000 })
  await waitForAcceptanceIdle(window, turn.conversationId)
  const before = original().request
  await checkClip(acceptanceApp, before, 'call_original')

  const replacement = scriptRead(model, recording(acceptanceApp, 'media-reversed.mp4'), 'both', 'call_updated', 'The new passage is available.')
  await sendAcceptanceMessage(window, 'Read the same passage from the updated clip.mp4.', { expectedTarget: turn })
  await expect(window.locator('.message-assistant').last()).toContainText('The new passage is available.', { timeout: 30000 })
  await waitForAcceptanceIdle(window, turn.conversationId)
  const after = replacement().request
  await checkClip(acceptanceApp, after, 'call_updated', true)
  const saved = await readAcceptanceConversation(window, turn.spaceId, turn.conversationId)
  const page = await acceptanceApp.restart()
  expect(await acceptanceApp.app.evaluate(({ app }) => app.isPackaged)).toBe(packaged)
  await navigateToChat(page)
  await page.getByText(saved.title, { exact: true }).first().click()
  const reply = page.locator('[data-transcript-index]').filter({ hasText: answer }).last()
  await reply.getByRole('button', { name: /^Work process/ }).click()
  const group = reply.getByRole('button', { name: /^Used tools/ })
  const operation = reply.getByRole('button', { name: /^(read_media|CallTool)|clip\.mp4/i }).last()
  await expect(group.or(operation).first()).toBeVisible()
  if (await group.isVisible()) await group.click()
  await operation.click()
  await expect(reply.getByTestId('tool-result-audio')).toBeVisible()
  const frames = reply.getByTestId('tool-result-images').locator('img')
  await expect(frames).toHaveCount(2)
  await expect.poll(() => frames.evaluateAll(images => images.map(image => (image as HTMLImageElement).naturalWidth))).toEqual([96, 96])
  const work = reply.getByTestId('tool-result-images')
  await expect(work).toContainText(/Frame at 0\.250000 s[\s\S]*Frame at 1\.250000 s/)
  await expect(work).toContainText('Audio from 0.250000 to 1.750000 s')
  model.respond(() => ({ text: 'Both versions are in context.' }))
  await sendAcceptanceMessage(page, 'Compare both passages without reading again.', { expectedTarget: turn })
  await expect(page.locator('.message-assistant').last()).toContainText('Both versions are in context.')
  await waitForAcceptanceIdle(page, turn.conversationId)
  const resumed = model.exchanges.at(-1)!.request
  for (const [id, prior] of [['call_original', before], ['call_updated', after]] as const) {
    expect(JSON.stringify(output(resumed, id)) === JSON.stringify(output(prior, id)), `Restored ${id}`).toBe(true)
  }
}

test('read just the requested sound from a recording', acceptance('chat.media.audio'), async ({ acceptanceApp, model, window }) => {
  await navigateToChat(window)
  const result = scriptRead(model, recording(acceptanceApp, 'media-tone.m4a'), 'audio', 'call_sound', 'Sound excerpt received.')
  const turn = await sendAcceptanceMessage(window, 'Listen to tone.m4a from 0.25 to 1.75 seconds.')
  await expect(window.locator('.message-assistant').last()).toContainText('Sound excerpt received.', { timeout: 30000 })
  await waitForAcceptanceIdle(window, turn.conversationId)
  const parts = output(result().request, 'call_sound')
  expect(parts.filter(part => part.type !== 'input_text').map(part => part.type)).toEqual(['input_audio'])
  checkAudio(parts, 440)
})

interface ClipEvent {
  type: string
  time: number
  region?: { x: number; y: number; width: number; height: number }
}

function locateEvents(text: string) {
  const { events }: { events: ClipEvent[] } = JSON.parse(text)
  const flash = events.find(event => event.type === 'flash')
  const light = events.find(event => event.type === 'local_change')
  const sound = events.find(event => event.type === 'sound_onset')
  if (!flash || !light?.region || !sound || ![flash, light, sound].every(event => Number.isFinite(event.time))) {
    throw new Error(`Missing flash, local change or sound onset: ${text}`)
  }
  // Stay inside the tone, clear of the encoder's attack and release.
  const start = Math.round(sound.time * 1000 + 50) / 1000
  return {
    flash: flash.time, light: light.time, crop: light.region, sound: sound.time,
    tone: { start, end: start + 0.4 },
    answer: `Flash at ${flash.time} s, light at ${light.time} s, sound at ${sound.time} s.`,
  }
}

async function checkEventFrame(app: AcceptanceApp, request: ModelRequest, id: string, time: number, width: number, height: number, yellow: boolean) {
  const parts = output(request, id)
  expect(parts.filter(part => part.type !== 'input_text').map(part => part.type)).toEqual(['input_image'])
  const index = parts.findIndex(part => part.type === 'input_image')
  const label = /^Frame at (\d+\.\d+) s$/.exec(parts[index - 1]?.text ?? '')
  expect(Number(label?.[1])).toBe(time)
  const frame = await app.app.evaluate(({ nativeImage }, url) => {
    const image = nativeImage.createFromDataURL(url)
    const { width, height } = image.getSize()
    const offset = (Math.floor(height / 2) * width + Math.floor(width / 2)) * 4
    const [blue, green, red] = image.toBitmap().subarray(offset, offset + 3)
    return { width, height, blue, green, red }
  }, parts[index].image_url)
  expect(frame).toMatchObject({ width, height })
  expect(frame.red).toBeGreaterThan(200)
  expect(frame.green).toBeGreaterThan(200)
  if (yellow) expect(frame.blue).toBeLessThan(50)
  else expect(frame.blue).toBeGreaterThan(200)
}

for (const route of ['multimodal', 'text-only'] as const) test.describe(`event discovery on ${route}`, () => {
  const textOnly = route === 'text-only'
  const modelId = textOnly ? 'glm-5.3' : audioModel
  test.use({ scriptedModel: modelId })

  for (const packaged of [false, true]) {
    const caseId = packaged ? 'chat.media.packaged-events' : 'chat.media.events'
    test(`locate brief changes in ${packaged ? 'packaged' : 'source'} Halo`, acceptance(caseId, { model: route }), async ({ acceptanceApp, model, window }) => {
      expect(await acceptanceApp.app.evaluate(({ app }) => app.isPackaged)).toBe(packaged)
      await navigateToChat(window)
      const path = recording(acceptanceApp, 'media-events.mp4')
      const issues: string[] = []
      model.respond(request => {
        const inspected = request.toolResults.find(item => item.id === 'call_inspect')
        if (!inspected) return replyWithModelTool(request, 'inspect_media', { path }, 'call_inspect', issues)
        let found: ReturnType<typeof locateEvents>
        try { found = locateEvents(inspected.text) } catch (error) {
          issues.push(String(error))
          return { text: 'Could not locate the requested changes.' }
        }
        if (!textOnly) {
          const reads = [
            { id: 'call_flash', input: { mode: 'frames', times: [found.flash] } },
            { id: 'call_light', input: { mode: 'frames', times: [found.light], crop: found.crop } },
            { id: 'call_next', input: { mode: 'frames', times: [found.light + 0.001], crop: found.crop } },
            { id: 'call_tone', input: { mode: 'audio', ...found.tone } },
          ]
          for (const { id, input } of reads) {
            if (!request.toolResults.some(item => item.id === id)) return replyWithModelTool(request, 'read_media', { path, ...input }, id, issues)
          }
          if (!request.toolResults.some(item => item.id === 'call_recheck')) {
            const next = request.toolResults.find(item => item.id === 'call_next')
            const time = Number(/Frame at (\d+\.\d+) s/.exec(next?.text ?? '')?.[1])
            if (!Number.isFinite(time)) {
              issues.push('Missing frame timestamp for recheck')
              return { text: 'Could not revisit the light.' }
            }
            return replyWithModelTool(request, 'read_media', { path, mode: 'frames', times: [time], crop: found.crop }, 'call_recheck', issues)
          }
        }
        return { text: found.answer }
      })
      const turn = await sendAcceptanceMessage(window, 'When do the flash, light change and sound occur in clip.mp4? Check them against the recording if you can.')
      await waitForAcceptanceIdle(window, turn.conversationId)
      expect(issues).toEqual([])
      const original = readFileSync(path, 'base64')
      for (const { request } of model.exchanges) {
        expect(request.protocol).toBe('responses')
        expect(request.body.model).toBe(modelId)
        const input = JSON.stringify(request.body.input)
        expect(input.includes(original)).toBe(false)
        if (textOnly || !request.toolResults.some(item => item.id === 'call_flash')) {
          expect(/"input_(audio|image|file)"|data:(audio|image|video)\/|UklGR|iVBORw0KGgo|\/9j\/4/.test(input)).toBe(false)
        }
      }
      const final = model.exchanges.at(-1)!.request
      const result = final.toolResults.find(item => item.id === 'call_inspect')
      expect(result).toBeDefined()
      const found = locateEvents(result!.text)
      await expect(window.locator('.message-assistant').last()).toContainText(found.answer)
      // 320×180, 24 fps. Frame 21 is white; frames 51–52 have a 32×24 light at (240, 36).
      expect(found.flash).toBe(21 / 24)
      expect(found.light).toBe(51 / 24)
      expect(Math.abs(found.sound - 3.12)).toBeLessThan(0.04)
      const { x, y, width, height } = found.crop
      expect(x).toBeLessThanOrEqual(256)
      expect(y).toBeLessThanOrEqual(48)
      expect(x + width).toBeGreaterThan(256)
      expect(y + height).toBeGreaterThan(48)
      expect(width * height).toBeLessThan(320 * 180 / 4)
      if (textOnly) return
      await checkEventFrame(acceptanceApp, final, 'call_flash', found.flash, 320, 180, false)
      await checkEventFrame(acceptanceApp, final, 'call_light', found.light, width, height, true)
      await checkEventFrame(acceptanceApp, final, 'call_next', 52 / 24, width, height, true)
      await checkEventFrame(acceptanceApp, final, 'call_recheck', 52 / 24, width, height, true)
      const tone = output(final, 'call_tone')
      expect(tone.filter(part => part.type !== 'input_text').map(part => part.type)).toEqual(['input_audio'])
      checkAudio(tone, 660, found.tone)
    })
  }
})

const catalogModel = 'local-recording-reader'
test.describe('media follow-up after changing models', () => {
  test.use({
    model: async ({}, use) => {
      const endpoint = await startAcceptanceModel(undefined, [
        { id: audioModel, input_modalities: ['text', 'image', 'audio'] }, { id: 'glm-5.4' }, { id: 'glm-5.3' },
      ])
      try { await use(endpoint) } finally { await endpoint.close() }
    },
  })
  test('replay only supported media after switching models and restarting', acceptance('chat.media.switch-replay'), async ({ acceptanceApp, model, window }) => {
    await navigateToChat(window)
    await window.evaluate(() => (globalThis as unknown as { halo: HaloAPI }).halo.refreshAISourcesConfig())
    const read = scriptRead(model, recording(acceptanceApp), 'both', 'call_first', 'The recording is available.')
    const turn = await sendAcceptanceMessage(window, 'Review the recording with sound and save the findings.')
    await waitForAcceptanceIdle(window, turn.conversationId)
    await checkClip(acceptanceApp, read().request, 'call_first')
    const saved = await readAcceptanceConversation(window, turn.spaceId, turn.conversationId)
    let page = window
    async function follow(modelId: string, switchModel: boolean) {
      if (switchModel) {
        await page.locator('button[aria-label][title]').filter({ has: page.locator('svg.lucide-chevron-down') }).click()
        await page.getByTitle('Switch model', { exact: true }).click()
        const account = page.getByTitle('Local acceptance model', { exact: true })
        if (await account.getAttribute('aria-expanded') !== 'true') await account.click()
        await account.locator('..').getByRole('button', { name: modelId, exact: true }).click()
        await expect.poll(async () => (await readAcceptanceConversation(page, turn.spaceId, turn.conversationId) as { modelId?: string }).modelId).toBe(modelId)
      }
      const start = model.exchanges.length
      model.respond(() => ({ text: 'Follow-up completed.' }))
      await sendAcceptanceMessage(page, 'Review the previous findings without reading again.', { expectedTarget: turn })
      await waitForAcceptanceIdle(page, turn.conversationId)
      const exchanges = model.exchanges.slice(start)
      expect(exchanges.length).toBeGreaterThan(0)
      for (const { request } of exchanges) {
        expect(request.body.model).toBe(modelId)
        const wire = JSON.stringify(request.body.input)
        if (modelId === audioModel) {
          await checkClip(acceptanceApp, request, 'call_first')
        } else {
          expect(/input_audio|data:audio|UklGR/.test(wire)).toBe(false)
          expect(wire.includes('input_image')).toBe(modelId === 'glm-5.4')
          expect(wire).toMatch(/Audio omitted|audio (?:is |was )?(?:unavailable|omitted|not supported)/i)
        }
      }
    }
    await follow('glm-5.4', true)
    await follow('glm-5.3', true)
    page = await acceptanceApp.restart()
    await navigateToChat(page)
    await page.getByText(saved.title, { exact: true }).first().click()
    await follow('glm-5.3', false)
    await follow(audioModel, true)
  })
})

const claudeModel = 'claude-sonnet-4-5'
const visionPresets = ['glm-5.4', 'MiniMax-M4', 'kimi-k3.1-pro', 'deepseek-v4.1-flash']

async function checkCatalog(app: AcceptanceApp, modelId: string, sound: boolean) {
  const page = app.window
  const facts = await page.evaluate(async id => {
    const halo = (globalThis as unknown as { halo: HaloAPI }).halo
    await halo.refreshAISourcesConfig()
    const config = (await halo.getConfig()).data as { aiSources: AISourcesConfig }
    const source = config.aiSources.sources.find(item => item.id === config.aiSources.currentId)!
    const entry = source.availableModels.find(item => item.id === id)
    return { live: source.liveCatalog, id: entry?.id, vision: entry?.supportsVision, audio: entry?.audioInput, override: source.modelOverrides?.[id]?.vision }
  }, modelId)
  expect(facts).toEqual({ live: true, id: modelId, vision: sound || undefined, audio: sound || undefined, override: undefined })
  await page.locator('button[aria-label][title]').filter({ has: page.locator('svg.lucide-chevron-down') }).click()
  await expect(page.locator('dl > div').filter({ hasText: 'Image input' }).locator('dd')).toHaveText('Supported')
  await page.keyboard.press('Escape')
  await expect(page.getByTitle('Switch model', { exact: true })).toHaveCount(0)
}

function deliveredParts(request: ModelRequest, id: string): Array<Record<string, any>> {
  if (request.protocol === 'anthropic') {
    const results = request.messages.filter(message => message.role === 'user')
      .flatMap(message => message.content).filter(part => part.type === 'tool_result' && part.tool_use_id === id)
    expect(results.length).toBe(1)
    expect(results[0].is_error).not.toBe(true)
    return results[0].content
  }
  const index = request.messages.findIndex(message => message.role === 'tool' && message.tool_call_id === id)
  expect(index).toBeGreaterThan(0)
  const following = request.messages[index + 1]
  expect(following?.role).toBe('user')
  return following.content
}

async function checkGatewayClip(app: AcceptanceApp, model: AcceptanceModel, modelId: string) {
  const claude = modelId === claudeModel
  const sound = modelId === catalogModel
  const { window } = app
  await navigateToChat(window)
  if (!claude) await checkCatalog(app, modelId, sound)
  const id = 'call_gateway_clip'
  const answer = sound ? 'Both frames and the sound arrived.' : 'Only the frames are available here.'
  const result = scriptRead(model, recording(app), 'both', id, answer, undefined, claude ? 'anthropic' : 'openai')
  const turn = await sendAcceptanceMessage(window, 'Review clip.mp4 from 0.25 to 1.75 seconds with sound and one frame per second.')
  await waitForAcceptanceIdle(window, turn.conversationId)
  const { request } = result()
  expect(request.body.model).toBe(modelId)
  const receipt = request.toolResults.find(item => item.id === id)!
  expect(receipt.text).toContain('Source (seconds):')
  expect(receipt.text.includes(unavailable)).toBe(!sound)
  const parts = deliveredParts(request, id)
  const media = parts.filter(part => part.type !== 'text')
  const image = claude ? 'image' : 'image_url'
  expect(media.map(part => part.type)).toEqual(sound ? [image, image, 'input_audio'] : [image, image])
  const urls = media.slice(0, 2).map((frame, index) => {
    expect(parts[parts.indexOf(frame) - 1]?.text).toBe(`Frame at ${index}.250000 s`)
    if (!claude) return frame.image_url.url
    expect(frame.source.type).toBe('base64')
    expect(frame.source.media_type).toMatch(/^image\/(jpeg|png)$/)
    return `data:${frame.source.media_type};base64,${frame.source.data}`
  })
  expect(await colors(app, urls)).toEqual(['red', 'blue'])
  if (sound) {
    const audio = media[2]
    expect(parts[parts.indexOf(audio) - 1]?.text).toBe('Audio from 0.250000 to 1.750000 s')
    expect(Object.keys(audio).sort()).toEqual(['input_audio', 'type'])
    expect(audio.input_audio.format).toBe('wav')
    checkWav(audio.input_audio.data, excerpt.end - excerpt.start, 440)
  } else {
    for (const exchange of model.exchanges) {
      expect(/"type":"(?:input_audio|audio)"|UklGR|data:audio\//.test(JSON.stringify(exchange.request.body.messages))).toBe(false)
    }
  }
  await expect(window.locator('.message-assistant').last()).toContainText(answer)
}

for (const modelId of [...visionPresets, claudeModel, catalogModel]) test.describe(`custom endpoint for ${modelId}`, () => {
  const claude = modelId === claudeModel
  const sound = modelId === catalogModel
  test.use({
    model: async ({}, use) => {
      const endpoint = await startAcceptanceModel(undefined, [{ id: modelId, ...(sound ? { input_modalities: ['text', 'image', 'audio'] } : {}) }])
      try { await use(endpoint) } finally { await endpoint.close() }
    },
    aiSource: async ({ model }, use) => use({
      provider: 'custom', apiType: claude ? 'anthropic_passthrough' : 'chat_completions',
      apiKey: 'local-scripted-endpoint', apiUrl: model.url, model: modelId,
    }),
  })
  const binding = claude ? acceptance('chat.media.claude-messages') : sound ? acceptance('chat.media.chat-audio') : acceptance('chat.media.vision-presets', { model: modelId })
  test('deliver the requested media in the selected protocol', binding, async ({ acceptanceApp, model }) => {
    await checkGatewayClip(acceptanceApp, model, modelId)
  })
})

test.describe('vision without audio', () => {
  test.use({ scriptedModel: 'gpt-4o' })
  test('keep pictures and disclose missing sound', acceptance('chat.media.fallback'), async ({ acceptanceApp, model, window }) => {
    await navigateToChat(window)
    const path = recording(acceptanceApp)
    for (const mode of ['both', 'audio'] as const) {
      const id = `call_${mode}`
      const answer = mode === 'both' ? 'Sound unavailable; checking pictures only.' : 'Sound is unavailable here.'
      const result = scriptRead(model, path, mode, id, answer)
      const turn = await sendAcceptanceMessage(window, mode === 'both' ? 'Check clip.mp4 with sound.' : 'Can you hear just the audio?')
      await expect(window.locator('.message-assistant').last()).toContainText(answer, { timeout: 30000 })
      await waitForAcceptanceIdle(window, turn.conversationId)
      const { request } = result()
      expect(request.body.model).toBe('gpt-4o')
      const feedback = request.toolResults.find(item => item.id === id)?.text
      expect(feedback).toContain(unavailable)
      expect(feedback).toContain('video frames and sound timing, but not speech or music')
      expect(feedback).toContain('Complete what you can')
      expect(feedback).toContain('tell the user and ask before trying alternative methods')
      expect(feedback).toContain('unless they have already requested one')
      if (mode === 'both') {
        const parts = request.body.input.flatMap((item: Record<string, any>) => item.content ?? item.output ?? [])
        const urls = parts.filter((part: Record<string, any>) => part.type === 'input_image').map((part: Record<string, any>) => part.image_url)
        expect(await colors(acceptanceApp, urls)).toEqual(['red', 'blue'])
      }
    }
    for (const { request } of model.exchanges) expect(/"input_audio"|UklGR|data:audio/.test(JSON.stringify(request.body.input))).toBe(false)
  })
})

test('stop the reply after receiving a clip and continue', acceptance('chat.media.stop'), async ({ acceptanceApp, model, window }) => {
  await navigateToChat(window)
  const gate = createModelGate()
  const result = scriptRead(model, recording(acceptanceApp), 'both', 'call_stop', 'Reviewing the passage.', gate.promise)
  const turn = await sendAcceptanceMessage(window, 'Review clip.mp4 with sound.')
  await expect(window.locator('.message-assistant').last()).toContainText('Reviewing the passage.', { timeout: 30000 })
  const held = result()
  await checkClip(acceptanceApp, held.request, 'call_stop')
  await window.getByTitle('Stop generation (Esc)', { exact: true }).click()
  const expectedErrors = [{ type: 'error', errorType: 'interrupted', error: 'Stopped by user.', conversationId: turn.conversationId, spaceId: turn.spaceId }]
  await waitForAcceptanceIdle(window, turn.conversationId, { expectedErrors })
  await expect.poll(() => held.cancelled).toBe(true)
  model.respond(() => ({ text: 'A new reply completed.' }))
  await sendAcceptanceMessage(window, 'Continue with my next question.', { expectedTarget: turn })
  await expect(window.locator('.message-assistant').last()).toContainText('A new reply completed.')
  await waitForAcceptanceIdle(window, turn.conversationId, { expectedErrors })
})
