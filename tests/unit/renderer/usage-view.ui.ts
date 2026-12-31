import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { chromium, type Browser, type Page } from 'playwright'
import { build } from 'esbuild'
import { resolve } from 'node:path'
import { readFileSync } from 'node:fs'
import postcss from 'postcss'
import tailwindcss from 'tailwindcss'

let css: string

let browser: Browser
let page: Page
let script: string

declare global {
  interface Window {
    usageScene: { insert(turnPreview?: string): void; reset(): void; timeline(): void; teamTimeline(): void; removeChat(deleted: boolean): void; hidden(hidden: boolean): void; setRejected(value: boolean): void; pause(): void; resume(): void; reads: (string | null)[]; requests: object[]
      updateWork(day: string): void; workReads: (string | null)[]; memberReads: (string | null)[]
      delivery(pending: number): void; statusReads: number[]; summaryReads: string[] }
  }
}
const fixture = {
  i18n: `const t = (text, values = {}) => text.replace(/\\{\\{(\\w+)\\}\\}/g, (_, name) => values[name]); export const useTranslation = () => ({ t, i18n: { language: 'en' } }); export const getCurrentLanguage = () => 'en'; export default { t };`,
  api: `export const api = new Proxy({}, { get: (_, key) => window.fixtureApi[key] });`,
  transport: `export const isElectron = () => window.fixtureDesktop === true; export const isRemoteClient = () => false; export const getRemoteServerUrl = () => ''; export const getAuthToken = () => null;`,
  'app.store': `import { useSyncExternalStore } from 'react';
    const listeners = new Set();
    const state = { returnTo: 'usage', config: { usage: { retained: true, inputProfile: true } }, updateConfig: patch => { Object.assign(state.config, patch); for (const fn of listeners) fn() } };
    export const useAppStore = select => useSyncExternalStore(fn => { listeners.add(fn); return () => listeners.delete(fn) }, () => select(state));
    useAppStore.getState = () => state;`,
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
      builder.onLoad({ filter: /.*/, namespace: 'fixture' }, args => ({ contents: fixture[args.path as keyof typeof fixture], resolveDir: __dirname }))
    } }],
  })
  script = output.outputFiles[0].text
  const root = resolve(__dirname, '../../..')
  const globals = resolve(root, 'src/renderer/assets/styles/globals.css')
  css = (await postcss([tailwindcss({ config: resolve(root, 'tailwind.config.cjs'), content: [
    resolve(root, 'src/renderer/components/usage/*.tsx'), resolve(root, 'src/renderer/components/settings/UsageSection.tsx'),
    resolve(root, 'src/renderer/components/chat/TokenUsageIndicator.tsx'),
    resolve(root, 'src/renderer/components/ui/{Switch,Disclosure}.tsx'), resolve(__dirname, 'usage-view.scene.tsx'),
  ] })]).process(readFileSync(globals, 'utf8'), { from: globals })).css
  browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || undefined })
}, 30_000)

beforeEach(async () => {
  page = await browser.newPage({ viewport: { width: 390, height: 800 } })
  page.setDefaultTimeout(3000)
  page.on('pageerror', error => console.error(error))
  await page.setContent('<div id="root"></div>')
  await page.addScriptTag({ content: script })
  await page.getByRole('button', { name: /Workspace 0/ }).waitFor()
})
afterEach(async () => { await page?.close() })
afterAll(async () => { await browser?.close() })

async function capture(name: string) {
  expect(await page.locator('main,dialog[open]').evaluateAll(nodes => nodes.every(node => node.scrollWidth <= node.clientWidth + 1))).toBe(true)
  const output = process.env.USAGE_VIEW_SCREENSHOTS
  if (output) {
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    await page.screenshot({ path: resolve(output, `${name}.png`), animations: 'disabled' })
  }
}

it('uses the unchanged team, period, workspace and model to follow an input source and return by keyboard', async () => {
  await page.getByRole('button', { name: 'Team member' }).click()
  await page.addStyleTag({ content: css })
  const scope = { period: 'month', offset: -1, timezone: 'UTC', source: 'team', teamIds: ['team'], workspaceIds: ['workspace'], models: ['Model A'], appIds: ['person'] }
  const sources = page.getByRole('button', { name: 'Input sources' })
  await sources.waitFor()
  const requests = () => page.evaluate(() => window.usageScene.requests)
  expect(await requests()).toEqual([scope])
  await sources.press('Enter')
  const browser = page.getByRole('button', { name: 'Browser snapshot' })
  await browser.waitFor()
  expect(await requests()).toEqual([scope, scope])
  const snapshot = page.getByRole('row').filter({ hasText: 'Browser snapshot' })
  await snapshot.getByRole('cell').first().waitFor()
  expect(await snapshot.getByRole('rowheader').innerText()).toContain('10,000')
  expect(await snapshot.getByRole('cell').allTextContents()).toEqual([
    expect.stringMatching(/^22,000/), expect.stringMatching(/^12,000/), expect.stringMatching(/^10,000/), expect.stringMatching(/^0/),
  ])
  expect(await page.getByRole('row').filter({ hasText: 'Review checklist' }).getByRole('cell').last().innerText()).toContain('4,000')
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 880 })
    for (const theme of ['theme-dark', 'light']) {
      await page.evaluate(value => { document.documentElement.className = value }, theme)
      await page.getByRole('main').evaluate(node => { node.scrollTop = 0 })
      await capture(`sources-${width}-${theme}`)
      await browser.press('Enter')
      const record = page.getByRole('dialog', { name: 'Browser snapshot' }).getByRole('button', { name: /Riley.*Design.*Task 13/ })
      await record.press('Enter')
      const detail = page.getByRole('dialog', { name: 'Riley' })
      await detail.getByText(/Design.*Task 13/).waitFor()
      const focused = detail.getByRole('region', { name: 'Selected input source' })
      await focused.getByText('≈ 10,000 tokens', { exact: true }).waitFor()
      expect(await focused.innerText()).toContain('Browser snapshot')
      expect(await detail.getByText('≈ 118,000 tokens').count()).toBe(0)
      await capture(`focus-${width}-${theme}`)
      expect(await detail.getByRole('heading', { name: 'Execution 3 · Request 18', exact: true }).isVisible()).toBe(true)
      expect(await detail.getByRole('button', { name: /Request 18 ·/ }).count()).toBe(0)
      expect(await detail.getByText('Cache reads: 66.3% of total').isVisible()).toBe(true)
      const selected = detail.getByRole('region', { name: 'Selected request' })
      expect(await selected.getByRole('heading', { name: 'Input composition', exact: true }).isVisible()).toBe(true)
      expect(await selected.getByRole('button', { name: /User messages/ }).count()).toBe(0)
      expect(await selected.getByRole('button', { name: /MCP results.*38.1%/ }).getAttribute('aria-expanded')).toBe('true')
      expect(await selected.getByText('Source not recorded').locator('..').innerText()).toContain('35,000')
      const current = selected.locator('tr[aria-current="true"]')
      expect(await current.innerText()).toContain('Browser snapshot')
      expect(await current.getByRole('cell').allTextContents()).toEqual([expect.stringMatching(/^0/), expect.stringMatching(/^10,000/), '10,000'])
      expect(await detail.getByText('120,634', { exact: true }).isVisible()).toBe(true)
      expect((await requests()).slice(-2)).toEqual([
        { ...scope, target: { by: 'input', key: 'browser', category: 'mcp_result', basis: 'openai', estimatorVersion: 1 } },
        { activityId: 'team-activity', requestId: 'carried' },
      ])
      await capture(`request-${width}-${theme}`)
      await selected.getByRole('button', { name: 'Show 1 more category' }).press('Enter')
      await selected.getByRole('button', { name: /Skill content/ }).press('Enter')
      const skill = selected.getByRole('row').filter({ hasText: 'Review checklist' })
      expect(await skill.getByRole('cell').nth(2).textContent()).toMatch(/^4,000/)
      expect(await selected.getByRole('button', { name: /MCP results/ }).getAttribute('aria-expanded')).toBe('false')
      expect(await selected.getByRole('table').count()).toBe(1)
      expect(await selected.getByText('Source not recorded').count()).toBe(0)
      await selected.getByRole('button', { name: /Request and send details/ }).press('Enter')
      await selected.getByText('2,000 below reported input').waitFor()
      expect(await selected.getByText('≈ 118,000 tokens').isVisible()).toBe(true)
      expect(await selected.getByText('Reported input including cache: 120,000').isVisible()).toBe(true)
      await page.keyboard.press('Escape')
      await record.waitFor()
      expect(await record.evaluate(node => node === document.activeElement)).toBe(true)
      await page.keyboard.press('Escape')
      await page.getByRole('dialog').waitFor({ state: 'detached' })
      expect(await browser.evaluate(node => node === document.activeElement)).toBe(true)
    }
  }
})

it('shows every grouping and keeps large input counts intact without repeating a shared estimator', async () => {
  await page.getByRole('button', { name: 'Show trend' }).click()
  await page.addStyleTag({ content: css })
  const grouping = page.getByRole('group', { name: 'Group by' })
  const tools = grouping.getByRole('button', { name: 'Tools & skills' })
  await grouping.getByRole('button', { name: 'Trend' }).focus()
  await page.keyboard.press('Shift+Tab')
  expect(await tools.evaluate(node => node === document.activeElement)).toBe(true)
  await page.keyboard.press('Enter')
  await page.getByRole('button', { name: 'Input sources' }).press('Enter')
  const table = page.getByRole('table', { name: 'Input sources' })
  const row = table.getByRole('row').filter({ hasText: 'Browser snapshot' })
  await row.waitFor()
  for (const width of [320, 390, 1280]) {
    await page.setViewportSize({ width, height: 560 })
    for (const theme of ['theme-dark', 'light']) {
      await page.evaluate(value => { document.documentElement.className = value }, theme)
      await capture(`large-totals-${width}-${theme}`)
    }
    expect.soft(await grouping.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1)
    const splitNumbers = await table.getByRole('cell').evaluateAll(cells => cells.flatMap(cell => {
      const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT)
      const split: string[] = []
      while (walker.nextNode()) {
        const text = walker.currentNode
        for (const match of text.textContent!.matchAll(/\d[\d,]+/g)) {
          const range = document.createRange()
          range.setStart(text, match.index!)
          range.setEnd(text, match.index! + match[0].length)
          if (range.getClientRects().length !== 1 || cell.scrollWidth > cell.clientWidth + 1) split.push(match[0])
        }
      }
      return split
    }))
    expect.soft(splitNumbers).toEqual([])
  }
  expect(await row.getByRole('cell').allTextContents()).toEqual([expect.stringMatching(/^123,456,789/), expect.stringMatching(/^12,345,678/), expect.stringMatching(/^111,111,111/), expect.stringMatching(/^0/)])
  expect.soft(await table.getByText(/OpenAI request · Estimator v1/).count()).toBe(1)
  await page.getByRole('button', { name: 'Load more' }).click()
  await table.getByText(/Anthropic request · Estimator v1/).waitFor()
  expect(await row.allInnerTexts()).toEqual([expect.stringContaining('OpenAI request · Estimator v1'), expect.stringContaining('OpenAI request · Estimator v2')])
})

it('reveals a linked source below the normal five-row cutoff without expanding the whole list', async () => {
  await page.addStyleTag({ content: css })
  await page.getByRole('button', { name: 'Inspect small source' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('region', { name: 'Selected input source' }).getByText('≈ 200 tokens').waitFor()
  expect(await dialog.getByRole('rowheader').allTextContents()).toEqual(['Git', 'Read', 'Bash', 'Grep', 'Glob'])
  expect(await dialog.locator('tr[aria-current="true"]').innerText()).toContain('Git')
  expect(await dialog.getByRole('button', { name: 'Show 2 more', exact: true }).isVisible()).toBe(true)
})

it('opens just one inline request and one input category, with all ranked sources reachable', async () => {
  await page.addStyleTag({ content: css })
  await page.getByRole('button', { name: /Workspace 1.*Incomplete usage record/ }).click()
  const dialog = page.getByRole('dialog')
  const call = (n: number) => dialog.getByRole('button', { name: new RegExp(`^Request ${n} ·`) })
  const panel = dialog.getByRole('region', { name: 'Selected request' })
  await call(3).waitFor()
  expect(await panel.count()).toBe(0)
  for (const width of [1024, 390]) {
    await page.setViewportSize({ width, height: 920 })
    for (const theme of ['theme-dark', 'light']) {
      await page.evaluate(value => { document.documentElement.className = value }, theme)
      await call(3).click()
      await page.mouse.move(1, 1)
      expect(await panel.count()).toBe(1)
      expect(await call(3).locator('..').getByRole('region', { name: 'Selected request' }).count()).toBe(1)
      expect(await panel.getByRole('table').count()).toBe(0)
      expect(await panel.getByText(/It does not imply a cache hit/).count()).toBe(0)
      await capture(`inline-${width}-${theme}`)
      const tools = panel.getByRole('button', { name: /Tool results/ })
      await tools.click()
      const names = panel.getByRole('rowheader')
      expect(await names.allTextContents()).toEqual(['Read', 'Bash', 'Grep', 'Glob', 'Web search'])
      await call(3).evaluate(node => node.scrollIntoView({ block: 'start' }))
      await page.mouse.move(1, 1)
      await capture(`ranked-${width}-${theme}`)
      await panel.getByRole('button', { name: 'Show 2 more', exact: true }).click()
      expect(await names.allTextContents()).toEqual(['Read', 'Bash', 'Grep', 'Glob', 'Web search', 'Edit', 'Git'])
      await panel.getByRole('button', { name: 'Show 2 more categories' }).click()
      await panel.getByRole('button', { name: /Skill content/ }).click()
      expect(await tools.getAttribute('aria-expanded')).toBe('false')
      expect(await names.allTextContents()).toEqual(['Review checklist'])
      await call(5).click()
      expect(await call(3).getAttribute('aria-expanded')).toBe('false')
      expect(await call(5).getAttribute('aria-expanded')).toBe('true')
      expect(await call(5).evaluate(node => {
        const dialog = node.closest('dialog')!
        const box = node.getBoundingClientRect()
        return box.top >= dialog.querySelector('header')!.getBoundingClientRect().bottom - 1 && box.bottom <= dialog.getBoundingClientRect().bottom + 1
      })).toBe(true)
      expect(await panel.count()).toBe(1)
      expect(await panel.getByText('Input composition is unavailable for this attempt.').isVisible()).toBe(true)
      await call(5).press('Enter')
      expect(await panel.count()).toBe(0)
      await dialog.evaluate(node => { node.scrollTop = 0 })
    }
  }
}, 25_000)

it('keeps the activity total and first page through a failed page read, then reaches the last request', async () => {
  await page.getByRole('button', { name: 'Team member' }).click()
  await page.addStyleTag({ content: css })
  await page.getByRole('button', { name: /Design.*Task 13.*Succeeded/ }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('button', { name: /First account/ }).click()
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 800 })
    for (const theme of ['theme-dark', 'light']) {
      await page.evaluate(value => { document.documentElement.className = value }, theme)
      await capture(`execution-${width}-${theme}`)
    }
  }
  await dialog.getByText('Input composition is unavailable for this attempt.').waitFor()
  await page.evaluate(() => window.usageScene.setRejected(true))
  await dialog.getByRole('button', { name: 'Next page' }).click()
  const retry = dialog.getByRole('button', { name: 'Retry' })
  await retry.waitFor()
  expect(await dialog.getByText('120,634', { exact: true }).isVisible()).toBe(true)
  expect(await dialog.getByRole('button', { name: /First account/, expanded: true }).isVisible()).toBe(true)
  await page.evaluate(() => window.usageScene.setRejected(false))
  await retry.click()
  await dialog.getByRole('button', { name: /Execution 3 · Request 18/ }).click()
  expect(await dialog.getByText('120,634', { exact: true }).isVisible()).toBe(true)
  expect(await dialog.getByRole('button', { name: 'Next page' }).isDisabled()).toBe(true)
  await dialog.getByRole('button', { name: 'Previous page' }).click()
  await dialog.getByRole('button', { name: /First account/ }).waitFor()
  expect(await page.evaluate(() => window.usageScene.requests.at(-1))).toEqual({ activityId: 'team-activity', cursor: 'snapshot:2:0' })
  await dialog.getByRole('combobox', { name: 'Execution' }).selectOption('run')
  await dialog.getByRole('button', { name: /Execution 3 · Request 18/ }).waitFor()
  expect(await page.evaluate(() => window.usageScene.requests.at(-1))).toEqual({ activityId: 'team-activity', executionId: 'run' })
  expect(await dialog.getByRole('button', { name: 'Next page' }).count()).toBe(0)
  expect(await dialog.getByText(/Older details have expired/).isVisible()).toBe(true)
  expect(await dialog.getByText('1m 0s', { exact: true }).isVisible()).toBe(true)
  expect(await dialog.getByText(/Cache reads:/).count()).toBe(0)
  expect(await dialog.getByText('Recorded total including collaborators').isVisible()).toBe(true)
  expect(await dialog.getByText('123,456', { exact: true }).isVisible()).toBe(true)
  expect(await dialog.getByText(/No matching send/).isVisible()).toBe(true)
})

it('refreshes delivery status without rereading summary or showing an older response', async () => {
  await page.evaluate(() => window.usageScene.delivery(9))
  await page.getByRole('button', { name: 'Settings' }).click()
  await page.getByRole('button', { name: /^Usage records/ }).press('Enter')
  await page.getByText(/9 usage records awaiting upload/).waitFor()
  await page.evaluate(() => { window.usageScene.pause(); window.usageScene.delivery(5) })
  await page.waitForFunction(() => window.usageScene.statusReads.length === 2)
  await page.evaluate(() => window.usageScene.delivery(2))
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  await page.evaluate(() => window.usageScene.resume())
  await page.getByText(/2 usage records awaiting upload/).waitFor()
  await page.evaluate(() => { window.usageScene.hidden(true); window.usageScene.delivery(1); window.usageScene.delivery(0) })
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  expect(await page.evaluate(() => window.usageScene.statusReads)).toEqual([9, 5, 2])
  await page.evaluate(() => window.usageScene.hidden(false))
  await page.waitForFunction(() => window.usageScene.statusReads.length === 4)
  expect(await page.evaluate(() => window.usageScene.statusReads)).toEqual([9, 5, 2, 0])
  expect(await page.evaluate(() => window.usageScene.requests.length)).toBe(1)
  expect(await page.getByText(/usage records awaiting upload/).count()).toBe(0)
})

it('invalidates a settled run, review and open detail while hidden, then reads fresh values on return', async () => {
  await page.clock.install()
  await page.getByRole('button', { name: 'Settled views' }).click()
  await page.getByText('8484').waitFor()
  expect(await page.evaluate(() => window.usageScene.requests)).toEqual([])
  await page.getByRole('button', { name: /Tokens used by this run: 7,260/ }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('button', { name: /First account/ }).waitFor()
  await page.clock.fastForward(6_000)
  await page.evaluate(() => { window.usageScene.insert(); window.usageScene.hidden(true); window.usageScene.reset() })
  await page.waitForFunction(() => !/8484|7,260|First account/.test(document.body.textContent ?? ''))
  expect(await page.evaluate(() => window.usageScene.summaryReads.length)).toBe(2)
  expect(await page.evaluate(() => window.usageScene.requests.length)).toBe(1)
  await page.evaluate(() => window.usageScene.hidden(false))
  await dialog.getByText('This activity is no longer available.').waitFor()
  expect(await page.evaluate(() => window.usageScene.summaryReads.sort())).toEqual(['review', 'review', 'selected', 'selected'])
  expect(await page.evaluate(() => window.usageScene.requests.length)).toBe(2)
})

it('keeps the saved preference after a failed opt-out and reports storage pressure in place', async () => {
  await page.evaluate(() => { Object.assign(window, { fixtureDesktop: true }); window.usageScene.setRejected(true) })
  await page.getByRole('button', { name: 'Settings' }).click()
  await page.addStyleTag({ content: css })
  const toggle = page.getByRole('switch', { name: 'Record input composition' })
  await page.getByText(/Free up disk space/).waitFor()
  await page.getByRole('button', { name: 'Retry' }).waitFor()
  expect(await toggle.isChecked()).toBe(true)
  await toggle.click()
  await page.getByRole('alert').waitFor()
  expect(await toggle.isChecked()).toBe(true)
  await page.evaluate(() => window.usageScene.setRejected(false))
  await toggle.click()
  await page.getByRole('switch', { checked: false }).waitFor()
  expect(await page.evaluate(() => window.usageScene.requests.at(-1))).toEqual({ usage: { retained: true, inputProfile: false } })
  await page.getByRole('button', { name: 'Retry' }).click()
  await page.getByText('Tokens used this week').waitFor()
  expect(await page.getByText(/Free up disk space/).count()).toBe(0)
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 800 })
    for (const theme of ['theme-dark', 'light']) {
      await page.evaluate(value => { document.documentElement.className = value }, theme)
      await capture(`settings-${width}-${theme}`)
    }
  }
})

it('uses the member snapshot for shares, keeps selections and ignores writes outside the work period', async () => {
  await page.addStyleTag({ content: css })
  await page.getByRole('button', { name: 'Show work' }).click()
  const work = page.getByRole('button', { name: /Review the release notes/ })
  const member = page.getByRole('button', { name: /Riley.*80\.0%/ })
  await work.waitFor()
  await page.evaluate(() => window.usageScene.updateWork('2026-01-02'))
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  expect(await page.evaluate(() => window.usageScene.workReads)).toEqual([null])
  await page.getByRole('button', { name: 'Load more' }).click()
  await page.getByRole('button', { name: /Verify the installer/ }).waitFor()
  await work.click()
  expect(await member.textContent()).toContain('Including 80 estimated')
  const unreported = page.getByRole('button', { name: /^Taylor.*No usage recorded/ }).and(page.locator('[aria-pressed="false"]'))
  expect(await unreported.count()).toBe(1)
  expect(await unreported.innerText()).toContain('—')
  expect(await unreported.innerText()).not.toContain('%')
  expect(await work.textContent()).toContain('Incomplete usage record')
  await member.click()
  await page.waitForFunction(() => window.usageScene.memberReads.length === 2)
  await page.evaluate(() => window.usageScene.updateWork('2026-01-02'))
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  expect(await page.evaluate(() => window.usageScene.memberReads)).toEqual([null, 'f'])
  await page.evaluate(() => window.usageScene.updateWork('2026-01-01'))
  const updated = page.getByRole('button', { name: /Riley.*90\.9%/ })
  await updated.waitFor()
  expect(await updated.getAttribute('aria-pressed')).toBe('true')
  expect(await work.getAttribute('aria-expanded')).toBe('true')
  expect(await page.evaluate(() => window.usageScene.workReads)).toEqual([null, 'more'])
  expect(await page.evaluate(() => window.usageScene.memberReads)).toEqual([null, 'f', 'f'])
  await page.evaluate(() => window.usageScene.insert())
  await page.waitForFunction(() => window.usageScene.memberReads.length === 4)
  expect(await work.textContent()).toContain('220 tokens')
  expect(await work.textContent()).not.toContain('90.9%')
  expect(await page.getByText('Total in these details: 220 tokens').count()).toBe(0)
  expect(await page.getByText('Percentages are based on recorded tokens only.').count()).toBeGreaterThan(0)
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 800 })
    for (const theme of ['theme-dark', 'light']) {
      await page.evaluate(value => { document.documentElement.className = value }, theme)
      await capture(`work-${width}-${theme}`)
    }
  }
})

it('marks only the deleted conversation even when a page with its old previews is in flight', async () => {
  await page.addStyleTag({ content: css })
  await page.evaluate(() => window.usageScene.timeline())
  const recent = page.getByRole('region', { name: 'Recent activity' })
  const more = recent.getByRole('button', { name: 'Load more' })
  await recent.getByRole('button', { name: /2 turns loaded/ }).waitFor()
  await page.evaluate(() => window.usageScene.pause())
  await more.click()
  await page.evaluate(() => { window.usageScene.removeChat(true); window.usageScene.resume() })
  const group = recent.getByRole('button', { name: /deleted conversation.*240 tokens.*3 turns/ })
  await group.click()
  expect(await recent.getByText('Prepare the release').isVisible()).toBe(true)
  expect(await recent.getByText(/Check the edits|Apply the changes|Review the plan/).count()).toBe(0)
  expect(await recent.getByRole('button', { name: /Chat.*Failed/ }).count()).toBe(1)
  expect(await more.isEnabled()).toBe(true)
  for (const width of [390, 1024]) {
    await page.setViewportSize({ width, height: 820 })
    for (const theme of ['theme-dark', 'light']) {
      await page.evaluate(value => { document.documentElement.className = value }, theme)
      expect(await recent.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1)
      if (process.env.USAGE_VIEW_SCREENSHOTS) await recent.screenshot({ path: resolve(process.env.USAGE_VIEW_SCREENSHOTS, `removed-${width}-${theme}.png`) })
    }
  }
})

it('clears old previews without treating the next turn in the same chat as deleted', async () => {
  await page.evaluate(() => window.usageScene.timeline())
  const recent = page.getByRole('region', { name: 'Recent activity' })
  await recent.getByRole('button', { name: /2 turns loaded/ }).click()
  await page.evaluate(() => window.usageScene.removeChat(false))
  await recent.getByText('Check the edits').waitFor({ state: 'detached' })
  expect(await recent.getByText('deleted conversation').count()).toBe(0)
  await page.evaluate(() => window.usageScene.insert('Fresh question'))
  await recent.getByText('Fresh question').waitFor()
})

it('keeps keyboard focus on a turn as newer turns enter the same expanded group', async () => {
  await page.evaluate(() => window.usageScene.timeline())
  const recent = page.getByRole('region', { name: 'Recent activity' })
  const group = recent.getByRole('button', { name: /2 turns loaded/ })
  await group.press('Enter')
  for (const [current, next, time] of [['Check the edits', 'Review the changes', '11:31'], ['Review the changes', 'Send the release notes', '11:32']]) {
    const turn = recent.getByRole('button').filter({ hasText: current })
    await group.focus()
    await page.keyboard.press('Tab')
    expect(await turn.evaluate(node => node === document.activeElement)).toBe(true)
    await page.evaluate(preview => window.usageScene.insert(preview), next)
    await group.getByText(time, { exact: false }).waitFor()
    expect(await group.getAttribute('aria-expanded')).toBe('true')
    expect(await recent.getByText(next, { exact: true }).isVisible()).toBe(true)
    expect(await turn.evaluate(node => node === document.activeElement)).toBe(true)
  }
  await page.evaluate(() => {
    window.usageScene.insert('Follow up')
    window.usageScene.insert('Check delivery')
  })
  await group.getByText(/11:34/).waitFor()
  expect(await group.getAttribute('aria-expanded')).toBe('false')
})

it('keeps a task expanded as more members load and splits at a different task or a new day', async () => {
  await page.addStyleTag({ content: css })
  await page.evaluate(() => window.usageScene.teamTimeline())
  const recent = page.getByRole('region', { name: 'Recent activity' })
  const more = recent.getByRole('button', { name: 'Load more' })
  const first = recent.getByRole('button', { name: /Loaded.*2 activities.*2 failed/ })
  expect(await first.innerText()).toContain('No usage recorded')
  await first.click()
  await more.click()
  const task = recent.getByRole('button', { name: /4 activities.*4 failed/ })
  expect(await task.getAttribute('aria-expanded')).toBe('true')
  expect(await task.innerText()).toContain('3 members')
  expect(await task.innerText()).toContain('Incomplete usage record')
  expect(await task.innerText()).not.toContain('Lead')
  for (const member of ['Lead', 'Assistant', 'Reviewer']) {
    expect(await recent.getByRole('button', { name: new RegExp(`^${member} .*Failed`) }).count()).toBe(member === 'Lead' ? 2 : 1)
  }
  await more.click()
  await more.click()
  await more.waitFor({ state: 'detached' })
  expect(await recent.getByRole('button', { name: /Review the release checklist/ }).count()).toBe(4)
  expect(await task.innerText()).not.toContain('Loaded')
  expect(await recent.locator('button[aria-expanded]').count()).toBe(1)
})

it('joins consecutive chat turns across pages but not across another chat with the same name or a new day', async () => {
  await page.addStyleTag({ content: css })
  await page.evaluate(() => window.usageScene.timeline())
  const recent = page.getByRole('region', { name: 'Recent activity' })
  const more = recent.getByRole('button', { name: 'Load more' })
  const first = recent.getByRole('button', { name: /2 turns loaded.*1 failed/ })
  await first.waitFor()
  expect(await first.getAttribute('aria-expanded')).toBe('false')
  expect(await first.innerText()).toContain('Incomplete usage record')
  await first.press('Enter')
  await more.click()
  const combined = recent.getByRole('button', { name: /3 turns.*1 failed/ })
  await combined.waitFor()
  expect(await combined.getAttribute('aria-expanded')).toBe('true')
  expect(await combined.innerText()).toContain('240')
  await more.click()
  await recent.getByRole('button', { name: /2 turns loaded/ }).waitFor()
  await more.click()
  await more.waitFor({ state: 'detached' })
  expect(await recent.getByRole('button', { name: /2 turns loaded/ }).count()).toBe(0)
  expect(await recent.getByRole('button', { name: /Check the edits/ }).innerText()).toContain('11:30:00')
  expect(await recent.getByRole('button', { name: /2 turns/ }).getAttribute('aria-expanded')).toBe('false')
  expect(await recent.getByRole('button', { name: /Yesterday/ }).isVisible()).toBe(true)
  expect(await recent.getByRole('button', { name: /Prepare the release/ }).isVisible()).toBe(true)
  expect(await recent.getByRole('button', { name: /Apply the changes.*Failed/ }).isVisible()).toBe(true)
  for (const width of [390, 1024]) {
    await page.setViewportSize({ width, height: 880 })
    for (const theme of ['theme-dark', 'light']) {
      await page.evaluate(value => { document.documentElement.className = value }, theme)
      expect(await recent.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1)
      if (process.env.USAGE_VIEW_SCREENSHOTS) await recent.screenshot({ path: resolve(process.env.USAGE_VIEW_SCREENSHOTS, `timeline-${width}-${theme}.png`) })
    }
  }
})

it('keeps expanded activity in place and rebuilds the prefix only when the reader asks for more', async () => {
  const more = page.getByRole('button', { name: 'Load more' })
  const visible = () => page.locator('section li button').getByText(/Workspace \d+|New work/).allTextContents()
  const reads = () => page.evaluate(() => window.usageScene.reads)
  await more.click()
  await page.getByRole('button', { name: /Workspace 3/ }).waitFor()
  const previous = await visible()
  await page.evaluate(() => window.usageScene.insert())
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  expect(await visible()).toEqual(previous)
  expect(await reads()).toEqual([null, '2:run-0'])

  await page.evaluate(() => window.usageScene.setRejected(true))
  await more.click()
  const retry = page.getByRole('button', { name: 'Retry' })
  await retry.waitFor()
  expect(await visible()).toEqual(previous)
  await page.evaluate(() => window.usageScene.setRejected(false))
  await retry.click()
  await page.getByRole('button', { name: /Workspace 4/ }).waitFor()
  expect((await visible()).map(text => text.match(/Workspace \d+|New work/)?.[0])).toEqual(['New work', 'Workspace 0', 'Workspace 1', 'Workspace 2', 'Workspace 3', 'Workspace 4'])
  expect(await reads()).toEqual([null, '2:run-0', '4:run-0', '4:run-0', '2:other-10', '4:other-10'])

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
  await page.getByRole('button', { name: /New work/ }).waitFor()
  const rows = await page.getByRole('region', { name: 'Recent activity' }).getByRole('listitem').getByText(/Workspace \d+|New work/).allTextContents()
  expect(rows.map(text => text.match(/Workspace \d+|New work/)?.[0])).toEqual(['New work', 'Workspace 0', 'Workspace 1', 'Workspace 2'])
  expect(await page.evaluate(() => window.usageScene.reads)).toEqual([null, '2:run-0', '2:other-10'])
})

it('continues an unchanged page when unrelated notifications arrive before and during the read', async () => {
  const more = page.getByRole('button', { name: 'Load more' })
  await more.click()
  await page.getByRole('button', { name: /Workspace 3/ }).waitFor()
  await page.evaluate(() => { window.usageScene.updateWork('2025-02-01'); window.usageScene.pause() })
  await more.click()
  await page.evaluate(() => window.usageScene.updateWork('2025-02-02'))
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  await page.evaluate(() => window.usageScene.resume())
  await page.getByRole('button', { name: /Workspace 5/ }).waitFor()
  expect(await page.evaluate(() => window.usageScene.reads)).toEqual([null, '2:run-0', '4:run-0'])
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

it('never substitutes the last call for a pending turn and labels the saved summary after a read failure', async () => {
  await page.addStyleTag({ content: css })
  const reply = page.getByTestId('saved-reply').getByRole('button')
  const popup = page.getByRole('tooltip')
  await page.evaluate(() => window.usageScene.pause())
  await reply.press('Enter')
  await popup.getByText('Reading usage…').waitFor()
  expect(await popup.locator('dd').count()).toBe(0)
  await popup.getByText('10 / 100', { exact: true }).waitFor()
  await page.evaluate(() => { window.usageScene.setRejected(true); window.usageScene.resume() })
  await popup.getByText("Couldn't read usage right now").waitFor()
  await popup.getByText('Saved summary · not a turn total').waitFor()
  expect(await popup.locator('dd').allTextContents()).toEqual(['9', '1', '0', '4'])
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 800 })
    for (const theme of ['theme-dark', 'light']) {
      await page.evaluate(value => { document.documentElement.className = value }, theme)
      await capture(`reply-${width}-${theme}`)
    }
  }
  await page.keyboard.press('Escape')
  await page.evaluate(() => window.usageScene.setRejected(false))
  await reply.press('Enter')
  await popup.getByText('34 tokens').waitFor()
  expect(await popup.getByText(/Saved summary/).count()).toBe(0)
  expect(await popup.locator('dd').allTextContents()).toContain('20')
})

it('lets a mouse click close and reopen the hovered reply popup', async () => {
  const reply = page.getByRole('button', { name: 'Usage for this reply' }).first()
  const popup = page.getByRole('tooltip')
  await reply.hover()
  await popup.waitFor()
  await reply.click()
  await popup.waitFor({ state: 'hidden' })
  await reply.click()
  await popup.waitFor()
})

it('uses the same reported, missing and reasoning figures on both surfaces and recognizes only actual account switches', async () => {
  await page.getByRole('button', { name: 'Usage for this reply' }).first().press('Enter')
  const tooltip = page.getByRole('tooltip')
  await tooltip.getByText('Of which reasoning', { exact: true }).waitFor()
  const figure = (root: typeof tooltip, label: string) => root.getByText(label, { exact: true }).locator('..').locator('dd').first().innerText()
  expect(await figure(tooltip, 'Of which reasoning')).toBe('3')
  expect(await figure(tooltip, 'Cache read')).toBe('—')
  expect(await figure(tooltip, 'Cache write')).toBe('—')
  expect(await figure(tooltip, 'Total')).toBe('34 tokens')
  await tooltip.getByText('Context not recorded for this reply', { exact: true }).waitFor()
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: /Workspace 0.*Incomplete usage record/ }).click()
  const dialog = page.getByRole('dialog')
  const summary = dialog.getByRole('region', { name: 'Activity summary' })
  await summary.getByText('of which reasoning 3').waitFor()
  expect(await figure(summary, 'Cache read')).toBe('—')
  expect(await figure(summary, 'Cache write')).toBe('—')
  await dialog.getByRole('heading', { name: '2 model calls (1 retry)' }).waitFor()
  expect(await dialog.getByText(/Cache reads:/).count()).toBe(0)
  const selected = dialog.getByRole('region', { name: 'Selected request' })
  const evidence = selected.getByRole('button', { name: /Request and send details/ })
  expect(await selected.count()).toBe(0)
  await dialog.getByRole('button', { name: /First account/ }).press('Enter')
  await evidence.press('Enter')
  expect(await selected.innerText()).toContain('First response 0.3s')
  expect(await selected.innerText()).not.toContain('Switched account')
  const retry = dialog.getByRole('button', { name: /Second account/ })
  await retry.press('Enter')
  expect(await retry.getAttribute('aria-expanded')).toBe('true')
  expect(await dialog.getByRole('button', { name: /First account/ }).getAttribute('aria-expanded')).toBe('false')
  expect(await evidence.getAttribute('aria-expanded')).toBe('false')
  await evidence.press('Enter')
  expect(await selected.innerText()).not.toContain('First account')
  expect(await selected.innerText()).toContain('Retried: service overloaded')
  expect(await selected.innerText()).toContain('Switched account 1 time(s)')
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: 'Unsplit input' }).click()
  await summary.getByText('Input (incl. cache)').waitFor()
  expect(await summary.getByText('Cache read', { exact: true }).count()).toBe(0)
})
