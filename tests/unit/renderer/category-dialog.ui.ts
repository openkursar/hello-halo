import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { chromium, type Browser, type Page } from 'playwright'
import { build } from 'esbuild'
import { resolve } from 'node:path'

let browser: Browser
let page: Page
let script: string

const fixtures: Record<string, string> = {
  i18n: `export const useTranslation = () => ({ t: (key, values = {}) => key.replace(/\\{\\{(\\w+)\\}\\}/g, (_, name) => values[name] ?? '') })`,
  useSidebarCandidates: 'export const useSourceCandidates = () => ({})',
  'conversation-category-model': 'export const indexCategoryItems = byKey => ({ byKey })',
  'notification.store': `export const useNotificationStore = { getState: () => ({ show: toast => { window.toast = toast; return 'id' }, dismiss() {} }) }`,
  'conversation-categories.store': `export const requestCategoryReveal = () => {}, saveCategoryView = () => {}, saveOrganizationAction = () => {}
    export async function saveCategories(space, scope, patch, revision) {
      window.writes.push({ patch, revision })
      return window.receipt ?? false
    }`,
  'chat.store': 'export const useChatStore = {}',
  'people-navigation': 'export function openPersonActivity() {}',
  'team-conversation-navigation': 'export function openTeamConversation() {}',
}

beforeAll(async () => {
  const bundle = await build({
    stdin: { contents: `
      import { createRoot } from 'react-dom/client'
      import { flushSync } from 'react-dom'
      import { CategoryDialog } from './src/renderer/components/chat/CategoryDialog'
      import { useCategoryActions } from './src/renderer/components/chat/useCategoryActions'
      const root = createRoot(document.getElementById('root'))
      window.writes = []
      function App({ revision, categoryId, name, count }) {
        const items = [{ key: 'a', title: 'One', categoryId, hidden: revision === 'hidden', uninstalled: revision === 'uninstalled' }, { key: 'b', title: 'Two' }]
        const groups = [{ id: 'x', name, count }, { id: 'y', name: 'Other', count: 0 }]
        const actions = window.actions = useCategoryActions('space', 'scope', { revision, groups }, new Map(items.map(i => [i.key, i])), new Set())
        return <CategoryDialog mode={{ kind: 'manage' }} groups={groups} items={items} {...actions.dialog} />
      }
      window.update = (revision, categoryId = 'x', name = 'Work', count = 31) => flushSync(() => root.render(<App {...{revision, categoryId, name, count}} />))
      window.update('first')`, resolveDir: resolve(__dirname, '../../..'), loader: 'tsx' },
    bundle: true, write: false, format: 'iife', jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [{ name: 'category-fixtures', setup(builder) {
      builder.onResolve({ filter: /./ }, args => {
        const path = args.path.split('/').pop()!
        if (path in fixtures) return { path, namespace: 'fixture' }
      })
      builder.onLoad({ filter: /.*/, namespace: 'fixture' }, args => ({ contents: fixtures[args.path] }))
    } }],
  })
  script = bundle.outputFiles[0].text
  browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || undefined })
}, 30_000)

beforeEach(async () => {
  page = await browser.newPage({ viewport: { width: 390, height: 844 } })
  page.setDefaultTimeout(2500)
  await page.setContent('<div id="root"></div>')
  await page.addScriptTag({ content: script })
})
afterEach(async () => { await page?.close() })
afterAll(async () => { await browser?.close() })

it('keeps the draft and freezes each reviewed name even if a later update arrives', async () => {
  await page.getByTitle('Rename: Work').click()
  const input = page.getByLabel('Category name')
  await input.fill('Draft')
  await page.evaluate(`update('second', 'x', 'Remote')`)
  await input.press('Enter')
  await page.getByText(/Could not save/).waitFor()
  expect(await input.inputValue()).toBe('Draft')
  await page.evaluate(`update('third', 'x', 'Newest')`)
  await input.press('Enter')
  expect(await page.evaluate('writes')).toMatchObject([
    { revision: 'first', patch: { edit: { expectedName: 'Work', name: 'Draft' } } },
    { revision: 'second', patch: { edit: { expectedName: 'Remote', name: 'Draft' } } },
  ])
})

it('requires a fresh confirmation after membership changes at equal count', async () => {
  await page.getByTitle('Delete category: Work').click()
  await page.evaluate(`update('second')`)
  const confirm = page.getByRole('button', { name: 'Delete category', exact: true })
  await confirm.click()
  await page.getByText(/Could not confirm deletion/).waitFor()
  await confirm.click()
  expect(await page.evaluate('writes')).toMatchObject([
    { revision: 'first', patch: { edit: { expectedCount: 31 } } },
    { revision: 'second', patch: { edit: { expectedCount: 31 } } },
  ])
})

it('does not recapture earlier selections when selecting all on a newer page', async () => {
  await page.getByText('Organize conversations in bulk').click()
  await page.getByLabel('Select: One').check()
  await page.evaluate(`update('second', null)`)
  await page.getByText('Select all results').click()
  await page.getByText('Move to category').click()
  await page.getByTitle('Other').click()
  expect(await page.evaluate('writes[0].patch.moves')).toMatchObject([
    { revision: 'first', expected: 'x' }, { revision: 'second', expected: null },
  ])
})

it('keeps uninstalled history out of bulk selection while other conversations remain movable', async () => {
  await page.evaluate(`update('uninstalled')`)
  await page.getByText('Organize conversations in bulk').click()
  expect(await page.getByLabel('Select: One').count()).toBe(0)
  await page.getByText('Select all results').click()
  await page.getByText('Move to category').click()
  await page.getByTitle('Other').click()
  expect(await page.evaluate('writes[0].patch.moves.map(m => m.ref.conversationId)')).toEqual(['b'])
})

it.each(['hidden', 'uninstalled'])('removes a newly %s selection only on request and keeps the draft', async status => {
  await page.getByText('Organize conversations in bulk').click()
  await page.getByText('Select all results').click()
  await page.getByText('Move to category').click()
  await page.getByText('New category', { exact: true }).click()
  const input = page.getByLabel('Category name')
  await input.fill('Draft')
  await page.evaluate(`update('${status}')`)
  await input.press('Enter')
  await page.getByText('Deselect unavailable conversations').click()
  expect(await input.inputValue()).toBe('Draft')
  expect(await page.evaluate('writes.length')).toBe(1)
  await input.press('Enter')
  expect(await page.evaluate('writes[1].patch.moves.map(m => m.ref.conversationId)')).toEqual(['b'])
})

it('uses the drag start for a move and the real receipt for undo', async () => {
  await page.evaluate(`actions.drag('a')`)
  await page.evaluate(`update('second', null)`)
  await page.evaluate(`window.receipt = { revision: 'commit', undo: { undo: true, moves: [{ expected: 'y', categoryId: 'x', ref: { kind: 'chat', conversationId: 'a' } }] } }`)
  await page.evaluate(`actions.drop(['a'], 'y')`)
  await page.evaluate(`update('later', 'y'); toast.action.onClick()`)
  expect(await page.evaluate('writes')).toEqual([
    { revision: 'first', patch: { moves: [{ ref: { kind: 'chat', conversationId: 'a' }, expected: 'x', categoryId: 'y', revision: 'first' }] } },
    { revision: 'commit', patch: await page.evaluate('receipt.undo') },
  ])
})
