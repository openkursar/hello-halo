import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { terminalProbe, parseProbe } from '../fixtures/cli-tools-entries'
import { writePackage } from '../../unit/services/cli-tools/helpers'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ElectronApplication, Locator, Page, TestInfo } from '@playwright/test'
import type { HaloAPI } from '../../../src/preload'
import { acceptance, expect, sendAcceptanceMessage, test, type AcceptanceApp } from '../fixtures/acceptance-app'
import { navigateToChat, navigateToSettings, setTheme } from '../fixtures/helpers'
import { openManagedConversation } from '../fixtures/acceptance-management'

const mockProduct = fileURLToPath(new URL('../../fixtures/enterprise-identity-mock/product.mock.json', import.meta.url))
const mailProduct = fileURLToPath(new URL('../../fixtures/enterprise-identity-mock/product.mail.mock.json', import.meta.url))
const quotaOnlyProduct = fileURLToPath(new URL('../../fixtures/enterprise-identity-mock/product.quota-only.mock.json', import.meta.url))
const unconfiguredProduct = fileURLToPath(new URL('../../../product.example.json', import.meta.url))
const boundCommand = 'org-bound'
const unboundCommand = 'org-unbound'

function createOrgPresets(profile: string): string {
  const dir = join(profile, 'org-cli-presets')
  mkdirSync(dir, { recursive: true })
  for (const [id, name] of [['example-org.mock-tool', boundCommand], ['example-org.unbound', unboundCommand]]) {
    writePackage(dir, {
      id, commands: [{ name, entry: 'bin/tool.cjs' }],
      payload: { 'bin/tool.cjs': `console.log(process.env.EXAMPLE_ORG_MOCK_TOKEN ? 'credential-present' : 'credential-absent')\n` },
    })
  }
  return dir
}
const capabilityLabels = ['Models', 'Internal systems', 'Mail']
const indicator = (page: Page) => page.getByTestId('org-sign-in-status')
const homeLine = (page: Page) => page.getByTestId('org-sign-in-home-line')
const toolsCard = (page: Page) => page.getByTestId('org-sign-in-popover')
const settingsCard = (page: Page) => page.getByTestId('org-account-card')
const signInOption = (page: Page) => page.getByTestId('org-sign-in-option')
const rows = (list: Locator, status: string) => list.getByTestId('org-capability').and(list.locator(`[data-status="${status}"]`))
const orgCase = (name: string) => ({ annotation: { type: 'acceptance', description: JSON.stringify({ caseId: `settings.organization-sign-in.${name}`, evidence: 'app-e2e', mode: 'none', variant: {} }) } })

function mockEnvironment(restore: boolean, restoreMs?: number) {
  return {
    forProfile: (profile: string) => ({
      HALO_ORG_MOCK_AUTO: 'never',
      HALO_ORG_MOCK_TTL_MS: '1800000',
      HALO_ORG_MOCK_RESTORE: restore ? '1' : '0',
      ...(restoreMs ? { HALO_ORG_MOCK_RESTORE_MS: String(restoreMs) } : {}),
      HALO_ORG_MOCK_CONTROL_FILE: join(profile, 'org-mock-control.json'),
    }),
  }
}

type ControlAction = { action: 'confirm'; method: 'phone' | 'web' } | { action: 'expire'; capability: 'mail' | 'intranet' }
type RenewalWindow = { halo: HaloAPI; renewalResult: ReturnType<HaloAPI['enterpriseIdentitySignIn']> }

async function control(profile: string, action: ControlAction) {
  const { port, token } = JSON.parse(readFileSync(join(profile, 'org-mock-control.json'), 'utf8')) as { port: number; token: string }
  const response = await fetch(`http://127.0.0.1:${port}/control`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(action),
    signal: AbortSignal.timeout(5000),
  })
  const body = await response.json()
  expect(response.status, `Mock action ${action.action}: ${JSON.stringify(body)}`).toBe(200)
  return body
}

function readState(page: Page) {
  return page.evaluate(async () => {
    const result = await (window as unknown as { halo: HaloAPI }).halo.enterpriseIdentityState()
    if (!result.success || !result.data) throw new Error(result.error || 'Missing organization sign-in state')
    return result.data
  })
}

async function openCard(page: Page) {
  const toggle = settingsCard(page).getByRole('button', { name: 'Example Org details' })
  if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click()
  return settingsCard(page)
}

async function signOutFromCard(page: Page) {
  await (await openCard(page)).getByRole('button', { name: 'Sign out', exact: true }).click()
  const dialog = page.getByRole('alertdialog')
  await expect(dialog).toContainText('will stop working until you sign in again.')
  await dialog.getByRole('button', { name: 'Sign out', exact: true }).click()
}

async function openTools(page: Page) {
  await page.keyboard.press('Escape')
  await expect(toolsCard(page)).toHaveCount(0)
  await indicator(page).getByRole('button').click()
  await expect(toolsCard(page)).toBeVisible()
  return toolsCard(page)
}

async function reopenTools(page: Page) {
  await openTools(page)
}

async function expectTouchToggle(page: Page, trigger: Locator) {
  const touch = await page.context().newCDPSession(page)
  try {
    await touch.send('Emulation.setTouchEmulationEnabled', { enabled: true })
    const box = (await trigger.boundingBox())!
    for (const visible of [true, false]) {
      await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }] })
      await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      await expect(trigger).toHaveAttribute('aria-expanded', String(visible))
    }
  } finally {
    await touch.send('Emulation.setTouchEmulationEnabled', { enabled: false })
    await touch.detach()
  }
}

async function openLogin(app: ElectronApplication, open: () => Promise<void>) {
  const previous = app.windows()
  const [login] = await Promise.all([app.waitForEvent('window', { predicate: candidate => !previous.includes(candidate) }), open()])
  await expect(login.getByRole('heading', { name: 'Sign in to Example Org' })).toBeVisible()
  expect(app.windows()).toContain(login)
  return login
}

async function expectComposerRowFits(page: Page) {
  const row = indicator(page).locator('xpath=ancestor::div[contains(@class, "overflow-x-auto")][1]')
  await expect.poll(() => row.evaluate(el => ({ overflow: el.scrollWidth - el.clientWidth, scroll: el.scrollLeft })))
    .toEqual({ overflow: 0, scroll: 0 })
  const knowledge = row.getByRole('button', { name: /Load knowledge bases into this conversation|知识/ }).locator('span').first()
  if (await knowledge.isVisible()) await expect.poll(() => knowledge.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0)
  const toolbar = row.locator('..')
  const fits = await toolbar.evaluate(el => {
    const bounds = el.getBoundingClientRect()
    const controls = [...el.children].flatMap(section => [...section.children])
    return controls.every(control => {
      const rect = control.getBoundingClientRect()
      return rect.width > 0 && rect.left >= bounds.left && rect.right <= bounds.right
    })
  })
  expect(fits).toBe(true)
}

async function screenshotSizes(page: Page, name: string, target: Locator, info: TestInfo, prepare?: () => Promise<void>) {
  const original = page.viewportSize() ?? await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }))
  const evidenceDirectory = process.env.HALO_ORG_SIGN_IN_SCREENSHOTS
  if (evidenceDirectory) mkdirSync(evidenceDirectory, { recursive: true })
  try {
    for (const theme of ['dark', 'light'] as const) {
      await page.emulateMedia({ colorScheme: theme })
      await setTheme(page, theme)
      for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 844 }]) {
        await page.setViewportSize(viewport)
        await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(viewport.width)
        if (viewport.width === 390 && await indicator(page).isVisible()) await expectComposerRowFits(page)
        await prepare?.()
        if (viewport.width === 390 && await indicator(page).isVisible()) await expectComposerRowFits(page)
        if (!await indicator(page).isVisible()) {
          await expect(async () => { await target.scrollIntoViewIfNeeded({ timeout: 2000 }) }).toPass({ timeout: 10000 })
        }
        await expect(target).toBeInViewport()
        const file = `${name}-${theme}-${viewport.width}.png`
        const path = evidenceDirectory ? join(evidenceDirectory, file) : info.outputPath(file)
        await page.screenshot({ path, animations: 'disabled' })
        await info.attach(file, { path, contentType: 'image/png' })
        const fits = await target.evaluate(element => {
          const { left, right, top, bottom } = element.getBoundingClientRect()
          if (left < 0 || right > window.innerWidth || top < 0 || bottom > window.innerHeight) return false
          return [left + 8, right - 8].every(x => element.contains(document.elementFromPoint(x, (top + bottom) / 2)))
            && element.scrollWidth <= element.clientWidth + 1
        })
        expect.soft(fits, `${name} should fit and stay unobscured at ${viewport.width}px in ${theme} mode`).toBe(true)
      }
    }
  } finally {
    await page.setViewportSize(original)
    await page.emulateMedia({ colorScheme: null })
    await setTheme(page, 'dark')
  }
}

/** The first screen stays as in a build without the sign-in: preferences and Continue only. */
async function continuePastPreferences(page: Page, info?: TestInfo) {
  const next = page.getByRole('button', { name: 'Continue', exact: true })
  await expect(next).toBeVisible()
  await expect(page.getByRole('button', { name: /Example Org|organization/i })).toHaveCount(0)
  if (info) await screenshotSizes(page, 'organization-first-run-preferences', next, info)
  await next.click()
}

/**
 * With no AI source at all: one line above the home composer whose link is the
 * sign-in, the model button saying no model is configured, and the model picker
 * offering the model account the sign-in brings above every other source.
 */
async function expectNoModelGuide(acceptanceApp: AcceptanceApp, info: TestInfo) {
  const { window, app } = acceptanceApp
  const line = homeLine(window)
  await expect(line).toBeVisible()
  await expect(line).toContainText('No model available yet.')
  await expect(line.getByTestId('org-sign-in-home-link')).toHaveText('Example Org')
  await screenshotSizes(window, 'home-line-no-model', line, info)

  const modelButton = window.getByRole('button', { name: 'No model configured', exact: true })
  const offer = window.getByTestId('org-model-offer')
  // A width change swaps the dropdown and the phone sheet, so the picker is opened afresh each time.
  const openPicker = async () => {
    await window.keyboard.press('Escape')
    await expect(offer).toHaveCount(0)
    await modelButton.click()
    await expect(offer).toBeVisible()
  }
  await openPicker()
  await expect(offer).toContainText('Example trial models')
  await expect(offer).toContainText('Included with Example Org')
  await expect(offer).toContainText('No setup needed — sign in and start. The same sign-in also opens Workspace tools.')
  await expect(window.getByRole('button', { name: 'Set up another AI source', exact: true })).toBeVisible()
  await screenshotSizes(window, 'model-picker-no-model', offer, info, openPicker)
  await openPicker()
  const login = await openLogin(app, () => offer.getByRole('button', { name: 'Example Org', exact: true }).click())
  await (await app.browserWindow(login)).evaluate(win => win.close())
  await expect(offer.getByRole('button', { name: 'Example Org', exact: true })).toBeEnabled()
  await window.keyboard.press('Escape')
  await expect(offer).toHaveCount(0)

  // Closing the line hides it for good.
  await line.getByRole('button', { name: "Don't show again", exact: true }).click()
  await expect(line).toHaveCount(0)
  const restarted = await acceptanceApp.restart()
  await navigateToChat(restarted)
  await expect(restarted.getByRole('button', { name: 'No model configured', exact: true })).toBeVisible()
  await expect(homeLine(restarted)).toHaveCount(0)
}

test.describe('configured organization', () => {
  test.use({ productConfigPath: mockProduct, electronEnvironment: mockEnvironment(false) })

  test.describe('preselected first-run model', () => {
    const expectedModel = 'gpt-4o-mini'
    test.use({ firstLaunch: 'with-model', selectedModel: expectedModel })
    for (const choice of ['skip', 'confirm'] as const) {
      test(`first conversation uses the selected model after ${choice}`, async ({ acceptanceApp, window, model }, info) => {
        const signIn = window.getByRole('button', { name: /^Example Org/ })
        await continuePastPreferences(window)
        await expect(signIn).toBeVisible()
        const selected = () => {
          const { aiSources, api } = JSON.parse(readFileSync(join(acceptanceApp.profile, '.halo/config.json'), 'utf8'))
          return { current: aiSources.currentId, selected: aiSources.sources.find((s: { id: string }) => s.id === aiSources.currentId)?.model, first: aiSources.sources[0].model, fallback: api.model }
        }
        const before = selected()
        expect(before).toMatchObject({ current: 'acceptance-selected', selected: expectedModel, first: 'gpt-4o' })
        if (choice === 'skip') await window.getByRole('button', { name: 'Skip for now' }).click()
        else {
          await openLogin(acceptanceApp.app, () => signIn.click())
          expect((await control(acceptanceApp.profile, { action: 'confirm', method: 'phone' })).outcome).toBe('succeeded')
        }
        const message = `Check my first local conversation after ${choice}.`
        const reply = 'Your selected model received the message.'
        model.respond(() => ({ text: reply }))
        await sendAcceptanceMessage(window, message)
        await expect(window.locator('.message-assistant').last()).toContainText(reply)
        const wireModels = model.exchanges.filter(x => x.request.lastUserText.includes(message)).map(x => x.request.body.model)
        expect(wireModels.length).toBeGreaterThan(0)
        expect([...new Set(wireModels)]).toEqual([expectedModel])
        expect(selected()).toEqual(before)
        await info.attach('first-turn-model', { body: JSON.stringify({ choice, before, after: selected(), wireModels }), contentType: 'application/json' })
      })
    }
  })

  for (const entry of ['home', 'first-run', 'no-model'] as const) test.describe(entry, () => {
    test.use({ firstLaunch: entry === 'home' ? false : entry === 'no-model' ? 'without-model' : 'with-model' })
    test(`named organization sign-in from ${entry}`, orgCase(entry), async ({ acceptanceApp }, info) => {
      const configFile = join(acceptanceApp.profile, '.halo/config.json')
      const readConfig = () => JSON.parse(readFileSync(configFile, 'utf8'))
      const { window, app, profile } = acceptanceApp
      const selection = () => {
        const { aiSources, api } = readConfig()
        return { id: aiSources.currentId, model: aiSources.sources.find((s: { id: string }) => s.id === aiSources.currentId)?.model, fallback: api.model }
      }
      const before = selection()
      if (entry !== 'no-model') expect(before).toMatchObject({ id: 'acceptance-local', model: 'gpt-4o' })
      const action = entry === 'home' ? toolsCard(window).getByTestId('org-sign-in-action') : window.getByRole('button', { name: /^Example Org/ })
      if (entry !== 'home') await continuePastPreferences(window, entry === 'first-run' ? info : undefined)
      if (entry === 'home') {
        // With a model, the composer entry is the only sign-in prompt on home.
        await expect(indicator(window)).toHaveAttribute('data-tone', 'attention')
        await expect(homeLine(window)).toHaveCount(0)
        await openTools(window)
      }
      await expect(action).toBeVisible()
      if (entry !== 'home') {
        await expect(window.getByText('Select a method to start')).toBeVisible()
        await expect(action).toContainText('One sign-in for Models, Internal systems, and Mail')
        await expect(window.getByText('Example Cloud', { exact: true })).toHaveCount(0)
      }
      await screenshotSizes(window, `organization-${entry}`, action, info, entry === 'home' ? () => reopenTools(window) : undefined)
      // The screenshots resized the window under the card; it is opened afresh to act.
      const choose = async () => {
        if (entry === 'home') await reopenTools(window)
        await action.click()
      }
      const cancelled = await openLogin(app, choose)
      await (await app.browserWindow(cancelled)).evaluate(win => win.close())
      if (entry === 'home') await openTools(window)
      await expect(action).toBeEnabled()
      expect(selection()).toEqual(before)
      if (entry === 'no-model') {
        await window.getByRole('button', { name: 'Skip for now' }).click()
        await expectNoModelGuide(acceptanceApp, info)
      } else {
        await openLogin(app, choose)
        expect((await control(profile, { action: 'confirm', method: 'phone' })).outcome).toBe('succeeded')
        await expect(indicator(window)).toHaveAttribute('data-tone', 'ok')
        await expect(window.locator('textarea').first()).toBeVisible()
      }
      expect(selection()).toEqual(before)
    })
  })

  test('signed-out capabilities are explained without blocking a chat turn', acceptance('settings.organization-sign-in.signed-out'), async ({ acceptanceApp, model, window }, info) => {
    expect(await acceptanceApp.app.evaluate(({ app }) => app.isPackaged)).toBe(false)
    const message = 'Can I chat without signing in to Example Org?'
    const reply = 'Chat still works without organization sign-in.'
    model.respond(() => ({ text: reply }))
    await navigateToChat(window)
    // A model is configured, so the home page says nothing; the entry carries the amber mark.
    await expect(indicator(window)).toHaveAttribute('data-tone', 'attention')
    await expect(indicator(window).getByRole('button')).toHaveAccessibleName('Workspace tools. Not signed in to Example Org')
    await expect(homeLine(window)).toHaveCount(0)
    const trigger = indicator(window).getByRole('button')
    const knowledge = window.getByRole('button', { name: 'Load knowledge bases into this conversation' })
    await knowledge.press('Tab')
    await expect(trigger).toBeFocused()
    await expect(toolsCard(window)).toHaveCount(0)
    await trigger.press('Space')
    await expect(toolsCard(window)).toBeVisible()
    await window.keyboard.press('Tab')
    await expect(toolsCard(window).getByTestId('org-sign-in-action')).toBeFocused()
    await window.keyboard.press('Escape')
    await expect(trigger).toBeFocused()
    await expect(toolsCard(window)).toHaveCount(0)
    await trigger.press('Enter')
    await expect(toolsCard(window)).toBeVisible()
    await window.keyboard.press('Escape')
    await knowledge.focus()
    await expectTouchToggle(window, trigger)
    await sendAcceptanceMessage(window, message)
    await expect(window.locator('.message-assistant').last()).toContainText(reply)
    await expect(indicator(window)).toHaveAttribute('data-tone', 'attention')
    await screenshotSizes(window, 'composer-tools-signed-out', indicator(window), info)
    const card = toolsCard(window)
    await trigger.hover()
    await expect(card).toHaveCount(0)
    await trigger.click()
    await expect(card.getByTestId('org-sign-in-action')).toBeVisible()
    await window.mouse.move(0, 0)
    await expect(card).toBeVisible()
    await trigger.click()
    await expect(card).toHaveCount(0)
    await trigger.click()
    await expect(card).toBeVisible()
    await knowledge.click()
    await expect(card).toHaveCount(0)
    await openTools(window)
    // What the sign-in brings comes from the build's capabilities, listed without a status while signed out.
    await expect(card.getByTestId('org-capability')).toHaveText(capabilityLabels)
    await expect(card).not.toContainText('Not signed in')
    await expect(card).not.toContainText('internal systems and more')
    await expect(card.getByTestId('org-sign-in-action')).toHaveText('Example Org')
    await expect(card).not.toContainText('You can keep chatting without it.')
    await screenshotSizes(window, 'composer-tools-card-signed-out', card, info, () => reopenTools(window))
    // On a phone-width window the card stays inside the chat area, clear of the navigation rail.
    const size = window.viewportSize() ?? await window.evaluate(() => ({ width: globalThis.innerWidth, height: globalThis.innerHeight }))
    await window.setViewportSize({ width: 390, height: 844 })
    await reopenTools(window)
    const [area, box] = [await window.locator('[data-chat-area]').boundingBox(), await card.boundingBox()]
    expect(box!.x).toBeGreaterThanOrEqual(area!.x)
    expect(box!.x + box!.width).toBeLessThanOrEqual(area!.x + area!.width)
    await window.setViewportSize(size)
    await window.keyboard.press('Escape')
    expect(model.exchanges.some(exchange => exchange.request.lastUserText.includes(message))).toBe(true)
    await navigateToSettings(window)
    await expect(settingsCard(window)).toHaveCount(0)
    await expect(signInOption(window)).toContainText('Example Org')
    await expect(signInOption(window)).toContainText('One sign-in for Models, Internal systems, and Mail')
    await expect(window.getByText('Example Cloud', { exact: true })).toHaveCount(0)
    await screenshotSizes(window, 'settings-sign-in-option', signInOption(window), info)
  })

  test('sign-in closes only on resolution, one expiry leaves the rest connected, and sign-out clears access', orgCase('lifecycle'), async ({ acceptanceApp, window }, info) => {
    const { app, profile } = acceptanceApp
    await navigateToChat(window)
    await expect(indicator(window)).toHaveAttribute('data-tone', 'attention')
    // The entry opens its card; the sign-in is the card's one action.
    const login = await openLogin(app, async () => (await openTools(window)).getByTestId('org-sign-in-action').click())
    expect((await control(profile, { action: 'confirm', method: 'phone' })).outcome).toBe('succeeded')
    await expect.poll(() => app.windows().includes(login)).toBe(false)
    await expect(indicator(window)).toHaveAttribute('data-tone', 'ok')
    expect(await readState(window)).toMatchObject({ status: 'active', signingIn: false, account: { displayName: 'Example Member' } })
    const signedInCard = await openTools(window)
    await expect(signedInCard).toContainText('Example Member')
    await expect(rows(signedInCard, 'ready')).toHaveText(capabilityLabels.map(label => `${label}Connected`))
    await expect(signedInCard.getByRole('button', { name: 'Switch sign-in method', exact: true })).toBeEnabled()
    await expect(signedInCard.getByTestId('org-sign-in-action')).toHaveCount(0)
    await window.keyboard.press('Escape')
    await screenshotSizes(window, 'composer-tools-signed-in', indicator(window), info)
    await screenshotSizes(window, 'composer-tools-card-signed-in', signedInCard, info, () => reopenTools(window))
    await window.keyboard.press('Escape')

    await navigateToSettings(window)
    await expect(settingsCard(window)).toHaveAttribute('data-status', 'active')
    await expect(signInOption(window)).toHaveCount(0)
    const details = await openCard(window)
    await expect(rows(details, 'ready')).toHaveText(capabilityLabels.map(label => `${label}Connected`))
    // No model account can be exchanged for in this profile, so a retry says it could not connect.
    const modelAccount = details.getByTestId('org-model-account')
    await expect(modelAccount).toHaveText('Example trial modelsNot connectedRetry')
    await modelAccount.getByRole('button', { name: 'Retry Example trial models', exact: true }).click()
    await expect(modelAccount.getByRole('alert')).toHaveText('Could not connect Example trial models. Please try again later.')
    await expect(modelAccount).toHaveAttribute('data-status', 'not-connected')
    await expect(details).toBeVisible()
    await screenshotSizes(window, 'settings-model-account-retry-failed', details, info)

    // With every capability ready, only the IPC entry point can start a redundant sign-in.
    const renewal = await openLogin(app, () => window.evaluate(() => {
      const context = window as unknown as RenewalWindow
      context.renewalResult = context.halo.enterpriseIdentitySignIn()
    }))
    await window.evaluate(() => {
      const halo = (window as unknown as { halo: HaloAPI }).halo
      const stop = halo.onEnterpriseIdentityChanged(state => {
        if (state.capabilities.some(capability => capability.id === 'mail' && capability.status === 'expired')) {
          stop()
          document.documentElement.dataset.mailExpiryReceived = 'true'
        }
      })
    })
    expect((await control(profile, { action: 'expire', capability: 'mail' })).outcome).toBeNull()
    await expect(window.locator('html')).toHaveAttribute('data-mail-expiry-received', 'true')
    await expect(rows(settingsCard(window), 'expired')).toHaveText(['MailExpired, sign in again'])
    expect(app.windows()).toContain(renewal)
    const whileOpen = await readState(window)
    expect(whileOpen).toMatchObject({ status: 'active', signingIn: true, capabilities: [
      { id: 'model', status: 'ready' }, { id: 'intranet', status: 'ready' }, { id: 'mail', status: 'expired' },
    ] })
    const browserWindow = await app.browserWindow(renewal)
    await browserWindow.evaluate(value => value.close())
    expect(await window.evaluate(() => (window as unknown as RenewalWindow).renewalResult)).toMatchObject({ success: true, data: 'cancelled' })
    await expect.poll(() => app.windows().includes(renewal)).toBe(false)
    expect(await readState(window)).toEqual({ ...whileOpen, signingIn: false })
    await navigateToChat(window)
    await expect(indicator(window)).toHaveAttribute('data-tone', 'attention')
    await expect(indicator(window).getByRole('button')).toHaveAccessibleName('Workspace tools. Example Org: Mail needs signing in again')
    await screenshotSizes(window, 'composer-tools-mail-expired', indicator(window), info)
    const popover = await openTools(window)
    await expect(rows(popover, 'expired')).toHaveText(['MailExpired, sign in again'])
    await expect(rows(popover, 'ready')).toHaveText(['ModelsConnected', 'Internal systemsConnected'])
    await expect(popover.getByTestId('org-sign-in-action')).toHaveText('Sign in again')
    await screenshotSizes(window, 'composer-tools-card-mail-expired', popover, info, () => reopenTools(window))
    await window.keyboard.press('Escape')

    await navigateToSettings(window)
    await expect(settingsCard(window)).toContainText('Mail needs signing in again')
    await expect(rows(await openCard(window), 'expired')).toHaveText(['MailExpired, sign in again'])
    await expect(settingsCard(window).getByTestId('org-account-sign-in')).toBeEnabled()
    await screenshotSizes(window, 'settings-card-mail-expired', settingsCard(window), info)
    await signOutFromCard(window)
    await expect(settingsCard(window)).toHaveCount(0)
    await expect(signInOption(window)).toBeVisible()
    expect(await readState(window)).toMatchObject({ status: 'signed-out', signingIn: false })
    await navigateToChat(window)
    await expect(indicator(window)).toHaveAttribute('data-tone', 'attention')
  })
})

test.describe('a phone-width window in Chinese', () => {
  test.use({ productConfigPath: mockProduct, electronEnvironment: mockEnvironment(false), firstLaunch: 'without-model' })

  test('keeps Knowledge, the sign-in entry and the model beside send without scrolling', orgCase('phone-width'), async ({ window }, info) => {
    await continuePastPreferences(window)
    await window.getByRole('button', { name: 'Skip for now' }).click()
    await expect(homeLine(window)).toBeVisible()
    await window.evaluate(() => localStorage.setItem('halo-locale', 'zh-CN'))
    await window.reload()
    await expect(window.locator('textarea').first()).toBeVisible()
    await expect(homeLine(window)).toContainText('还没有可用的模型。')
    const size = window.viewportSize() ?? await window.evaluate(() => ({ width: globalThis.innerWidth, height: globalThis.innerHeight }))
    await window.setViewportSize({ width: 390, height: 844 })
    try {
      await expect.poll(() => window.evaluate(() => globalThis.innerWidth)).toBe(390)
      // The composer's left controls fit their row, so nothing beside them scrolls away.
      const row = indicator(window).locator('xpath=ancestor::div[contains(@class, "overflow-x-auto")][1]')
      await expect.poll(() => row.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1)
      await expect(indicator(window)).toBeInViewport()
      await expect(window.getByRole('button', { name: '未配置模型', exact: true })).toBeVisible()
    } finally {
      await window.setViewportSize(size)
    }
    await screenshotSizes(window, 'zh-home-line-no-model', homeLine(window), info)
    const card = await openTools(window)
    await expect(card).toContainText('工作工具')
    await screenshotSizes(window, 'zh-composer-tools-card-signed-out', card, info, () => reopenTools(window))
    await window.keyboard.press('Escape')
    const modelButton = window.getByRole('button', { name: '未配置模型', exact: true })
    const offer = window.getByTestId('org-model-offer')
    const openPicker = async () => {
      await window.keyboard.press('Escape')
      await expect(offer).toHaveCount(0)
      await modelButton.click()
      await expect(offer).toBeVisible()
    }
    await openPicker()
    await expect(offer).toContainText('Example Org附带')
    await expect(offer.locator('p')).toHaveText(/登录.*工作工具/)
    await expect(window.getByRole('button', { name: '配置其他 AI 来源', exact: true })).toBeVisible()
    await screenshotSizes(window, 'zh-model-picker-no-model', offer, info, async () => {
      await openPicker()
      if (await window.evaluate(() => innerWidth === 390)) {
        const heading = window.getByRole('heading', { name: '选择模型', exact: true })
        await expect(heading.locator('..').locator('p')).toHaveText('未配置模型')
      }
    })
  })
})

test.describe('mail the sign-in does not include', () => {
  test.use({ productConfigPath: mailProduct, electronEnvironment: mockEnvironment(false) })

  test('is offered to set up by hand, and nothing else is named as missing', orgCase('mail-by-hand'), async ({ acceptanceApp, window }, info) => {
    const { app, profile } = acceptanceApp
    await navigateToChat(window)
    await openLogin(app, async () => (await openTools(window)).getByTestId('org-sign-in-action').click())
    // The web method opens internal systems only.
    expect((await control(profile, { action: 'confirm', method: 'web' })).outcome).toBe('succeeded')
    await expect.poll(async () => Object.fromEntries((await readState(window)).capabilities.map(capability => [capability.id, capability.status])))
      .toEqual({ model: 'missing', intranet: 'ready', mail: 'missing' })
    await expect(indicator(window)).toHaveAttribute('data-tone', 'ok')
    const card = await openTools(window)
    await expect(rows(card, 'ready')).toHaveText(['Internal systemsConnected'])
    await expect(rows(card, 'by-hand')).toHaveText('MailSet up by hand')
    await expect(rows(card, 'missing')).toHaveText(['Models'])
    await expect(card).not.toContainText('Not included')
    await screenshotSizes(window, 'composer-tools-card-mail-by-hand', card, info, () => reopenTools(window))

    await (await openTools(window)).getByRole('button', { name: 'Set up by hand', exact: true }).click()
    // Settings opens at the Email card, ready to fill in.
    await expect(window.locator('#message-channels')).toBeVisible()
    const email = window.locator('#message-channels').getByRole('button', { name: /^Email/ }).first()
    await expect(email).toBeInViewport()
    await screenshotSizes(window, 'settings-email-by-hand', email, info)
    await navigateToSettings(window)
    await expect(settingsCard(window)).toHaveAttribute('data-status', 'active')
    const details = await openCard(window)
    await expect(rows(details, 'by-hand')).toHaveText('MailSet up by hand')
    await expect(details).not.toContainText('Not included')
    await details.getByRole('button', { name: 'Set up by hand', exact: true }).click()
    await expect(email).toBeInViewport()
    await control(profile, { action: 'expire', capability: 'intranet' })
    await navigateToChat(window)
    await expect(indicator(window).getByRole('button')).toHaveAccessibleName('Example Org. Example Org: Internal systems needs signing in again')
    await openTools(window)
    await expect(rows(card, 'expired')).toHaveText('Internal systemsExpired, sign in again')
    await expect(rows(card, 'by-hand')).toHaveText('MailSet up by hand')
    await expect(card.getByTestId('org-sign-in-action')).toHaveText('Sign in again')
    await expect(card.getByRole('button', { name: 'Switch sign-in method', exact: true })).toBeEnabled()
    await screenshotSizes(window, 'composer-tools-card-last-grant-expired', card, info, () => reopenTools(window))
  })

  test('recovers a first model after deleting the last source with an intranet-only sign-in and a pinned group', orgCase('last-source'), async ({ acceptanceApp, window }, info) => {
    await navigateToChat(window)
    await openLogin(acceptanceApp.app, async () => (await openTools(window)).getByTestId('org-sign-in-action').click())
    expect((await control(acceptanceApp.profile, { action: 'confirm', method: 'web' })).outcome).toBe('succeeded')
    await expect(indicator(window)).toHaveAttribute('data-tone', 'ok')
    await expect(homeLine(window)).toHaveCount(0)
    const title = 'Conversation pinned to my group'
    const groupId = await window.evaluate(async title => {
      const api = (globalThis as unknown as { halo: HaloAPI }).halo
      const group = await api.aiGroupsCreate({ name: 'Daily models', strategy: 'priority', members: [{ sourceId: 'acceptance-local', modelId: 'gpt-4o' }] })
      if (!group.success || !group.data) throw new Error(group.error || 'Could not prepare the model group')
      const conversation = await api.createConversation('halo-temp', title)
      if (!conversation.success) throw new Error('Could not create the conversation')
      const pin = await api.updateConversation('halo-temp', (conversation.data as { id: string }).id, { modelSourceId: group.data.groupId, modelId: 'halo-auto' })
      if (!pin.success) throw new Error('Could not pin the conversation to its model group')
      return group.data.groupId
    }, title)
    await navigateToSettings(window)
    const source = window.locator('[data-ai-source-id="acceptance-local"]')
    await source.locator('[data-ai-source-header]').click()
    await source.getByRole('button', { name: 'Delete', exact: true }).click()
    await window.getByRole('alertdialog').getByRole('button', { name: 'Delete', exact: true }).click()
    await expect(source).toHaveCount(0)
    const config = JSON.parse(readFileSync(join(acceptanceApp.profile, '.halo/config.json'), 'utf8'))
    expect(config.aiSources.sources).toHaveLength(0)
    expect(config.aiSources.groups).toContainEqual(expect.objectContaining({ id: groupId, members: [] }))
    await window.reload()
    await openManagedConversation(window, title, 'halo-temp', { empty: true })
    await expect(homeLine(window)).toContainText('No model available yet.')
    const modelButton = window.getByRole('button', { name: 'No model configured', exact: true })
    await expect(modelButton).toHaveText('No model configured')
    await modelButton.click()
    const offer = window.getByTestId('org-model-offer')
    await expect(offer).toContainText('Example trial models')
    await expect(window.getByText('Daily models', { exact: true })).toHaveCount(0)
    await expect(window.getByRole('button', { name: 'Edit this group' })).toBeVisible()
    const switchMethod = offer.getByRole('button', { name: 'Switch', exact: true })
    await switchMethod.click()
    await offer.getByRole('button', { name: 'Cancel', exact: true }).click()
    expect((await readState(window)).status).toBe('active')
    await switchMethod.click()
    const login = await openLogin(acceptanceApp.app, () => offer.getByRole('button', { name: 'Sign out and switch', exact: true }).click())
    await (await acceptanceApp.app.browserWindow(login)).evaluate(win => win.close())
    await expect.poll(async () => (await readState(window)).status).toBe('signed-out')
  })
})

test.describe('model account that comes with the sign-in', () => {
  test.use({ productConfigPath: mockProduct, electronEnvironment: mockEnvironment(true) })

  test('is chosen in the organization card, shows its quota beside the model, and is named before sign-out', orgCase('model-account'), async ({ acceptanceApp }, info) => {
    const configFile = join(acceptanceApp.profile, '.halo/config.json')
    const readConfig = () => JSON.parse(readFileSync(configFile, 'utf8'))
    const window = await acceptanceApp.restart(() => {
      const config = readConfig()
      const now = new Date().toISOString()
      config.aiSources.sources.push({
        id: 'org-account', name: 'Example Cloud', provider: 'example-cloud', authType: 'oauth', managedBy: 'organization',
        accessToken: 'example-token', tokenExpires: Date.now() + 3_600_000, model: 'example-model',
        availableModels: [{ id: 'example-model', name: 'Example model' }], user: { name: 'Example Member' }, createdAt: now, updatedAt: now,
      })
      writeFileSync(configFile, JSON.stringify(config, null, 2))
    })
    await navigateToChat(window)
    await expect(indicator(window)).toHaveAttribute('data-tone', 'ok')
    await navigateToSettings(window)
    const card = settingsCard(window)
    await expect(card).toHaveAttribute('data-ai-source-id', 'org-account')
    await expect(card).toContainText('example-model')
    await expect(window.locator('[data-ai-source-id="org-account"]')).toHaveCount(1)
    await expect(window.getByText('Example Cloud', { exact: true })).toHaveCount(0)
    // Whatever name it was saved under, the account carries the sign-in's.
    await expect.poll(() => readConfig().aiSources.sources.find((source: { id: string }) => source.id === 'org-account')?.name).toBe('Example Org')
    await expect(signInOption(window)).toHaveCount(0)
    await card.getByRole('button', { name: 'Use Example Org for new chats' }).click()
    await expect.poll(() => readConfig().aiSources.currentId).toBe('org-account')
    await screenshotSizes(window, 'settings-card-model-account', card, info, async () => { await openCard(window) })

    await navigateToChat(window)
    // The quota stays with the model, in the same pill as in any build.
    const quota = window.getByRole('button', { name: /Remaining quota: 680 credits/ })
    await expect(quota).toBeVisible()
    await expect(indicator(window).getByRole('button')).toHaveAccessibleName('Workspace tools')
    const popover = await openTools(window)
    await expect(rows(popover, 'ready')).toHaveText(capabilityLabels.map(label => `${label}Connected`))
    await expect(popover.getByTestId('org-model-account')).toHaveText('Example trial modelsConnected')
    await expect(popover).not.toContainText('680')
    await window.keyboard.press('Escape')
    await quota.hover()
    await expect(window.getByText('680', { exact: false }).first()).toBeVisible()
    const quotaPanel = window.getByTestId('composer-quota-details')
    await screenshotSizes(window, 'composer-quota-beside-model', quotaPanel, info, async () => {
      await window.mouse.move(0, 0)
      await quota.hover()
      await expect(quotaPanel).toContainText('680 credits')
      if (await window.evaluate(() => innerWidth === 390)) {
        const [area, panel] = await Promise.all([window.locator('[data-chat-area]').boundingBox(), quotaPanel.boundingBox()])
        expect(panel!.x).toBeGreaterThanOrEqual(area!.x)
        expect(panel!.x + panel!.width).toBeLessThanOrEqual(area!.x + area!.width)
      }
    })
    await window.mouse.move(0, 0)

    await navigateToSettings(window)
    const opened = await openCard(window)
    await expect(opened.getByTestId('org-model-account')).toHaveText('Example trial modelsConnected')
    await expect(opened.getByTestId('org-model-account').getByRole('button')).toHaveCount(0)
    await opened.getByRole('button', { name: 'Sign out', exact: true }).click()
    const dialog = window.getByRole('alertdialog')
    await expect(dialog).toContainText('Models, Internal systems, and Mail will stop working until you sign in again.')
    await expect(dialog).toContainText('example-model is removed from your models.')
    await screenshotSizes(window, 'sign-out-confirmation', dialog, info)
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
    expect(await readState(window)).toMatchObject({ status: 'active' })

    // Signing out logs the account out like any platform's: it leaves the list and the selection moves on.
    await signOutFromCard(window)
    await expect.poll(() => readConfig().aiSources.sources.map((source: { id: string }) => source.id)).not.toContain('org-account')
    expect(readConfig().aiSources.currentId).toBe('acceptance-local')
    await expect(settingsCard(window)).toHaveCount(0)
    await expect(signInOption(window)).toBeVisible()
    await expect(window.getByText('example-model')).toHaveCount(0)
    await screenshotSizes(window, 'settings-signed-out', signInOption(window), info)

    await navigateToChat(window)
    const picker = window.getByRole('button', { name: 'gpt-4o', exact: true }).first()
    const openModelList = async () => {
      await window.keyboard.press('Escape')
      await picker.click()
      // Wide screens open on the current model's card first; its name leads into the list.
      const switchModel = window.getByTitle('Switch model')
      if (await switchModel.isVisible()) await switchModel.click()
    }
    await openModelList()
    const listedAccount = window.getByText('Local acceptance model', { exact: true }).last()
    await expect(listedAccount).toBeVisible()
    await expect(window.getByText('Example model', { exact: true })).toHaveCount(0)
    await expect(window.getByText('Example Org', { exact: true })).toHaveCount(0)
    await screenshotSizes(window, 'model-picker-signed-out', listedAccount, info, openModelList)
    await window.keyboard.press('Escape')

    await openTools(window)
    await expect(popover).not.toContainText('You can keep chatting without it.')
    await window.keyboard.press('Escape')
  })
})

test.describe('model account signed in with its own login', () => {
  test.use({ productConfigPath: mailProduct, electronEnvironment: mockEnvironment(false) })

  test('outlasts a start without the organization sign-in and signs out like any account', orgCase('direct-account-restart'), async ({ acceptanceApp }, info) => {
    const configFile = join(acceptanceApp.profile, '.halo/config.json')
    const readConfig = () => JSON.parse(readFileSync(configFile, 'utf8'))
    const window = await acceptanceApp.restart(() => {
      const config = readConfig()
      const now = new Date().toISOString()
      config.aiSources.sources.push({
        id: 'org-account', name: 'Example Org', provider: 'example-cloud', authType: 'oauth', managedBy: 'organization', signedInWith: 'direct',
        accessToken: 'contractor-token', refreshToken: 'contractor-refresh', tokenExpires: Date.now() + 3_600_000, model: 'example-model',
        availableModels: [{ id: 'example-model', name: 'Example model' }], user: { name: 'Contractor Member', uid: 'contractor' }, createdAt: now, updatedAt: now,
      })
      config.aiSources.currentId = 'org-account'
      writeFileSync(configFile, JSON.stringify(config, null, 2))
    })
    await expect.poll(async () => (await readState(window)).status).toBe('signed-out')
    // The start settled signed out, which logs out only what the sign-in issued.
    expect(readConfig().aiSources.sources.map((source: { id: string }) => source.id)).toContain('org-account')
    expect(readConfig().aiSources.currentId).toBe('org-account')

    await navigateToChat(window)
    await expect(indicator(window)).toHaveAttribute('data-tone', 'ok')
    await expect(homeLine(window)).toHaveCount(0)
    const popover = await openTools(window)
    await expect(popover).toContainText('Contractor Member')
    await expect(popover.getByTestId('org-model-account')).toHaveText('Example trial modelsConnected')
    await expect(popover.getByTestId('org-sign-in-action')).toHaveCount(0)
    await expect(rows(popover, 'by-hand')).toHaveText('MailSet up by hand')
    await expect(popover.getByTestId('org-capability')).toHaveCount(1)
    await screenshotSizes(window, 'composer-tools-card-direct', popover, info, () => reopenTools(window))
    const login = await openLogin(acceptanceApp.app, async () => (await openTools(window)).getByRole('button', { name: 'Switch sign-in method', exact: true }).click())
    await (await acceptanceApp.app.browserWindow(login)).evaluate(win => win.close())
    await (await openTools(window)).getByRole('button', { name: 'Set up by hand', exact: true }).click()
    await expect(window.locator('#message-channels').getByRole('button', { name: /^Email/ }).first()).toBeInViewport()
    await navigateToChat(window)
    await window.evaluate(() => localStorage.setItem('halo-locale', 'zh-CN'))
    await window.reload()
    await expect(indicator(window).getByRole('button')).toHaveAccessibleName('Example Org')
    await screenshotSizes(window, 'zh-composer-tools-card-direct-quota', popover, info, () => reopenTools(window))
    await window.evaluate(() => localStorage.setItem('halo-locale', 'en'))
    await window.reload()

    await navigateToSettings(window)
    const card = settingsCard(window)
    await expect(card).toHaveAttribute('data-ai-source-id', 'org-account')
    await expect(card).toContainText('example-model')
    await expect(card).toContainText('Contractor Member')
    await expect(signInOption(window)).toHaveCount(0)
    const opened = await openCard(window)
    // The organization's own sign-in is offered beside Sign out; it lands on this same account.
    await expect(opened.getByTestId('org-account-sign-in')).toHaveText('Sign in')
    await expect(opened.getByTestId('org-capability')).toHaveCount(0)
    await expect(opened.getByText('Tools that use this sign-in')).toHaveCount(0)
    await screenshotSizes(window, 'settings-card-direct', card, info, async () => { await openCard(window) })
    await opened.getByRole('button', { name: 'Sign out', exact: true }).click()
    const dialog = window.getByRole('alertdialog')
    await expect(dialog).toContainText('example-model is removed from your models.')
    await expect(dialog.getByRole('checkbox')).toHaveCount(0)
    await dialog.getByRole('button', { name: 'Sign out', exact: true }).click()
    await expect.poll(() => readConfig().aiSources.sources.map((source: { id: string }) => source.id)).not.toContain('org-account')
    await expect(settingsCard(window)).toHaveCount(0)
    await expect(signInOption(window)).toBeVisible()
  })
})

test.describe('organization tool launchers', () => {
  test.use({ productConfigPath: mockProduct, electronEnvironment: mockEnvironment(false), cliPresetDirectory: { forProfile: createOrgPresets }, isolatedPath: true })

  test('a bound preset launcher receives access only while signed in', orgCase('bound-tool'), async ({ acceptanceApp, window }) => {
    test.skip(process.platform === 'win32', 'The terminal probe uses a POSIX shell')
    await navigateToSettings(window)
    await openLogin(acceptanceApp.app, () => signInOption(window).getByRole('button').click())
    expect((await control(acceptanceApp.profile, { action: 'confirm', method: 'phone' })).outcome).toBe('succeeded')
    await expect.poll(async () => (await readState(window)).boundTools[0]?.access).toBe('ready')
    const commands = [boundCommand, unboundCommand]
    const signedIn = parseProbe((await terminalProbe(window, commands)).text)
    expect(Object.keys(signedIn.bins).sort()).toEqual(commands.slice().sort())
    expect(signedIn.commands).toEqual({ [boundCommand]: 'credential-present', [unboundCommand]: 'credential-absent' })
    await signOutFromCard(window)
    await expect(settingsCard(window)).toHaveCount(0)
    const signedOut = parseProbe((await terminalProbe(window, commands)).text)
    expect(signedOut.bins).toEqual(signedIn.bins)
    expect(signedOut.commands).toEqual({ [boundCommand]: 'credential-absent', [unboundCommand]: 'credential-absent' })
  })

  test('sign-out warns while old access may still work, then Retry completes it', orgCase('withdrawal-pending'), async ({ acceptanceApp, window }, info) => {
    test.skip(process.platform === 'win32' || process.getuid?.() === 0, 'POSIX directory permissions must deny writes to the test process')
    await navigateToSettings(window)
    const card = settingsCard(window)
    await openLogin(acceptanceApp.app, () => signInOption(window).getByRole('button').click())
    expect((await control(acceptanceApp.profile, { action: 'confirm', method: 'phone' })).outcome).toBe('succeeded')
    await expect.poll(async () => (await readState(window)).boundTools[0]?.access).toBe('ready')
    const path = await acceptanceApp.app.evaluate(({ app }) => app.getPath('userData'))
    const slots = join(path, 'enterprise-identity')
    chmodSync(slots, 0o500)
    try {
      await signOutFromCard(window)
      await expect(card).toHaveAttribute('data-status', 'withdrawal-pending')
      await expect(card.getByText('Earlier access may still work until it expires.', { exact: true })).toBeVisible()
      await card.getByRole('button', { name: 'Tools that use this sign-in' }).click()
      await expect(card.getByTestId('org-account-tool')).toHaveAttribute('data-access', 'maybe-still-valid')
      await expect(card.getByText('No access', { exact: true })).toHaveCount(0)
      await expect(card.getByRole('button', { name: 'Retry', exact: true })).toBeEnabled()
      await screenshotSizes(window, 'settings-card-withdrawal-pending', card, info)
    } finally {
      chmodSync(slots, 0o700)
    }
    await card.getByRole('button', { name: 'Retry', exact: true }).click()
    await expect(card).toHaveCount(0)
    await expect(signInOption(window)).toBeVisible()
    expect(await readState(window)).toMatchObject({ status: 'signed-out', boundTools: [{ access: 'none' }] })
  })
})

test.describe('silent organization restoration', () => {
  test.use({ productConfigPath: mockProduct, electronEnvironment: mockEnvironment(true) })

  test('restoration is pending and never warns before settling', orgCase('restore'), async ({ window }) => {
    await window.evaluate(() => {
      const selector = '[data-testid="org-sign-in-status"]'
      const seen = new Set<string>()
      const record = (mutations: MutationRecord[] = []) => {
        for (const mutation of mutations) {
          if (mutation.oldValue && (mutation.target as Element).matches(selector)) seen.add(mutation.oldValue)
        }
        const tone = document.querySelector(selector)?.getAttribute('data-tone')
        if (tone) seen.add(tone)
        document.documentElement.dataset.observedOrgTones = [...seen].join(',')
        if (tone === 'ok') observer.disconnect()
      }
      const observer = new MutationObserver(record)
      observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeOldValue: true, attributeFilter: ['data-tone'] })
      record()
    })
    await expect(indicator(window)).toHaveAttribute('data-tone', 'ok')
    await expect(window.locator('html')).toHaveAttribute('data-observed-org-tones', 'pending,ok')
    expect(await readState(window)).toMatchObject({ status: 'active' })
  })
})

test.describe('first run with an earlier sign-in', () => {
  test.use({ productConfigPath: mockProduct, firstLaunch: 'with-model', electronEnvironment: mockEnvironment(true, 25000) })

  test('the model choice shows the sign-in being restored, then who is signed in, and one click enters the app', orgCase('first-run-restored'), async ({ acceptanceApp }, info) => {
    test.setTimeout(120000)
    const { window, profile } = acceptanceApp
    const readConfig = () => JSON.parse(readFileSync(join(profile, '.halo/config.json'), 'utf8'))
    const selection = () => {
      const { aiSources } = readConfig()
      return { id: aiSources.currentId, model: aiSources.sources.find((s: { id: string }) => s.id === aiSources.currentId)?.model }
    }
    const before = selection()
    await continuePastPreferences(window)
    const entry = window.getByRole('button', { name: /^Example Org/ })
    const top = async (name: RegExp) => (await window.getByRole('button', { name }).boundingBox())?.y ?? Number.NaN
    const order = async () => [await top(/^I have a coding plan/), await top(/^Example Org/), await top(/^Custom API/)]

    await expect(entry).toContainText('Checking your sign-in…')
    await expect(entry).toBeDisabled()
    const [plan, organization, custom] = await order()
    expect(plan).toBeLessThan(organization)
    expect(organization).toBeLessThan(custom)
    await screenshotSizes(window, 'organization-first-run-restoring', entry, info)

    await expect(entry).toContainText('Signed in as Example Member', { timeout: 40000 })
    await expect(entry).toBeEnabled()
    await screenshotSizes(window, 'organization-first-run-signed-in', entry, info)
    await entry.click()
    await expect(indicator(window)).toHaveAttribute('data-tone', 'ok')
    await expect(window.locator('textarea').first()).toBeVisible()
    expect(readConfig().isFirstLaunch).toBe(false)
    expect(selection()).toEqual(before)
  })
})

test.describe('quota without organization sign-in', () => {
  test.use({ productConfigPath: quotaOnlyProduct })

  test('unconfigured builds keep the selected model quota beside the model', orgCase('unconfigured-quota'), async ({ acceptanceApp }, info) => {
    const page = await acceptanceApp.restart(profile => {
      const file = join(profile, '.halo/config.json')
      const config = JSON.parse(readFileSync(file, 'utf8'))
      const source = config.aiSources.sources[0]
      Object.assign(source, {
        provider: 'example-cloud', authType: 'oauth', accessToken: 'example-token', tokenExpires: Date.now() + 3_600_000,
        name: 'Example Cloud', model: 'example-model', availableModels: [{ id: 'example-model', name: 'Example model' }],
      })
      writeFileSync(file, JSON.stringify(config, null, 2))
    })
    await navigateToChat(page)
    await expect(indicator(page)).toHaveCount(0)
    await expect(homeLine(page)).toHaveCount(0)
    const quota = page.getByRole('button', { name: /Remaining quota: 680 credits/ })
    await expect(quota).toBeVisible()
    await page.mouse.move(0, 0)
    await screenshotSizes(page, 'composer-unconfigured-quota', quota, info)
    expect(await page.evaluate(() => matchMedia('(hover: hover)').matches)).toBe(true)
    const panel = page.getByTestId('composer-quota-details')
    await quota.hover()
    await expect(panel).toContainText('680 credits')
    await quota.click()
    await expect(panel).toBeVisible()
    const now = Date.now()
    await page.clock.install({ time: now })
    await page.clock.pauseAt(now + 1000)
    try {
      await page.mouse.move(0, 0)
      await page.clock.runFor(149)
      await expect(panel).toBeVisible()
      await page.clock.runFor(1)
      await expect(panel).toHaveCount(0)
    } finally {
      await page.clock.resume()
    }
    await expectTouchToggle(page, quota)
    await screenshotSizes(page, 'composer-unconfigured-quota-open', panel, info, async () => {
      await quota.hover()
      await expect(panel).toContainText('680 credits')
    })
  })
})

test.describe('no organization configured', () => {
  test.use({ productConfigPath: unconfiguredProduct, startupObserver: fileURLToPath(new URL('../fixtures/org-request-count.cjs', import.meta.url)), firstLaunch: 'without-model' })

  test('unconfigured builds omit organization sign-in', orgCase('unconfigured'), async ({ acceptanceApp, window }, info) => {
    await window.getByRole('button', { name: 'Continue', exact: true }).click()
    // The model choice offers the build's own logins as they are, and nothing of an organization.
    const copilot = window.getByRole('button', { name: /^GitHub Copilot/ })
    await expect(copilot).toBeVisible()
    await expect(copilot).toBeEnabled()
    await expect(window.getByRole('button', { name: /organization|Example Org/i })).toHaveCount(0)
    await screenshotSizes(window, 'first-run-model-unconfigured', copilot, info)
    await navigateToChat(window)
    await expect(indicator(window)).toHaveCount(0)
    await expect(window.getByText('Workspace tools', { exact: true })).toHaveCount(0)
    await expect(homeLine(window)).toHaveCount(0)
    await expect(window.getByRole('button', { name: 'No model configured' })).toHaveCount(0)
    // The composer and the model picker look as before the sign-in guide.
    await screenshotSizes(window, 'composer-unconfigured', window.locator('textarea').first(), info)
    const picker = window.getByRole('button', { name: 'No model', exact: true })
    const pickerContent = window.getByText(/^(No AI sources configured|Configure AI Source)$/).first()
    const openPicker = async () => {
      await window.keyboard.press('Escape')
      await expect(pickerContent).toHaveCount(0)
      await picker.click()
      await expect(pickerContent).toBeVisible()
    }
    await openPicker()
    await expect(window.getByTestId('org-model-offer')).toHaveCount(0)
    await screenshotSizes(window, 'model-picker-unconfigured', pickerContent, info, openPicker)
    await window.keyboard.press('Escape')
    await navigateToSettings(window)
    await expect(settingsCard(window)).toHaveCount(0)
    await expect(signInOption(window)).toHaveCount(0)
    await screenshotSizes(window, 'settings-ai-model-unconfigured', window.locator('#ai-model').getByRole('heading', { name: 'AI Model', exact: true }), info)
    expect(await acceptanceApp.app.evaluate(() => (globalThis as unknown as { orgIdentityRequests: number }).orgIdentityRequests)).toBe(0)
  })
})
