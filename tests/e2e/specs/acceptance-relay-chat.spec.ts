import { chromium, expect, test, type Page, type TestInfo } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import type { HaloAPI } from '../../../src/preload'
import { acceptance, readAcceptanceConversation, withAcceptanceApp, type AcceptanceApp } from '../fixtures/acceptance-app'
import { startAcceptanceModel } from '../fixtures/acceptance-model'
import { launchRelayHarness, type RelayHarness } from '../fixtures/acceptance-relay'
import { freePort, installRemoteLoopbackGuard, readRemoteLoopbackGuard } from '../fixtures/acceptance-remote-lifecycle'

interface Desktop {
  window: Page
  name: string
  space: string
  password: string
  project: string
}

type DesktopWindow = { halo: HaloAPI }

async function pair(session: AcceptanceApp, relay: RelayHarness, page: Page, name: string, project: string): Promise<Desktop> {
  const { app, window } = session
  const created = await window.evaluate(name => (globalThis as unknown as DesktopWindow).halo.createSpace({ name, icon: '📁' }), name)
  expect(created.success).toBe(true)
  const space = (created.data as { id: string }).id
  await app.evaluate(installRemoteLoopbackGuard)
  // Remote handlers register during extended bootstrap, after space creation is available.
  await expect.poll(() => window.evaluate(async () => {
    const status = await (globalThis as unknown as DesktopWindow).halo.getBootstrapStatus()
    return status.data?.extendedReady
  }), { timeout: 20000 }).toBe(true)
  const port = await freePort()
  const enabled = await window.evaluate(port => (globalThis as unknown as DesktopWindow).halo.enableRemoteAccess(port), port)
  expect(enabled.success).toBe(true)
  const password = (enabled.data as { server: { token: string } }).server.token
  expect(Boolean(password)).toBe(true)
  const bound = await app.evaluate(readRemoteLoopbackGuard)
  expect(bound.violations).toEqual([])
  expect(bound.attempts.some(a => a.listening && a.actual?.port === port && a.actual.address === '127.0.0.1')).toBe(true)
  const status = () => window.evaluate(async () => {
    const result = await (globalThis as unknown as DesktopWindow).halo.getRemoteStatus()
    if (!result.success) throw Error('Remote status unavailable')
    return result.data as { tunnel: { mode: string }; relayPairing?: { code: string } }
  })
  // Never start the default public tunnel if the isolated product config failed to load.
  expect((await status()).tunnel.mode).toBe('relay')
  expect(await window.evaluate(async () => (await (globalThis as unknown as DesktopWindow).halo.enableTunnel()).success)).toBe(true)
  await expect.poll(async () => Boolean((await status()).relayPairing?.code), { timeout: 20000 }).toBe(true)
  await page.goto(relay.url + 'relay/manage')
  await page.click('#add-device')
  await page.fill('#pair-code', (await status()).relayPairing!.code)
  await page.press('#pair-code', 'Enter')
  await expect.poll(async () => (await relay.rows(page)).some(row => row.productName === name && row.online), { timeout: 30000 }).toBe(true)
  return { window, name, space, password, project }
}

async function withDesktop(relay: RelayHarness, page: Page, info: TestInfo, trustMode: 'exclusive' | 'runtime', name: string, project: string, foreign: string, use: (desktop: Desktop) => Promise<void>) {
  const productConfigPath = info.outputPath(`${name}.json`)
  // Give only the runtime-mode child the fixture root, without changing the machine trust store.
  const relayTrust = trustMode === 'runtime' ? { serverUrl: relay.trust!.serverUrl } : relay.trust
  const electronEnvironment = trustMode === 'runtime' ? { forProfile: () => ({ NODE_EXTRA_CA_CERTS: process.env.TEST_CA! }) } : undefined
  writeFileSync(productConfigPath, JSON.stringify({ name: 'Halo', authProviders: [], relayDisplayName: name, tunnelProvider: 'halo', relayTrust }))
  const model = await startAcceptanceModel()
  try {
    model.respond(request => {
      const history = JSON.stringify(request.messages)
      if (history.includes(foreign)) throw Error('Another desktop’s project reached the model')
      if (request.lastUserText.includes('Recall project')) {
        if (!history.includes(`Remember ${project}`) || !history.includes(`Recorded ${project}`)) throw Error('Missing original turn')
        return { text: `Recalled ${project}` }
      }
      if (!request.lastUserText.includes(`Remember ${project}`)) throw Error('Unexpected initial turn')
      return { text: `Recorded ${project}` }
    })
    const aiSource = { provider: 'openai', apiKey: 'local-scripted-endpoint', apiUrl: model.url, model: 'gpt-4o' }
    await withAcceptanceApp({ model, aiSource, sdkEngine: 'halo', productConfigPath, electronEnvironment }, async session => {
      await use(await pair(session, relay, page, name, project))
    }, info)
  } finally { await model.close() }
}

async function select(page: Page, relay: RelayHarness, target: Desktop, other: Desktop, previous?: string) {
  await page.goto(relay.url + 'relay/manage')
  await page.locator('li button:enabled').filter({ hasText: target.name }).first().click()
  const session = 'meta[name=halo-session]:not([content=""])'
  await page.waitForSelector(`input[type=password],${session}`, { state: 'attached' })
  const password = page.locator('input[type=password]')
  if (await password.count()) {
    await password.fill(target.password)
    await password.press('Enter')
  }
  await page.waitForSelector(session, { state: 'attached' })
  const marker = await relay.marker(page)
  if (!marker) throw Error('Missing document session')
  const spaces = (token: string) => page.request.get(relay.url + 'api/spaces', { headers: { Authorization: `Bearer ${token}` } })
  const current = await spaces(marker)
  expect(current.status()).toBe(200)
  const body = await current.text()
  expect(body).toContain(target.space)
  expect(body).not.toContain(other.space)
  if (previous) expect((await spaces(previous)).status()).toBe(401)
  await expect(page.getByText(target.name, { exact: true }).first()).toBeVisible()
  await expect(page.locator('textarea:visible').first()).toBeVisible({ timeout: 20000 })
  await page.keyboard.press('Escape')
  await expect(page.locator('body')).not.toContainText(other.project)
  return marker
}

async function conversations(desktop: Desktop) {
  const result = await desktop.window.evaluate(id => (globalThis as unknown as DesktopWindow).halo.listConversations(id), desktop.space)
  if (!result.success) throw Error('Cannot list stored conversations')
  return result.data as Array<{ id: string }>
}

async function send(page: Page, desktop: Desktop, original?: string) {
  const message = original ? 'Recall project' : `Remember ${desktop.project}`
  const reply = `${original ? 'Recalled' : 'Recorded'} ${desktop.project}`
  const button = page.locator('[data-onboarding="send-button"]')
  // Desktop persistence can precede the Web client selecting the conversation and remounting its composer.
  const sidebar = page.getByTitle('Drag to resize width', { exact: true }).locator('..')
  await expect(sidebar.locator('[aria-current="true"]')).toBeVisible()
  await page.locator('textarea:visible').first().fill(message)
  await button.click()
  await expect(page.getByText(reply).first()).toBeVisible({ timeout: 45000 })
  let id = ''
  await expect.poll(async () => {
    for (const row of await conversations(desktop)) {
      const { messages } = await readAcceptanceConversation(desktop.window, desktop.space, row.id)
      if (messages.at(-1)?.content.includes(reply)) {
        id = row.id
        return messages.map(m => [m.role, m.content])
      }
    }
    return []
  }, { timeout: 15000 }).toEqual([
    ['user', `Remember ${desktop.project}`], ['assistant', `Recorded ${desktop.project}`],
    ...(original ? [['user', message], ['assistant', reply]] : []),
  ])
  if (original) expect(id).toBe(original)
  return id
}

test('resume the original conversation after switching relay desktops', acceptance('relay.browser.chat-switch'), async ({}, info) => {
  test.setTimeout(240000)
  const relay = await launchRelayHarness()
  try {
    if (!relay.trust) throw Error('Native desktop TLS requires TEST_CA')
    const browser = await chromium.launch({ channel: 'chrome' })
    try {
      const context = await browser.newContext({ locale: 'en-US', viewport: { width: 1366, height: 900 } })
      await context.addCookies([{ name: 'dev_user', value: 'fixture', url: relay.url }])
      const page = await context.newPage()
      const first = `Apollo-${randomUUID().slice(0, 8)}`, second = `Mars-${randomUUID().slice(0, 8)}`
      await withDesktop(relay, page, info, 'exclusive', 'Desktop A', first, second, async a => {
        await withDesktop(relay, page, info, 'runtime', 'Desktop B', second, first, async b => {
          const ma = await select(page, relay, a, b)
          const ca = await send(page, a)
          const mb = await select(page, relay, b, a, ma)
          const cb = await send(page, b)
          await select(page, relay, a, b, mb)
          const recorded = page.getByText(`Recorded ${first}`).first()
          if (!await recorded.isVisible()) await page.getByText(`Remember ${first}`).first().click()
          await expect(recorded).toBeVisible()
          await send(page, a, ca)
          expect((await conversations(a)).some(row => row.id === cb)).toBe(false)
          expect((await conversations(b)).some(row => row.id === ca)).toBe(false)
          const stored = await readAcceptanceConversation(b.window, b.space, cb)
          expect(stored.messages.map(m => m.content)).toEqual([`Remember ${second}`, `Recorded ${second}`])
          await info.attach('resumed-chat', { body: await page.screenshot(), contentType: 'image/png' })
        })
      })
    } finally { await browser.close() }
  } finally { await relay.stop() }
})
