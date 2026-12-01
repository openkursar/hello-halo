import { randomUUID } from 'node:crypto'
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { ElectronApplication, Locator, Page, TestInfo } from '@playwright/test'
import { test, expect, acceptance, sendAcceptanceMessage, waitForAcceptanceIdle } from '../fixtures/acceptance-app'
import { test as remoteTest } from '../fixtures/acceptance-remote'
import { setWindowSize } from '../fixtures/acceptance-ai-work'
import { navigateToChat, setTheme } from '../fixtures/helpers'
import { haloFileUrlToPath } from '../../../src/shared/halo-file-url'

test.setTimeout(150000)

const { PNG } = createRequire(import.meta.url)('pngjs') as {
  PNG: { sync: { write(image: { width: number; height: number; data: Buffer }): Buffer } }
}

const WIDTH = 96

/** A small striped PNG in the isolated profile, outside every workspace; its name has a space. */
function writeChart(profile: string, token: string): string {
  const height = 64
  const data = Buffer.alloc(WIDTH * height * 4)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < WIDTH; x++) {
      const at = (y * WIDTH + x) * 4
      const band = Math.floor(x / 12) % 2
      data[at] = band ? 40 : 230
      data[at + 1] = band ? 120 : 160
      data[at + 2] = band ? 220 : 40
      data[at + 3] = 255
    }
  }
  const folder = join(profile, 'reply images')
  mkdirSync(folder, { recursive: true })
  const file = join(folder, `chart ${token}.png`)
  writeFileSync(file, PNG.sync.write({ width: WIDTH, height, data }))
  return file
}

/** Forward slashes, no leading slash before a drive letter: comparable across platforms. */
const comparable = (path: string) => path.replace(/\\/g, '/').replace(/^\/(?=[A-Za-z]:\/)/, '')

const lastReply = (page: Page) => page.locator('.message-assistant').last()

async function expectLoadedFrom(image: Locator, file: string) {
  await expect(image).toBeVisible()
  await expect.poll(() => image.evaluate(element => (element as HTMLImageElement).complete && (element as HTMLImageElement).naturalWidth)).toBe(WIDTH)
  const source = await image.getAttribute('src')
  expect(source).toMatch(/^halo-file:\/\//)
  expect(comparable(haloFileUrlToPath(source!))).toBe(comparable(file))
}

/** Records what the app asks the system to show or open, so nothing reaches the host. */
async function recordSystemHandoffs(app: ElectronApplication) {
  await app.evaluate(({ shell }) => {
    const handoffs: Array<{ via: string; target: string }> = []
    ;(globalThis as unknown as { replyImageHandoffs: typeof handoffs }).replyImageHandoffs = handoffs
    shell.showItemInFolder = (path: string) => { handoffs.push({ via: 'shell.showItemInFolder', target: path }) }
    shell.openPath = async (path: string) => { handoffs.push({ via: 'shell.openPath', target: path }); return '' }
    shell.openExternal = async (url: string) => { handoffs.push({ via: 'shell.openExternal', target: url }) }
  })
}

const readHandoffs = (app: ElectronApplication) =>
  app.evaluate(() => (globalThis as unknown as { replyImageHandoffs: Array<{ via: string; target: string }> }).replyImageHandoffs)

/** Screenshot once entrance animations have finished. */
async function shoot(page: Page, info: TestInfo, name: string) {
  await page.evaluate(() => Promise.all(document.getAnimations()
    .filter(animation => animation.effect?.getComputedTiming().endTime !== Infinity)
    .map(animation => animation.finished.catch(() => undefined))))
  await info.attach(name, { body: await page.screenshot(), contentType: 'image/png' })
}

for (const source of ['absolute-path', 'file-url'] as const) {
  for (const viewport of ['390', '1280'] as const) {
    test(`a local image in a reply (${source}, ${viewport}px) shows in place, opens full screen and can be shown in its folder`, acceptance('chat.reply-images.open-local', { source, viewport }), async ({ acceptanceApp, model, window }, info) => {
      const token = randomUUID().slice(0, 8)
      const file = writeChart(acceptanceApp.profile, token)
      const target = source === 'absolute-path' ? `<${file}>` : pathToFileURL(file).href
      const question = `Show me the chart ${token}`
      model.respond(request => {
        if (request.lastUserText.includes(question)) return { text: `Here is the chart:\n\n![Chart ${token}](${target})\n\nDone ${token}.` }
        throw new Error(`Unexpected reply-image request ${request.sequence}`)
      })
      await setWindowSize(window, Number(viewport), viewport === '390' ? 844 : 900)
      await navigateToChat(window)
      await recordSystemHandoffs(acceptanceApp.app)

      const turn = await sendAcceptanceMessage(window, question)
      await expect(lastReply(window)).toContainText(`Done ${token}.`)
      await waitForAcceptanceIdle(window, turn.conversationId)
      const image = lastReply(window).getByRole('img', { name: `Chart ${token}`, exact: true })
      await expectLoadedFrom(image, file)
      const capture = source === 'absolute-path'
      if (capture) {
        for (const theme of ['dark', 'light'] as const) {
          await setTheme(window, theme)
          await shoot(window, info, `reply-${viewport}-${theme}`)
        }
        await setTheme(window, 'dark')
      }

      const close = window.getByTitle('Close (Esc)', { exact: true })
      await image.click()
      await expect(close).toBeVisible()
      await expectLoadedFrom(close.locator('..').getByRole('img', { name: `Chart ${token}`, exact: true }), file)
      if (capture) {
        for (const theme of ['dark', 'light'] as const) {
          await setTheme(window, theme)
          await shoot(window, info, `viewer-${viewport}-${theme}`)
        }
        await setTheme(window, 'dark')
      }
      await window.keyboard.press('Escape')
      await expect(close).toHaveCount(0)
      await expect(image).toBeVisible()

      await image.hover()
      const action = lastReply(window).getByRole('button', { name: 'Show in folder', exact: true })
      await expect(action).toBeVisible()
      await expect(action).toHaveAttribute('title', 'Show in folder')
      await action.click()
      await expect.poll(() => readHandoffs(acceptanceApp.app)).toHaveLength(1)
      const [handoff] = await readHandoffs(acceptanceApp.app)
      expect(handoff.via).toBe('shell.showItemInFolder')
      expect(comparable(handoff.target)).toBe(comparable(file))
      await expect(close).toHaveCount(0)
      expect(model.exchanges.filter(exchange => exchange.completed)).toHaveLength(1)
    })
  }
}

test('images a reply cannot show appear as their text, while an existing local image is shown', acceptance('chat.reply-images.fallback'), async ({ acceptanceApp, model, window }) => {
  const token = randomUUID().slice(0, 8)
  const file = writeChart(acceptanceApp.profile, token)
  const missing = join(acceptanceApp.profile, 'reply images', `missing ${token}.png`)
  const unnamed = join(acceptanceApp.profile, 'reply images', `chart ${token}`)
  copyFileSync(file, unnamed)
  const unshown = {
    [`Missing ${token}`]: `<${missing}>`,
    [`No extension ${token}`]: `<${unnamed}>`,
    [`Relative ${token}`]: `shots/relative-${token}.png`,
    [`Share ${token}`]: `//server.invalid/share/chart-${token}.png`,
    [`Plain http ${token}`]: `http://127.0.0.1:9/chart-${token}.png`,
  }
  const question = `Show me every chart ${token}`
  const markdown = [...Object.entries(unshown).map(([alt, src]) => `![${alt}](${src})`), `![Shown ${token}](<${file}>)`].join('\n\n')
  model.respond(request => {
    if (request.lastUserText.includes(question)) return { text: `${markdown}\n\nDone ${token}.` }
    throw new Error(`Unexpected reply-image request ${request.sequence}`)
  })
  await navigateToChat(window)

  const turn = await sendAcceptanceMessage(window, question)
  await expect(lastReply(window)).toContainText(`Done ${token}.`)
  await waitForAcceptanceIdle(window, turn.conversationId)
  await expectLoadedFrom(lastReply(window).getByRole('img', { name: `Shown ${token}`, exact: true }), file)
  for (const alt of Object.keys(unshown)) {
    await expect(lastReply(window).getByText(alt, { exact: true })).toBeVisible()
  }
  await expect.poll(() => lastReply(window).locator('img').evaluateAll(images => images.map(image => image.getAttribute('alt')))).toEqual([`Shown ${token}`])
})

remoteTest('a local image in a reply is its text on remote web and still an image on the desktop', acceptance('chat.reply-images.remote'), async ({ acceptanceApp, model, window, remote }) => {
  remoteTest.setTimeout(150000)
  const token = randomUUID().slice(0, 8)
  const file = writeChart(acceptanceApp.profile, token)
  const question = `Show me the remote chart ${token}`
  model.respond(request => {
    if (request.lastUserText.includes(question)) return { text: `![Chart ${token}](<${file}>)\n\nDone ${token}.` }
    throw new Error(`Unexpected reply-image request ${request.sequence}`)
  })
  const fileRequests: string[] = []
  remote.page.on('request', request => {
    if (decodeURIComponent(request.url()).includes(`chart ${token}`)) fileRequests.push(request.url())
  })

  await remote.login()
  await navigateToChat(remote.page)
  await remote.page.locator('textarea').first().fill(question)
  await remote.page.locator('[data-onboarding="send-button"]').click()
  await expect(lastReply(remote.page)).toContainText(`Done ${token}.`)
  await expect(lastReply(remote.page).getByText(`Chart ${token}`, { exact: true })).toBeVisible()
  await expect(lastReply(remote.page).locator('img')).toHaveCount(0)
  expect(fileRequests).toEqual([])

  await navigateToChat(window)
  const row = window.getByText(question, { exact: true }).first()
  if (!await window.locator('.message-user').filter({ hasText: question }).count()) await row.click()
  await expectLoadedFrom(lastReply(window).getByRole('img', { name: `Chart ${token}`, exact: true }), file)
  expect(fileRequests).toEqual([])
})
