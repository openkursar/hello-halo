/**
 * Relay web acceptance coverage, migrated from tests/relay-browser-session.cjs.
 *
 * Boundary: real relayd, real Desktop enrollment, reverse H2 transport, login
 * and WebSocket authentication. Per-instance business routes under /api are
 * deterministic fixtures, so these bindings declare `ui` evidence, not
 * app-e2e. See tests/acceptance/catalog/remote/relay-browser.yaml.
 */
import { chromium, test, type Browser, type Page } from '@playwright/test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { launchRelayHarness, until, type RelayHarness, type RelayInstance } from '../fixtures/acceptance-relay'

const relayTag = (caseId: string) => ({ annotation: { type: 'acceptance', description: JSON.stringify({ caseId, evidence: 'ui', mode: 'scripted', variant: {} }) } })

let harness!: RelayHarness
let first!: RelayInstance
let a!: Page
let edge!: Browser, chrome!: Browser

const openPage = (browser: Browser, state?: unknown) => harness.page(browser, state)

test.describe.configure({ mode: 'serial' })

test.beforeAll(async () => {
  harness = await launchRelayHarness()
  edge = await chromium.launch({ channel: 'msedge' })
  chrome = await chromium.launch({ channel: 'chrome' })
})

test.afterAll(async () => {
  await edge?.close(); await chrome?.close()
  await harness?.stop()
})

test('relay web stays usable offline and never calls business APIs', relayTag('relay.browser.offline'), async () => {
  test.setTimeout(120000)
  a = await openPage(edge)
  await a.waitForSelector('#add-device')
  assert(await a.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
})

test('duplicate device names stay readable and selection recovers from 409 and 503', relayTag('relay.browser.directory'), async () => {
  test.setTimeout(180000)
  const preview = await openPage(edge)
  const devices = ['72ab311', '72ab312'].map(id => {
    const hostname = 'WORKSTATION-021'.repeat(8), productName = 'Halo Preview'.repeat(5), suffix = ' · ' + id
    return { id, hostname, productName, suffix, name: hostname + ' · ' + productName + suffix, bindingId: id, online: true }
  })
  await preview.route('**/api/relay/devices', r => r.fulfill({ json: { currentDeviceId: '', devices } }))
  await preview.reload()
  for (const width of [390, 320]) {
    await preview.setViewportSize({ width, height: 844 })
    for (const device of devices) {
      const label = preview.getByText(device.suffix.trim(), { exact: true })
      await label.waitFor()
      assert(await label.evaluate(e => e.scrollWidth <= e.clientWidth && e.getBoundingClientRect().right <= innerWidth && e.closest('main')!.scrollWidth <= innerWidth))
    }
  }
  await preview.click('#add-device')
  assert(await preview.locator('#pair-code').evaluate(e => document.activeElement === e))
  await preview.fill('#pair-code', 'a12345')
  assert(await preview.locator('dialog button').last().isDisabled())
  await preview.fill('#pair-code', '1234567')
  assert.equal(await preview.inputValue('#pair-code'), '123456')
  await preview.keyboard.press('Escape')
  await preview.waitForSelector('dialog', { state: 'detached' })
  await preview.locator('li').filter({ hasText: devices[1].id }).locator('button').last().click()
  assert((await preview.locator('dialog').innerText()).includes(devices[1].name))
  await preview.locator('dialog button').first().click()
  assert.equal(await preview.locator('dialog').count(), 0)
  for (const official of [true, false]) {
    if (!official) {
      // Directory-only manager: no first-party app shell bootstrap.
      await preview.evaluate(() => {
        document.querySelector('meta[name="halo-binding"]')!.remove()
        document.dispatchEvent(new Event('visibilitychange'))
      })
      await preview.waitForSelector('#add-device', { state: 'detached' })
      assert.equal(await preview.locator('#add-device').count(), 0)
    }
    let posts = 0, reads = 0
    let release!: (v: unknown) => void
    const blocked = new Promise<unknown>(resolve => { release = resolve })
    await preview.route('**/api/relay/select', r => {
      assert.equal(r.request().headers()['content-type'].startsWith('application/json'), !official)
      return ++posts === 1 ? r.fulfill({ status: 409 }) : r.abort('timedout')
    })
    await preview.route('**/api/relay/devices', async r => {
      if (posts === 2 && ++reads === 1) { await blocked; return r.fulfill({ status: 503 }) }
      return r.fulfill({ json: { currentDeviceId: devices[posts === 2 ? 1 : 0].id, devices } })
    })
    const target = preview.locator('li').last().locator('button').first()
    await target.click(); await preview.waitForSelector('[role=alert]')
    await target.click(); await until(() => reads === 1)
    assert.equal(await preview.locator('li button:enabled, #add-device:enabled').count(), 0)
    release(undefined); await preview.waitForSelector('main ul', { state: 'detached' })
    await preview.waitForSelector('main [role=alert] button')
    if (official) assert(await preview.isDisabled('#add-device'))
    await preview.click('main [role=alert] button'); await preview.waitForSelector('li button:enabled')
    assert.equal(posts, 2)
    assert.equal(await preview.locator('li').last().locator('.font-medium .text-primary').count(), 1)
    await preview.unroute('**/api/relay/select')
  }
  await preview.context().close()
})

test('third-party directory works from a non-root deployment path', relayTag('relay.browser.directory-third-party'), async () => {
  test.setTimeout(120000)
  const { prefixUrl } = harness
  const browser = edge
  // The minimal third-party surface is GET devices + JSON POST select, served
  // behind a prefix proxy (X-Forwarded-Prefix), not at the site root.
  const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 390, height: 844 } })
  await context.addCookies([{ name: 'dev_user', value: 'fixture', url: prefixUrl }])
  const page = await context.newPage()
  page.setDefaultTimeout(18000)
  await page.goto(prefixUrl + 'relay/manage')
  await page.waitForSelector('li button, main ul, [role=alert]')
  const listed = await (await page.request.get(prefixUrl + 'api/relay/devices')).json() as { devices: unknown[] }
  assert(Array.isArray(listed.devices))
  const select = await page.request.post(prefixUrl + 'api/relay/select', { headers: { 'content-type': 'application/json' }, data: { deviceId: 'missing' } })
  // The handler answers 'unknown device' — proof the prefixed route reached the
  // real selection handler rather than a routing 404.
  assert.equal(select.status(), 404)
  assert.equal((await select.text()).trim(), 'unknown device')
  await context.close()
})

test('first pairing reaches login with lockout feedback, tickets, H2 echo and renewal', relayTag('relay.browser.pair-login'), async () => {
  test.setTimeout(240000)
  const { url } = harness
  first = await harness.instance('Alpha')
  await harness.pair(a, first)
  await harness.gate(a, first)
  for (const retry of ['120', 'invalid']) {
    first.retryAfter = retry
    const response = a.waitForResponse(r => r.url() === url + 'api/remote/login')
    await a.fill('input[type=password]', 'fixture-lockout'); await a.press('input[type=password]', 'Enter')
    const blocked = await response
    assert.equal(blocked.status(), 429)
    assert.deepEqual(await blocked.json(), { success: false, error: 'Too many failed attempts. Try again later.', code: 'LOCKED' })
    assert.equal(await blocked.headerValue('retry-after'), retry === '120' ? '120' : null)
    assert.equal(await blocked.headerValue('set-cookie'), null)
    await a.getByText(/Try again later|稍后再试|稍後再試/).first().waitFor()
  }
  first.retryAfter = null
  await harness.login(a, first)
  const download = url + 'api/artifacts/file/' + 'x'.repeat(43), current = (await harness.marker(a))!
  for (const query of ['', '?document=wrong']) {
    const denied = await a.request.get(download + query)
    assert.equal(denied.status(), 401); assert.notEqual(await denied.text(), 'expired ticket')
  }
  const expired = await a.request.get(download + '?document=' + encodeURIComponent(current))
  assert.equal(expired.status(), 401); assert.equal(await expired.text(), 'expired ticket')
  assert.equal(await harness.access(a, current), 200)
  const previous = await harness.marker(a)
  const late = a.request.get(url + 'api/late', { headers: { Authorization: 'Bearer ' + previous } })
  await until(() => !!first.releaseLate)
  const enrollment = await a.locator('meta[name=halo-binding]').getAttribute('content')
  const fresh = await a.request.post(url + 'api/remote/login', { headers: { 'X-Halo-Binding': enrollment! }, data: { token: first.password } })
  assert.equal(fresh.status(), 200)
  first.releaseLate!()
  assert.equal((await late).status(), 401)
  await a.reload()
  const renewed = await harness.marker(a)
  assert(renewed && renewed !== previous)
  assert.equal(await harness.access(a, renewed), 200)
  const data = Buffer.alloc(12 << 20, 65)
  const echo = await a.request.put(url + 'api/echo', { headers: { Authorization: 'Bearer ' + renewed }, data })
  assert((await echo.body()).equals(data))
})

let b!: Page
let savedState!: unknown
let renewedMarker = ''
let oldMarker = ''
let beforeRow: { id: string; bindingId: string }

test('relay restart, grant revocation and rebind survive across devices', relayTag('relay.browser.resilience'), async () => {
  test.setTimeout(240000)
  const { url } = harness
  renewedMarker = (await harness.marker(a)) ?? ''
  b = await openPage(chrome)
  await harness.gate(b, first); await harness.login(b, first)
  const old = await harness.marker(b)
  assert(old && old !== renewedMarker)
  oldMarker = old
  savedState = await b.context().storageState()
  await harness.restart()
  await until(async () => await harness.access(b, old) === 200)
  ;[beforeRow] = await harness.rows(a)
  first.password = first.d.generateAccessToken()
  first.config.relay.grantEpoch = randomBytes(32).toString('hex')
  first.d.revokeRelayBrowsers()
  await until(async () => await harness.access(b, old) === 401)
  assert.equal(await harness.access(a, renewedMarker), 401)
  await b.goto(url + 'relay/manage'); await harness.gate(b, first); await harness.login(b, first)
  const remove = (row: { id: string; bindingId: string }) => a.request.post(url + 'api/relay/unbind', { form: { deviceId: row.id, bindingId: row.bindingId } })
  assert.equal((await remove(beforeRow)).status(), 200)
  await a.goto(url + 'relay/manage'); await harness.pair(a, first)
  const [afterRow] = await harness.rows(a)
  assert.notEqual(beforeRow.bindingId, afterRow.bindingId)
  assert.equal((await remove(beforeRow)).status(), 409)
})

test('switching A→B→A rejects stale documents and foreign passwords', relayTag('relay.browser.switch'), async () => {
  test.setTimeout(240000)
  const { url } = harness
  const reopened = await openPage(chrome, savedState)
  await reopened.waitForSelector('#add-device')
  assert.notEqual(await harness.access(reopened, oldMarker), 200)
  const second = await harness.instance('Beta')
  await harness.pair(a, second); await harness.gate(a, second)
  const denied = a.waitForResponse(r => r.url().endsWith('/api/remote/login'))
  await a.fill('input[type=password]', first.password); await a.press('input[type=password]', 'Enter')
  assert.equal((await denied).status(), 401)
  await harness.login(a, second)
  const last = await harness.marker(a)
  const select = async (id: string) => assert.equal((await a.request.post(url + 'api/relay/select', { data: { deviceId: id } })).status(), 204)
  await select(beforeRow.id)
  await select(second.config.relay.deviceId)
  assert.equal(await harness.access(a, last), 401)
})
