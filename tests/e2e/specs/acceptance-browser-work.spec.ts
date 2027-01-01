import { randomUUID } from 'node:crypto'
import type { ElectronApplication, Page } from '@playwright/test'
import type { HaloAPI } from '../../../src/preload'
import {
  test, expect, acceptance, openAiBrowser, runBrowserChat, readGuest, parseBrowserState,
  READ_BROWSER_STATE, revealFromReply, guestPoint, paintAiBrowser, snapshotUid,
} from '../fixtures/acceptance-browser-work'
import { guestIdentity } from '../fixtures/browser-site'
import { navigateToChat } from '../fixtures/helpers'
import { preserveSystemClipboard } from '../fixtures/clipboard'
import { aiTabs, expandHandle, expectHandleCount } from '../fixtures/acceptance-ai-work'
import { ON_DEMAND_SCRIPTED_MODEL } from '../fixtures/acceptance-scripted-model'

test.setTimeout(180000)

type OpenedBrowser = Awaited<ReturnType<typeof openAiBrowser>>
const modifier = process.platform === 'darwin' ? 'Meta' : 'Control'

async function assertOwnedPage(window: Page, app: ElectronApplication, opened: OpenedBrowser, url: string) {
  const result = await window.evaluate(() => (window as unknown as { halo: HaloAPI }).halo.listAIBrowserLivePages())
  expect(result.success).toBe(true)
  expect(result.data).toContainEqual(expect.objectContaining({ viewId: opened.viewId, url, owned: true, active: true, conversationId: opened.turn.conversationId, spaceId: opened.turn.spaceId }))
  expect(await guestIdentity(app, url)).toBe(opened.guestId)
  expect(await app.evaluate(({ webContents }, { targetId, controlId }) => {
    const target = webContents.fromId(targetId)!
    const control = webContents.fromId(controlId)!
    return { target: target.getType(), control: control.getType(), sameHost: target.hostWebContents?.id === control.hostWebContents?.id }
  }, { targetId: opened.guestId, controlId: opened.controlGuestId })).toEqual({ target: 'webview', control: 'webview', sameHost: true })
  expect(await readGuest(app, opened.controlGuestId)).toEqual(opened.control)
}

async function typeField(window: Page, app: ElectronApplication, guestId: number, value: string, frame = false) {
  const point = await guestPoint(window, app, guestId, '#draft', frame)
  await window.mouse.click(point.x, point.y)
  await window.keyboard.press(`${modifier}+A`)
  const selection = await readGuest(app, guestId)
  const field = frame ? selection.frame!.draft : selection.draft
  expect(field.start).toBe(0)
  expect(field.end).toBe(field.value.length)
  await window.keyboard.type(value)
  await expect.poll(async () => {
    const current = await readGuest(app, guestId)
    return frame ? current.frame!.draft.value : current.draft.value
  }).toBe(value)
}

async function clickAction(window: Page, app: ElectronApplication, guestId: number) {
  const before = await readGuest(app, guestId)
  const point = await guestPoint(window, app, guestId, '#action')
  await window.mouse.click(point.x, point.y)
  await expect.poll(async () => (await readGuest(app, guestId)).clicks).toBe(before.clicks + 1)
  expect((await readGuest(app, guestId)).lastClick).toEqual({ target: 'action', trusted: true })
}

async function scrollGuest(window: Page, app: ElectronApplication, guestId: number) {
  const guest = window.locator('webview[aria-hidden="false"]')
  const box = (await guest.boundingBox())!
  await window.mouse.move(box.x + box.width - 30, box.y + box.height - 40)
  await window.mouse.wheel(0, 500)
  await expect.poll(async () => (await readGuest(app, guestId)).scroll).toBeGreaterThan(200)
}

test.describe(() => {
  // Scripted calls follow each other instantly and assume the discovery round trip; the direct path is covered by acceptance-tool-discovery-all-declared.
  test.use({ scriptedModel: ON_DEMAND_SCRIPTED_MODEL })

  test('a second chat sees recent use and can still read the shared page', acceptance('browser.work.shared-activity'), async ({ model, window, browserWorkSite }) => {
    await navigateToChat(window)
    const url = browserWorkSite.targetUrl
    const first = await runBrowserChat(window, model, `Open ${url} and list tabs.`, [
      { name: 'browser_navigate', input: { url } },
      { name: 'browser_tab', input: { action: 'list' } },
    ])
    expect(first.results[1]).toContain(url)
    expect(first.results[1]).not.toContain('another session')
    await window.getByRole('button', { name: 'New', exact: true }).click()
    await expect(window.locator('.message-user')).toHaveCount(0)
    const second = await runBrowserChat(window, model, `List tabs, read the shared page ${url}, then list again.`, [
      { name: 'browser_tab', input: { action: 'list' } },
      { name: 'browser_tab', input: results => ({ action: 'select', pageIdx: Number(results[0].split('\n').find(line => line.includes(url))?.match(/^\[(\d+)\]/)?.[1] ?? -1) }) },
      { name: 'browser_evaluate', input: { function: '() => location.href' } },
      { name: 'browser_tab', input: { action: 'list' } },
    ])
    expect(second.turn.conversationId).not.toBe(first.turn.conversationId)
    expect(second.results[2]).toContain(url)
    for (const listing of [second.results[0], second.results[3]]) {
      expect(listing.split('\n').find(line => line.includes(url))).toMatch(/another session #\w+ \d+s ago/)
      expect(listing).toContain('open a new one')
      expect(listing).not.toContain(first.turn.conversationId)
    }
  })

  test('an AI-owned ordinary target-blank page remains in the same context and can be selected after it opens', acceptance('browser.work.tab-follow'), async ({ acceptanceApp, model, window, browserWorkSite }) => {
    await navigateToChat(window)
    const opened = await openAiBrowser(window, acceptanceApp.app, model, browserWorkSite, `AI follows ${randomUUID()}`)
    const result = await runBrowserChat(window, model, 'Click the Open child page link on the current page, then list your browser tabs.', [
      { name: 'browser_snapshot', input: {} },
      { name: 'browser_click', input: results => ({ uid: results[0].match(/uid=(snap_\S+) link "Open child page"/)?.[1] ?? '' }) },
      { name: 'browser_tab', input: { action: 'list' } },
    ])
    expect(result.results[2]).toContain('/next?role=target')
    await expectHandleCount(window, 3)
    await expandHandle(window).click()
    await expect(aiTabs(window)).toHaveCount(3)
    const follow = await runBrowserChat(window, model, 'Select the child page and read its current URL and page title.', [
      { name: 'browser_tab', input: { action: 'list' } },
      { name: 'browser_tab', input: results => { const line = results[0].split('\n').find(line => line.includes('/next?role=target')); return { action: 'select', pageIdx: Number(line?.match(/^\[(\d+)\]/)?.[1] ?? -1) } } },
      { name: 'browser_evaluate', input: { function: '() => ({ url: location.href, title: document.title })' } },
    ])
    expect(follow.results[2]).toContain('/next?role=target')
    expect(follow.results[2]).toContain('Owned browser')
    expect(await guestIdentity(acceptanceApp.app, browserWorkSite.nextUrl)).toBeGreaterThan(0)
    expect(follow.turn.conversationId).toBe(opened.turn.conversationId)
  })
})

test('a real browser conversation reveals, hides and reopens its entered page before continuing navigation', acceptance('browser.work.reveal'), async ({ acceptanceApp, model, window, browserWorkSite }, info) => {
  await navigateToChat(window)
  const opened = await openAiBrowser(window, acceptanceApp.app, model, browserWorkSite, `AI entered ${randomUUID()}`)
  await revealFromReply(window, opened.answer)
  await paintAiBrowser(window, acceptanceApp.app, opened.viewId)
  expect(await readGuest(acceptanceApp.app, opened.guestId)).toEqual(opened.target)
  const value = `Revealed user draft ${randomUUID()}`
  await typeField(window, acceptanceApp.app, opened.guestId, value)
  await clickAction(window, acceptanceApp.app, opened.guestId)
  await scrollGuest(window, acceptanceApp.app, opened.guestId)
  const retained = await readGuest(acceptanceApp.app, opened.guestId)

  for (const entry of ['edge', 'reply'] as const) {
    await window.getByRole('button', { name: 'Collapse canvas', exact: true }).click()
    await expect(window.locator(`webview[data-browser-page-id="${opened.viewId}"]`)).toHaveAttribute('aria-hidden', 'true')
    expect(await readGuest(acceptanceApp.app, opened.guestId)).toEqual(retained)
    if (entry === 'edge') await window.getByRole('button', { name: 'Expand canvas', exact: true }).click()
    else await revealFromReply(window, opened.answer)
    await paintAiBrowser(window, acceptanceApp.app, opened.viewId)
    expect(await readGuest(acceptanceApp.app, opened.guestId)).toEqual(retained)
    await assertOwnedPage(window, acceptanceApp.app, opened, browserWorkSite.targetUrl)
  }
  const continued = await runBrowserChat(window, model, `Inspect the page I edited, then continue on the same browser page to ${browserWorkSite.nextUrl} and inspect the new document.`, [
    { name: 'browser_evaluate', input: { function: READ_BROWSER_STATE } },
    { name: 'browser_navigate', input: { url: browserWorkSite.nextUrl } },
    { name: 'browser_evaluate', input: { function: READ_BROWSER_STATE } },
  ])
  expect(continued.turn.conversationId).toBe(opened.turn.conversationId)
  expect(parseBrowserState(continued.results[0])).toEqual(retained)
  const navigated = parseBrowserState(continued.results[2])
  expect(navigated.url).toBe(browserWorkSite.nextUrl)
  expect(navigated.nonce).not.toBe(retained.nonce)
  await assertOwnedPage(window, acceptanceApp.app, opened, browserWorkSite.nextUrl)
  await info.attach('retained-browser-after-navigation', { body: await paintAiBrowser(window, acceptanceApp.app, opened.viewId), contentType: 'image/png' })
  await info.attach('revealed-browser-identity', { body: JSON.stringify({ viewId: opened.viewId, guestId: opened.guestId, retained, navigated }), contentType: 'application/json' })
})

test.describe(() => {
  // Scripted calls follow each other instantly and assume the discovery round trip; the direct path is covered by acceptance-tool-discovery-all-declared.
  test.use({ scriptedModel: ON_DEMAND_SCRIPTED_MODEL })

  test('closing an AI page\'s tab asks first, and cancelling keeps that exact live page and its tab', acceptance('browser.recovery.close-view'), async ({ acceptanceApp, model, window, browserWorkSite }, info) => {
    await navigateToChat(window)
    const opened = await openAiBrowser(window, acceptanceApp.app, model, browserWorkSite, `AI retained ${randomUUID()}`)
    await revealFromReply(window, opened.answer)
    await paintAiBrowser(window, acceptanceApp.app, opened.viewId)
    expect(await readGuest(acceptanceApp.app, opened.guestId)).toEqual(opened.target)
    await typeField(window, acceptanceApp.app, opened.guestId, `User retained ${randomUUID()}`)
    await clickAction(window, acceptanceApp.app, opened.guestId)
    await scrollGuest(window, acceptanceApp.app, opened.guestId)
    const retained = await readGuest(acceptanceApp.app, opened.guestId)
    const tab = window.locator('.canvas-tab.active')
    const title = await tab.locator('.canvas-tab-title').innerText()
    await tab.getByTitle('Close (⌘W / Middle-click)', { exact: true }).click()
    const question = window.getByRole('alertdialog', { name: 'Close this page?', exact: true })
    await expect(question).toBeVisible()
    await expect(question.getByRole('button')).toHaveText(['Cancel', 'Close page'])
    await info.attach('close-page-question', { body: await window.screenshot(), contentType: 'image/png' })
    await question.getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect(question).toHaveCount(0)
    const kept = window.locator('.canvas-tab.active')
    await expect(kept.locator('.canvas-tab-title')).toHaveText(title)
    await expect(window.locator(`webview[data-browser-page-id="${opened.viewId}"]`)).toHaveAttribute('aria-hidden', 'false')
    await info.attach('kept-live-browser', { body: await paintAiBrowser(window, acceptanceApp.app, opened.viewId), contentType: 'image/png' })
    expect(await readGuest(acceptanceApp.app, opened.guestId)).toEqual(retained)
    await assertOwnedPage(window, acceptanceApp.app, opened, browserWorkSite.targetUrl)
    const continued = await runBrowserChat(window, model, 'Read the current browser document after I changed my mind about closing it.', [
      { name: 'browser_evaluate', input: { function: READ_BROWSER_STATE } },
    ])
    expect(continued.turn.conversationId).toBe(opened.turn.conversationId)
    expect(parseBrowserState(continued.results[0])).toEqual(retained)
    await info.attach('closed-view-retained-state', { body: JSON.stringify({ viewId: opened.viewId, guestId: opened.guestId, retained }), contentType: 'application/json' })
  })
})

test('real user typing and paste reach normal and iframe fields while cancelled shortcuts spare controls and the host composer', acceptance('browser.work.input'), async ({ acceptanceApp, model, window, browserWorkSite }, info) => {
  await navigateToChat(window)
  const opened = await openAiBrowser(window, acceptanceApp.app, model, browserWorkSite, `AI input ${randomUUID()}`)
  await revealFromReply(window, opened.answer)
  await paintAiBrowser(window, acceptanceApp.app, opened.viewId)
  expect(await readGuest(acceptanceApp.app, opened.guestId)).toEqual(opened.target)
  const hostDraft = `Independent chat draft ${randomUUID()}`
  await window.locator('textarea').first().fill(hostDraft)
  const restoreClipboard = await preserveSystemClipboard(acceptanceApp.app)
  try {
    await acceptanceApp.app.evaluate(({ clipboard }, text) => clipboard.writeText(text), `Owned clipboard ${randomUUID()}`)
    const mainValue = `Main user input 中文 ${randomUUID()}`
    const frameValue = `Frame user input 中文 ${randomUUID()}`
    for (const [frame, value] of [[false, mainValue], [true, frameValue]] as const) {
      await typeField(window, acceptanceApp.app, opened.guestId, value, frame)
      await window.keyboard.press(`${modifier}+A`)
      await window.keyboard.press(`${modifier}+C`)
      expect(await acceptanceApp.app.evaluate(({ clipboard }, value) => clipboard.readText() === value, value), 'Only owned copied text may be pasted').toBe(true)
      const paste = await guestPoint(window, acceptanceApp.app, opened.guestId, '#paste', frame)
      await window.mouse.click(paste.x, paste.y)
      await window.keyboard.press(`${modifier}+V`)
      await expect.poll(async () => {
        const state = await readGuest(acceptanceApp.app, opened.guestId)
        return frame ? state.frame!.paste.value : state.paste.value
      }).toBe(value)
      const state = await readGuest(acceptanceApp.app, opened.guestId)
      const edited = frame ? state.frame! : state
      expect(edited.pastes).toEqual([{ target: 'paste', trusted: true, text: value }])
      expect(edited.inputs.filter(event => ['draft', 'paste'].includes(event.target)).length).toBeGreaterThan(0)
      expect(edited.inputs.filter(event => ['draft', 'paste'].includes(event.target)).every(event => event.trusted)).toBe(true)
    }

    for (const frame of [false, true]) {
      const point = await guestPoint(window, acceptanceApp.app, opened.guestId, '#cancel', frame)
      await window.mouse.click(point.x, point.y)
      const before = await readGuest(acceptanceApp.app, opened.guestId)
      const protectedBefore = frame ? before.frame! : before
      await window.keyboard.press(`${modifier}+A`)
      await window.keyboard.press(`${modifier}+V`)
      const after = await readGuest(acceptanceApp.app, opened.guestId)
      const protectedAfter = frame ? after.frame! : after
      expect(protectedAfter.protected).toEqual(protectedBefore.protected)
      expect(protectedAfter.inputs).toEqual(protectedBefore.inputs)
      expect(protectedAfter.cancelledKeys).toEqual([{ key: 'a', trusted: true, cancelled: true }, { key: 'v', trusted: true, cancelled: true }])
    }
    const userState = await readGuest(acceptanceApp.app, opened.guestId)
    expect(userState.draft.value).toBe(mainValue)
    expect(userState.paste.value).toBe(mainValue)
    expect(userState.frame!.draft.value).toBe(frameValue)
    expect(userState.frame!.paste.value).toBe(frameValue)
    expect(userState.control).toEqual(opened.target.control)
    expect(userState.frame!.control).toEqual(opened.target.frame!.control)
    await expect(window.locator('textarea').first()).toHaveValue(hostDraft)
    expect(await acceptanceApp.app.evaluate(({ clipboard }, value) => clipboard.readText() === value, frameValue)).toBe(true)
    await assertOwnedPage(window, acceptanceApp.app, opened, browserWorkSite.targetUrl)

    const observed = await runBrowserChat(window, model, 'Press the paste shortcut in the browser field I selected, respecting its cancellation, then inspect the current normal and iframe fields.', [
      { name: 'browser_press_key', input: { key: `${modifier}+V` } },
      { name: 'browser_evaluate', input: { function: READ_BROWSER_STATE } },
    ])
    expect(observed.turn.conversationId).toBe(opened.turn.conversationId)
    const expected = { ...userState, frame: { ...userState.frame!, cancelledKeys: [...userState.frame!.cancelledKeys, { key: 'v', trusted: true, cancelled: true }] } }
    expect(parseBrowserState(observed.results[1])).toEqual(expected)
    expect(await readGuest(acceptanceApp.app, opened.guestId)).toEqual(expected)
    await expect(window.locator('textarea').first()).toHaveValue('')
    expect(await acceptanceApp.app.evaluate(({ clipboard }, value) => clipboard.readText() === value, frameValue)).toBe(true)
    await assertOwnedPage(window, acceptanceApp.app, opened, browserWorkSite.targetUrl)
    await info.attach('browser-normal-and-frame-input', { body: JSON.stringify({ viewId: opened.viewId, guestId: opened.guestId, userState, observed: expected }), contentType: 'application/json' })
  } finally { await restoreClipboard() }
})
