import { createServer, type RequestListener } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import { networkInterfaces } from 'node:os'
import { writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import type { HaloAPI } from '../../../src/preload'
import type { HaloConfig } from '../../../src/renderer/types'
import {
  test, expect, managementAcceptance, seedManagedConversation, openManagedConversation,
  readManagedConversation,
} from '../fixtures/acceptance-management'
import { navigateToSettings } from '../fixtures/helpers'

test.setTimeout(90000)

async function configuration(page: Page) {
  const result = await page.evaluate(() => (window as unknown as { halo: HaloAPI }).halo.getConfig())
  expect(result.success).toBe(true)
  return result.data as HaloConfig
}

test('appearance choices survive restart and changing them preserves the current unsent draft', managementAcceptance('settings.preferences.appearance'), async ({ managementApp, window }) => {
  const conversation = await seedManagedConversation(window, 'halo-temp', 'Preference history', [
    { role: 'user', content: 'Keep this saved preference-test question.' },
    { role: 'assistant', content: 'Keep this saved preference-test answer.' },
  ])
  await window.reload()
  await openManagedConversation(window, conversation.title)
  const draft = 'This unsent draft belongs to the current conversation.'
  await window.locator('textarea').fill(draft)
  await navigateToSettings(window)
  const appearance = window.locator('#appearance')
  await appearance.scrollIntoViewIfNeeded()
  await appearance.getByRole('button', { name: 'Light', exact: true }).click()
  await expect(window.locator('html')).toHaveClass(/\blight\b/)
  await expect.poll(async () => (await configuration(window)).appearance.theme).toBe('light')

  const scale = appearance.getByRole('slider', { name: 'Display Size', exact: true })
  await expect(scale).toHaveValue('1')
  await scale.focus()
  await scale.press('ArrowRight')
  await expect(scale).toHaveValue('1.1')
  await expect.poll(() => window.evaluate(async () => (await (window as unknown as { halo: HaloAPI }).halo.getDisplayScale()).data)).toBe(1.1)
  const native = await managementApp.app.browserWindow(window)
  expect(await native.evaluate(browserWindow => browserWindow.webContents.getZoomFactor())).toBeCloseTo(1.1)
  await native.dispose()

  await appearance.locator('select').selectOption('zh-CN')
  await expect(appearance.getByRole('heading', { name: '外观', exact: true })).toBeVisible()
  await window.locator('nav').getByRole('button', { name: '会话', exact: true }).click()
  await expect(window.locator('textarea')).toHaveValue(draft)
  expect((await readManagedConversation(window, 'halo-temp', conversation.id)).messages).toEqual(conversation.messages)

  const reopened = await managementApp.restart()
  await reopened.getByRole('button', { name: '设置', exact: true }).click()
  const restored = reopened.locator('#appearance')
  await restored.scrollIntoViewIfNeeded()
  await expect(restored.locator('select')).toHaveValue('zh-CN')
  await expect(restored.getByRole('heading', { name: '外观', exact: true })).toBeVisible()
  await expect(restored.locator('input[type="range"]')).toHaveValue('1.1')
  await expect(reopened.locator('html')).toHaveClass(/\blight\b/)
  expect((await configuration(reopened)).appearance.theme).toBe('light')
  const restoredNative = await managementApp.app.browserWindow(reopened)
  expect(await restoredNative.evaluate(browserWindow => browserWindow.webContents.getZoomFactor())).toBeCloseTo(1.1)
  await restoredNative.dispose()
  expect((await readManagedConversation(reopened, 'halo-temp', conversation.id)).messages).toEqual(conversation.messages)
})

test('invalid proxy input reports the reason and preserves the last saved route across restart', managementAcceptance('settings.network.validation'), async ({ managementApp, window }) => {
  const sockets = new Set<Socket>()
  const proxy = createServer((_request, response) => { response.writeHead(502).end('Isolated acceptance proxy') })
  proxy.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)) })
  proxy.on('connect', (_request, socket) => { socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n') })
  await new Promise<void>((resolve, reject) => { proxy.once('error', reject); proxy.listen(0, '127.0.0.1', resolve) })
  const address = proxy.address()
  if (!address || typeof address === 'string') throw new Error('The isolated proxy has no TCP address')
  const saved = `http://127.0.0.1:${address.port}`
  try {
    await navigateToSettings(window)
    const system = window.locator('#system')
    await system.scrollIntoViewIfNeeded()
    const proxyInput = system.getByPlaceholder('http://127.0.0.1:1087', { exact: true })
    await proxyInput.fill(saved)
    await proxyInput.press('Enter')
    await expect.poll(async () => (await configuration(window)).network?.proxy).toBe(saved)
    for (const [value, error] of [
      ['ftp://127.0.0.1:21', 'Unsupported protocol. Use http://, https://'],
      ['not a proxy URL', 'Invalid proxy URL. Example: http://127.0.0.1:1087'],
    ]) {
      await proxyInput.fill(value)
      await proxyInput.press('Enter')
      await expect(system.getByText(error, { exact: true })).toBeVisible()
      expect((await configuration(window)).network?.proxy).toBe(saved)
    }
    const reopened = await managementApp.restart()
    await navigateToSettings(reopened)
    await expect(reopened.locator('#system').getByPlaceholder('http://127.0.0.1:1087', { exact: true })).toHaveValue(saved)
    expect((await configuration(reopened)).network?.proxy).toBe(saved)
  } finally {
    for (const socket of sockets) socket.destroy()
    proxy.closeAllConnections()
    await new Promise<void>((resolve, reject) => proxy.close(error => error ? reject(error) : resolve()))
  }
})

async function isolatedProxy() {
  const sockets = new Set<Socket>()
  const proxy = createServer((_request, response) => { response.writeHead(502).end('Isolated acceptance proxy') })
  proxy.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)) })
  await new Promise<void>((resolve, reject) => { proxy.once('error', reject); proxy.listen(0, '127.0.0.1', resolve) })
  const address = proxy.address()
  if (!address || typeof address === 'string') throw new Error('The isolated proxy has no TCP address')
  return {
    url: `http://127.0.0.1:${address.port}`,
    address: `127.0.0.1:${address.port}`,
    async close() {
      for (const socket of sockets) socket.destroy()
      proxy.closeAllConnections()
      await new Promise<void>((resolve, reject) => proxy.close(error => error ? reject(error) : resolve()))
    },
  }
}

test('the proxy-only switch for Claude and ChatGPT sits in the folded more-proxy-settings group, shows the route in use and survives restart', managementAcceptance('settings.proxy-guard.switch'), async ({ managementApp, window }) => {
  const proxy = await isolatedProxy()
  try {
    await navigateToSettings(window)
    const system = window.locator('#system')
    await system.scrollIntoViewIfNeeded()
    const proxyInput = system.getByPlaceholder('http://127.0.0.1:1087', { exact: true })
    await proxyInput.fill(proxy.url)
    await proxyInput.press('Enter')
    await expect(system.getByRole('status').filter({ hasText: `Connecting through your proxy ${proxy.address}` })).toBeVisible()

    const advanced = system.getByRole('button', { name: /^More proxy settings/ })
    await expect(advanced).toHaveAttribute('aria-expanded', 'false')
    await expect(system.getByRole('switch', { name: 'Block direct AI connections' })).toHaveCount(0)
    await advanced.click()
    const guard = system.getByRole('switch', { name: 'Block direct AI connections' })
    await expect(guard).toHaveAttribute('aria-checked', 'false')
    await guard.click()
    await expect(guard).toHaveAttribute('aria-checked', 'true')
    await expect.poll(async () => (await configuration(window)).network?.requireProxyForOAuth).toBe(true)
    await advanced.click()
    await expect(advanced).toHaveAttribute('aria-expanded', 'false')

    const reopened = await managementApp.restart()
    await navigateToSettings(reopened)
    const restored = reopened.locator('#system')
    await restored.scrollIntoViewIfNeeded()
    await restored.getByRole('button', { name: /^More proxy settings/ }).click()
    await expect(restored.getByRole('switch', { name: 'Block direct AI connections' })).toHaveAttribute('aria-checked', 'true')
    expect((await configuration(reopened)).network?.requireProxyForOAuth).toBe(true)
  } finally {
    await proxy.close()
  }
})

test('with the proxy-only switch on, signing in to Claude is refused without a usable proxy and proceeds with one', managementAcceptance('settings.proxy-guard.login'), async ({ managementApp, window }) => {
  const proxy = await isolatedProxy()
  try {
    await navigateToSettings(window)
    // "*" sends every address direct, which is deterministic whatever proxy the test machine itself uses.
    await window.evaluate(() => (window as unknown as { halo: HaloAPI }).halo.setConfig({ network: { noProxy: '*', requireProxyForOAuth: true } }))
    await window.reload()
    await navigateToSettings(window)
    const aiModel = window.locator('#ai-model')
    await aiModel.getByRole('button', { name: /^Claude Claude Pro/ }).click()
    const refusal = aiModel.getByRole('alert').filter({ hasText: 'connect only through a proxy' })
    await expect(refusal).toContainText('this address is on the list that skips the proxy')
    await expect(aiModel.getByRole('button', { name: 'Open Login Window', exact: true })).toHaveCount(0)
    expect(managementApp.app.windows()).toHaveLength(1)

    await refusal.getByRole('button', { name: 'Open proxy settings', exact: true }).click()
    const system = window.locator('#system')
    await expect(system.getByRole('switch', { name: 'Block direct AI connections' })).toHaveAttribute('aria-checked', 'true')

    await window.evaluate(proxyUrl => (window as unknown as { halo: HaloAPI }).halo.setConfig({ network: { proxy: proxyUrl, noProxy: undefined } }), proxy.url)
    await expect.poll(async () => (await configuration(window)).network?.proxy).toBe(proxy.url)
    await aiModel.scrollIntoViewIfNeeded()
    await aiModel.locator('[data-ai-provider-row="claude"]').getByRole('button', { name: 'Try again', exact: true }).click()
    await expect(aiModel.getByRole('button', { name: 'Open Login Window', exact: true })).toBeVisible()
    await aiModel.getByRole('button', { name: 'Cancel', exact: true }).click()
  } finally {
    await proxy.close()
  }
})

test('browser cleanup cancels safely and then clears shared login data while preserving other sessions and Halo work', managementAcceptance('settings.safety.clear-browser'), async ({ managementApp, window }) => {
  const conversation = await seedManagedConversation(window, 'halo-temp', 'Browser cleanup history', [
    { role: 'user', content: 'This saved Halo history is unrelated to website logins.' },
    { role: 'assistant', content: 'Keep this history after clearing the shared browser.' },
  ])
  const file = join(managementApp.profile, '.halo/temp/artifacts', 'browser-cleanup-control.txt')
  writeFileSync(file, 'Unrelated workspace file.\n')
  const url = 'https://acceptance.invalid/'
  const partitions = ['persist:browser', 'persist:acceptance-control']
  await managementApp.app.evaluate(async ({ session }, { partitions, url }) => {
    for (const partition of partitions) {
      const store = session.fromPartition(partition)
      await store.cookies.set({ url, name: 'acceptance-login', value: partition, expirationDate: Math.floor(Date.now() / 1000) + 3600 })
      await store.cookies.flushStore()
    }
  }, { partitions, url })
  const cookies = () => managementApp.app.evaluate(async ({ session }, { partitions, url }) => Promise.all(partitions.map(async partition => ({
    partition, values: (await session.fromPartition(partition).cookies.get({ url, name: 'acceptance-login' })).map(cookie => cookie.value),
  }))), { partitions, url })
  const initial = await cookies()
  expect(initial).toEqual(partitions.map(partition => ({ partition, values: [partition] })))
  await navigateToSettings(window)
  const system = window.locator('#system')
  await system.scrollIntoViewIfNeeded()
  await system.getByRole('button', { name: 'Clear browser data', exact: true }).click()
  const confirm = window.getByRole('alertdialog', { name: 'Clear browser data?', exact: true })
  await expect(confirm).toContainText('ALL shared browser site logins')
  await expect(confirm).toContainText('Halo data and other browser sessions are kept')
  await confirm.getByRole('button', { name: 'Cancel', exact: true }).click()
  expect(await cookies()).toEqual(initial)
  await system.getByRole('button', { name: 'Clear browser data', exact: true }).click()
  await confirm.getByRole('button', { name: 'Clear browser data', exact: true }).click()
  await expect(system.getByText('Browser data cleared.', { exact: true })).toBeVisible()
  const cleared = [{ partition: partitions[0], values: [] }, { partition: partitions[1], values: [partitions[1]] }]
  await expect.poll(cookies).toEqual(cleared)
  expect((await readManagedConversation(window, 'halo-temp', conversation.id)).messages).toEqual(conversation.messages)
  expect(readFileSync(file, 'utf8')).toBe('Unrelated workspace file.\n')
  const reopened = await managementApp.restart()
  expect(await cookies()).toEqual(cleared)
  expect((await readManagedConversation(reopened, 'halo-temp', conversation.id)).messages).toEqual(conversation.messages)
  expect(readFileSync(file, 'utf8')).toBe('Unrelated workspace file.\n')
})

/** A private-range IPv4 address of this machine, where the gateway under test listens. */
function privateNetworkAddress(): string | undefined {
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv4' && !entry.internal && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(entry.address)) return entry.address
    }
  }
  return undefined
}

async function listeningStub(handler: RequestListener) {
  const sockets = new Set<Socket>()
  const server = createServer(handler)
  server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)) })
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '0.0.0.0', resolve) })
  return {
    port: (server.address() as AddressInfo).port,
    async close() {
      for (const socket of sockets) socket.destroy()
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    },
  }
}

const GATEWAY_KEY = 'acceptance-private-range-key'
const GATEWAY_MODELS = JSON.stringify({ object: 'list', data: [{ id: 'acceptance-model', object: 'model', owned_by: 'local' }] })

/** Enters the Settings proxy the way a person does and opens the group that explains the skip list. */
async function enterSettingsProxy(window: Page, proxyUrl: string, address: string) {
  await navigateToSettings(window)
  const system = window.locator('#system')
  await system.scrollIntoViewIfNeeded()
  const proxyInput = system.getByPlaceholder('http://127.0.0.1:1087', { exact: true })
  await proxyInput.fill(proxyUrl)
  await proxyInput.press('Enter')
  await expect(system.getByRole('status').filter({ hasText: `Connecting through your proxy ${address}` })).toBeVisible()
  await system.getByRole('button', { name: /^More proxy settings/ }).click()
  return system
}

/** The model-list request the account form makes, through the application's own route. */
function fetchGatewayModels(window: Page, address: string, port: number) {
  return window.evaluate(async ([key, url]) => {
    const result = await (window as unknown as { halo: HaloAPI }).halo.fetchModels(key, url)
    return result as { success: boolean; data?: { models: Array<{ id: string }> } }
  }, [GATEWAY_KEY, `http://${address}:${port}/v1`])
}

test.describe('private-network addresses and the Settings proxy', () => {
  const lan = privateNetworkAddress()
  test.skip(!lan, 'This machine has no private-range network address to host the gateway')

  for (const kind of ['public-address', 'hostname'] as const) {
    test(`a gateway on a private address is reached directly while the proxy is a ${kind}`, managementAcceptance('settings.network.private-ranges.internet-proxy', { proxy: kind }), async ({ window }) => {
      const seen: Array<{ url?: string; authorization?: string }> = []
      const gateway = await listeningStub((request, response) => {
        seen.push({ url: request.url, authorization: request.headers.authorization })
        response.writeHead(200, { 'content-type': 'application/json' }).end(GATEWAY_MODELS)
      })
      try {
        // Nothing answers at either address; a request routed through it would fail.
        const proxy = kind === 'public-address'
          ? { url: 'http://203.0.113.9:3128', address: '203.0.113.9:3128' }
          : { url: 'http://proxy.acceptance.invalid:3128', address: 'proxy.acceptance.invalid:3128' }
        const system = await enterSettingsProxy(window, proxy.url, proxy.address)
        await expect(system.getByText('Private-network addresses (10.x, 172.16–31.x, 192.168.x) also skip it, unless the proxy is entered as an IP address on this computer or your private network.')).toBeVisible()

        const result = await fetchGatewayModels(window, lan!, gateway.port)

        expect(result.success).toBe(true)
        expect(result.data?.models.map(model => model.id)).toEqual(['acceptance-model'])
        expect(seen).toEqual([{ url: '/v1/models', authorization: `Bearer ${GATEWAY_KEY}` }])
      } finally {
        await gateway.close()
      }
    })
  }

  for (const kind of ['loopback', 'private-address'] as const) {
    test(`a gateway on a private address is still sent to a ${kind} proxy`, managementAcceptance('settings.network.private-ranges.local-proxy', { proxy: kind }), async ({ window }) => {
      const direct: string[] = []
      const proxied: string[] = []
      const gateway = await listeningStub((request, response) => {
        direct.push(request.url ?? '')
        response.writeHead(200, { 'content-type': 'application/json' }).end(GATEWAY_MODELS)
      })
      // The proxy answers for the gateway itself, so what it saw is what the application sent it.
      const proxy = await listeningStub((request, response) => {
        proxied.push(request.url ?? '')
        response.writeHead(200, { 'content-type': 'application/json' }).end(GATEWAY_MODELS)
      })
      try {
        const host = kind === 'loopback' ? '127.0.0.1' : lan!
        await enterSettingsProxy(window, `http://${host}:${proxy.port}`, `${host}:${proxy.port}`)

        const result = await fetchGatewayModels(window, lan!, gateway.port)

        expect(result.success).toBe(true)
        expect(proxied).toEqual([`http://${lan}:${gateway.port}/v1/models`])
        expect(direct).toEqual([])
      } finally {
        await proxy.close()
        await gateway.close()
      }
    })
  }
})
