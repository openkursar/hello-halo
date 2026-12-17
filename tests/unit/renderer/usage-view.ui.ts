import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { chromium, type Browser, type Page } from 'playwright'
import { build } from 'esbuild'
import { resolve } from 'node:path'

let browser: Browser
let page: Page
let script: string

declare global {
  interface Window {
    usageScene: { insert(): void; reset(): void; hidden(hidden: boolean): void; setRejected(value: boolean): void; pause(): void; resume(): void; reads: (string | null)[] }
  }
}
const fixture = {
  i18n: `const t = (text, values = {}) => text.replace(/\\{\\{(\\w+)\\}\\}/g, (_, name) => values[name]); export const useTranslation = () => ({ t }); export const getCurrentLanguage = () => 'en'; export default { t };`,
  api: `export const api = new Proxy({}, { get: (_, key) => window.fixtureApi[key] });`,
  transport: `export const isElectron = () => false;`,
  'app.store': `export const useAppStore = () => {};`,
  'apps.store': `export const useAppsStore = () => {};`,
  'apps-page.store': `export const useAppsPageStore = () => {};`,
  'conversation-navigation': `export const navigateToAppChat = () => {}; export const navigateToConversation = () => {};`,
}

beforeAll(async () => {
  const output = await build({
    entryPoints: [resolve(__dirname, 'usage-view.scene.tsx')], bundle: true, write: false, jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [{ name: 'usage-read-fixture', setup(builder) {
      builder.onResolve({ filter: /\/(i18n|api|transport|app\.store|apps\.store|apps-page\.store|conversation-navigation)$/ }, args => ({ path: args.path.split('/').pop()!, namespace: 'fixture' }))
      builder.onLoad({ filter: /.*/, namespace: 'fixture' }, args => ({ contents: fixture[args.path as keyof typeof fixture] }))
    } }],
  })
  script = output.outputFiles[0].text
  browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || undefined })
}, 30_000)

beforeEach(async () => {
  page = await browser.newPage({ viewport: { width: 390, height: 800 } })
  await page.setContent('<div id="root"></div>')
  await page.addScriptTag({ content: script })
  await page.getByRole('button', { name: /Workspace 0/ }).waitFor()
})
afterEach(async () => { await page?.close() })
afterAll(async () => { await browser?.close() })

it('keeps expanded activity in place and rebuilds the prefix only when the reader asks for more', async () => {
  const more = page.getByRole('button', { name: 'Load more' })
  const visible = () => page.locator('section li button').allTextContents()
  const reads = () => page.evaluate(() => window.usageScene.reads)
  await more.click()
  await page.getByRole('button', { name: /Workspace 3/ }).waitFor()
  const previous = await visible()
  await page.evaluate(() => window.usageScene.insert())
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  expect(await visible()).toEqual(previous)
  expect(await reads()).toEqual([null, '2'])

  await page.evaluate(() => window.usageScene.setRejected(true))
  await more.click()
  const retry = page.getByRole('button', { name: 'Retry' })
  await retry.waitFor()
  expect(await visible()).toEqual(previous)
  await page.evaluate(() => window.usageScene.setRejected(false))
  await retry.click()
  await page.getByRole('button', { name: /Workspace 4/ }).waitFor()
  expect((await visible()).map(text => text.match(/Workspace \d+|New work/)?.[0])).toEqual(['New work', 'Workspace 0', 'Workspace 1', 'Workspace 2', 'Workspace 3', 'Workspace 4'])
  expect(await reads()).toEqual([null, '2', null, null, '2', '4'])

  await page.evaluate(() => window.usageScene.setRejected(true))
  await page.getByRole('combobox', { name: 'Status' }).selectOption('failed')
  await retry.waitFor()
  expect(await page.getByRole('button', { name: /Workspace 0/ }).isDisabled()).toBe(true)
  expect(await visible()).toHaveLength(6)
  expect(await page.getByText(/Previous results:.*All statuses/).isVisible()).toBe(true)
  expect(await more.isDisabled()).toBe(true)
  await page.evaluate(() => window.usageScene.setRejected(false))
  await retry.click()
  await page.getByText('No matching activity in this period').waitFor()
  expect(await visible()).toEqual([])
})

it('does not join pages from different revisions when a write arrives during a read', async () => {
  await page.evaluate(() => window.usageScene.pause())
  await page.getByRole('button', { name: 'Load more' }).click()
  await page.evaluate(() => window.usageScene.insert())
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  await page.evaluate(() => window.usageScene.resume())
  const retry = page.getByRole('button', { name: 'Retry' })
  await retry.waitFor()
  expect(await page.locator('section li').count()).toBe(2)
  await retry.click()
  await page.getByRole('button', { name: /New work/ }).waitFor()
  expect(await page.locator('section li').count()).toBe(4)
  expect(await page.evaluate(() => window.usageScene.reads)).toEqual([null, '2', null, '2'])
})

it('defers hidden changes, coalesces refreshes during a slow read and discards expanded records on reset', async () => {
  const reads = () => page.evaluate(() => window.usageScene.reads.length)
  const paint = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  await page.evaluate(() => {
    window.usageScene.hidden(true)
    window.usageScene.insert()
    window.usageScene.insert()
    window.usageScene.pause()
  })
  await paint()
  expect(await reads()).toBe(1)
  await page.evaluate(() => window.usageScene.hidden(false))
  await page.waitForFunction(() => window.usageScene.reads.length === 2)
  for (let i = 0; i < 3; i++) {
    await page.evaluate(() => window.usageScene.insert())
    await paint()
  }
  expect(await reads()).toBe(2)
  await page.evaluate(() => window.usageScene.resume())
  await page.waitForFunction(() => window.usageScene.reads.length === 3)
  await page.getByRole('button', { name: 'Load more' }).click()
  await page.locator('section li').nth(3).waitFor()
  expect(await reads()).toBe(4)
  await page.evaluate(() => window.usageScene.reset())
  await page.getByText('No matching activity in this period').waitFor()
  expect(await page.locator('section li').count()).toBe(0)
})

it('keeps the original unit on a failed metric change and separates missing from measured zero', async () => {
  await page.getByRole('button', { name: 'Show trend' }).click()
  const tokens = page.getByRole('button', { name: /Jan 1 · 60K/ })
  await tokens.waitFor()
  expect(await page.getByRole('button', { name: /Jan 2 · —/ }).count()).toBe(1)
  expect(await page.getByRole('button', { name: /Jan 3 · 0/ }).count()).toBe(1)
  await page.evaluate(() => window.usageScene.setRejected(true))
  await page.getByRole('button', { name: 'Work time' }).click()
  const retry = page.getByRole('button', { name: 'Retry' })
  await retry.waitFor()
  expect(await tokens.isDisabled()).toBe(true)
  expect(await page.getByText(/Previous results:.*Tokens/).isVisible()).toBe(true)
  await page.evaluate(() => window.usageScene.setRejected(false))
  await retry.click()
  await page.getByRole('button', { name: /Jan 1 · 1m 0s/ }).waitFor()
  expect(await tokens.count()).toBe(0)
})

it('lets a mouse click close and reopen the hovered reply popup', async () => {
  const reply = page.getByRole('button', { name: 'Usage for this reply' })
  const popup = page.getByRole('tooltip')
  await reply.hover()
  await popup.waitFor()
  await reply.click()
  await popup.waitFor({ state: 'hidden' })
  await reply.click()
  await popup.waitFor()
})

it('uses the same reported, missing and reasoning figures on both surfaces and recognizes only actual account switches', async () => {
  await page.getByRole('button', { name: 'Usage for this reply' }).press('Enter')
  const tooltip = page.getByRole('tooltip')
  await tooltip.getByText('Of which reasoning', { exact: true }).waitFor()
  const figure = (root: typeof tooltip, label: string) => root.getByText(label, { exact: true }).locator('..').locator('dd').first().innerText()
  expect(await figure(tooltip, 'Of which reasoning')).toBe('3')
  expect(await figure(tooltip, 'Cache read')).toBe('—')
  expect(await figure(tooltip, 'Cache write')).toBe('—')
  expect(await figure(tooltip, 'Total')).toBe('34 tokens')
  await tooltip.getByText('Context not recorded for this reply', { exact: true }).waitFor()
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: /Workspace 0/ }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByText('of which reasoning 3').waitFor()
  expect(await figure(dialog, 'Cache read')).toBe('—')
  expect(await figure(dialog, 'Cache write')).toBe('—')
  await dialog.getByRole('heading', { name: '2 model calls (1 retries)' }).waitFor()
  const first = dialog.getByRole('listitem').filter({ hasText: 'First account' })
  expect(await first.textContent()).toContain('First response 0.3s')
  expect(await first.textContent()).not.toContain('Switched account')
  const retry = dialog.getByRole('listitem').filter({ hasText: 'Second account' })
  expect(await retry.textContent()).toContain('Retried: service overloaded')
  expect(await retry.textContent()).toContain('Switched account 1 time(s)')
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: 'Unsplit input' }).click()
  await dialog.getByText('Input (incl. cache)').waitFor()
  expect(await dialog.getByText('Cache read', { exact: true }).count()).toBe(0)
})
