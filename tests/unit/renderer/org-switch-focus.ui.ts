import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { chromium, type Browser, type Page } from 'playwright'
import { build } from 'esbuild'
import { resolve } from 'node:path'

const root = resolve(__dirname, '../../..')
const fixtures: Record<string, string> = {
  i18n: `export const useTranslation = () => ({ t: (key, values = {}) => key.replace(/\\{\\{(\\w+)\\}\\}/g, (_, name) => values[name] ?? '') }); export const getCurrentLanguage = () => 'en';`,
  transport: 'export const isElectron = () => true;',
  'enterprise-identity.api': 'export const orgSignInOffered = () => true;',
  api: 'export const api = {};',
  'app.store': 'export const useAppStore = select => select({ config: { aiSources: { sources: [] } } });',
  'org-sign-in.store': `const store = { start() {}, switchSignIn() { window.switches++; return new Promise(() => {}); },
    state: { status: 'active', name: 'Example Org', capabilities: [{ id: 'model', label: 'Models', status: 'missing' }],
      modelAccounts: [{ aiSourceType: 'trial', label: 'Trial model', capability: 'model' }], boundTools: [] } };
    export const useOrgSignInStore = select => select(store);`,
}
let browser: Browser
let page: Page
let script: string

beforeAll(async () => {
  const bundle = await build({
    stdin: { contents: `
      import { createRoot } from 'react-dom/client';
      import { OrgSignInStatus } from './src/renderer/components/org-sign-in/OrgSignInStatus';
      import { OrgFirstModelOffer } from './src/renderer/components/org-sign-in/OrgFirstModelOffer';
      import { OrgSignInHomeLine } from './src/renderer/components/org-sign-in/OrgSignInHomeLine';
      window.switches = 0;
      const entries = { tools: <OrgSignInStatus />, model: <OrgFirstModelOffer onOtherSource={() => {}} fallback={null} />, home: <OrgSignInHomeLine /> };
      createRoot(document.getElementById('root')).render(entries[window.scene]);`, resolveDir: root, loader: 'tsx' },
    bundle: true, write: false, format: 'iife', jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [{ name: 'org-switch-focus-fixtures', setup(builder) {
      builder.onResolve({ filter: /\/(i18n|transport|enterprise-identity\.api|api|app\.store|org-sign-in\.store)$/ }, args => ({ path: args.path.split('/').pop()!, namespace: 'fixture' }))
      builder.onLoad({ filter: /.*/, namespace: 'fixture' }, args => ({ contents: fixtures[args.path] }))
    } }],
  })
  script = bundle.outputFiles[0].text
  browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || undefined })
}, 30_000)

afterEach(async () => { await page?.close() })
afterAll(async () => { await browser?.close() })

async function open(scene: 'tools' | 'model' | 'home') {
  page = await browser.newPage()
  page.setDefaultTimeout(2000)
  await page.setContent('<div id="root"></div>')
  await page.evaluate(scene => { Object.assign(window, { scene }) }, scene)
  await page.addScriptTag({ content: script })
  const briefcase = page.getByRole('button', { name: /^Example Org/ })
  if (scene === 'tools') await briefcase.click()
  const opener = scene === 'home' ? page.getByTestId('org-sign-in-home-link') : page.getByRole('button', { name: scene === 'tools' ? 'Switch sign-in method' : 'Switch', exact: true })
  await opener.press('Enter')
  const cancel = page.getByRole('button', { name: 'Cancel', exact: true })
  expect(await cancel.evaluate(el => el === document.activeElement)).toBe(true)
  return { briefcase, opener, cancel }
}

describe('keyboard focus when switching organization sign-in', () => {
  it.each(['tools', 'model', 'home'] as const)('returns focus to the %s entry on Cancel', async scene => {
    const { opener, cancel } = await open(scene)
    await cancel.click()
    expect(await opener.evaluate(el => el === document.activeElement)).toBe(true)
    expect(await page.evaluate(() => Reflect.get(window, 'switches'))).toBe(0)
  })

  it('cancels the home confirmation on Escape even from its sign-out action', async () => {
    const { opener } = await open('home')
    await page.keyboard.press('Tab')
    const signOut = page.getByRole('button', { name: 'Sign out and switch', exact: true })
    expect(await signOut.evaluate(el => el === document.activeElement)).toBe(true)
    await page.keyboard.press('Escape')
    expect(await signOut.count()).toBe(0)
    expect(await opener.count()).toBe(1)
    expect(await opener.evaluate(el => el === document.activeElement)).toBe(true)
    expect(await page.evaluate(() => Reflect.get(window, 'switches'))).toBe(0)
  })

  it('dismisses the whole tools card on Escape and returns focus to the briefcase', async () => {
    const { briefcase } = await open('tools')
    await page.keyboard.press('Escape')
    expect(await page.getByRole('dialog').count()).toBe(0)
    expect(await briefcase.evaluate(el => el === document.activeElement)).toBe(true)
  })
})
