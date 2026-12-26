import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import { test, expect } from '../fixtures/acceptance-remote'
import { acceptance, waitForAcceptanceIdle } from '../fixtures/acceptance-app'
import { createModelGate } from '../fixtures/acceptance-model'
import { navigateToChat, setTheme } from '../fixtures/helpers'
import type { HaloAPI } from '../../../src/preload'
import type { AgentSendRequest } from '../../../src/shared/types/agent-send'
import type { TranscriptMessage } from '../../../src/shared/types/transcript'

interface PngImage { width: number; height: number; data: Buffer }
const { PNG } = createRequire(import.meta.url)('pngjs') as {
  PNG: { sync: { read(bytes: Buffer): PngImage; write(image: PngImage): Buffer } }
}

async function sendRemote(page: Page, message: string) {
  await page.locator('textarea').first().fill(message)
  await page.locator('[data-onboarding="send-button"]').click()
}

test('remote web login, streaming and reconnection preserve the conversation', acceptance('remote.session.chat-reconnect'), async ({ model, remote }) => {
  test.setTimeout(120000)
  const gate = createModelGate()
  model.respond(request => {
    if (request.lastUserText.includes('Start my remote conversation.')) return { text: 'Your remote answer is streaming.', hold: gate.promise }
    if (request.lastUserText.includes('Continue after reconnecting.')) {
      expect(request.text).toContain('Start my remote conversation.')
      return { text: 'Your remote conversation continued after reconnecting.' }
    }
    throw new Error(`Unexpected remote chat request ${request.sequence}`)
  })
  await remote.login()
  await navigateToChat(remote.page)
  await sendRemote(remote.page, 'Start my remote conversation.')
  await expect(remote.page.locator('.message-assistant').last()).toContainText('Your remote answer is streaming.')
  await expect(remote.page.getByTitle('Stop generation (Esc)', { exact: true })).toBeVisible()
  expect(model.exchanges[0]?.completed).toBe(false)
  gate.release()
  await expect(remote.page.getByTitle('Stop generation (Esc)', { exact: true })).toHaveCount(0)
  remote.disconnect()
  await expect(remote.page.getByText('Reconnecting...', { exact: true })).toBeVisible()
  remote.reconnect()
  await expect(remote.page.getByText('Reconnecting...', { exact: true })).toHaveCount(0, { timeout: 30000 })
  await expect(remote.page.locator('.message-user')).toHaveCount(1)
  await expect(remote.page.locator('.message-assistant')).toHaveCount(1)
  await sendRemote(remote.page, 'Continue after reconnecting.')
  await expect(remote.page.locator('.message-assistant').last()).toContainText('Your remote conversation continued after reconnecting.')
  await expect(remote.page.getByTitle('Stop generation (Esc)', { exact: true })).toHaveCount(0)
  await expect(remote.page.locator('.message-user')).toHaveCount(2)
  await remote.page.reload()
  await navigateToChat(remote.page)
  await remote.page.getByText('Start my remote conversation.', { exact: true }).first().click()
  await expect(remote.page.locator('.message-assistant').last()).toContainText('Your remote conversation continued after reconnecting.')
})

test('a lost live image receipt restores the draft without replaying accepted work', acceptance('remote.session.lost-addition-receipt'), async ({ acceptanceApp, model, remote }) => {
  test.setTimeout(120000)
  const { page } = remote
  const gate = createModelGate()
  const start = 'Start the remote review.'
  const addition = 'Use the attached screenshot for this review.'
  const answer = 'The screenshot arrived.'
  const sent: string[] = []
  let accepted = false
  model.respond(request => request.text.includes(addition) ? { text: answer } : { text: 'Review in progress.', hold: gate.promise })
  await remote.login()
  await navigateToChat(page)
  page.on('request', request => {
    const path = new URL(request.url()).pathname
    if (request.method() === 'POST' && ['/api/agent/message', '/api/agent/inject-message'].includes(path)) sent.push(path)
  })
  await page.route('**/api/agent/inject-message', async route => {
    const response = await route.fetch({ maxRetries: 0 })
    accepted = response.ok() && (await response.json()).success === true
    await route.abort('connectionreset')
  })
  try {
    const initial = page.waitForRequest('**/api/agent/message')
    await sendRemote(page, start)
    const { conversationId } = (await initial).postDataJSON() as AgentSendRequest
    await expect(page.locator('.message-assistant').last()).toContainText('Review in progress.')
    const buffer = PNG.sync.write({ width: 2, height: 2, data: Buffer.alloc(16, 255) })
    await page.locator('input[type="file"]').setInputFiles({ name: 'review.png', mimeType: 'image/png', buffer })
    await expect(page.getByTitle('Remove image', { exact: true })).toHaveCount(1)
    await sendRemote(page, addition)
    await expect(page.getByRole('heading', { name: 'Delivery unconfirmed. Check the conversation before sending again.', exact: true })).toBeVisible()
    expect(accepted).toBe(true)
    await expect(page.locator('textarea').first()).toHaveValue(addition)
    await expect(page.getByTitle('Remove image', { exact: true })).toHaveCount(1)
    gate.release()
    await expect(page.locator('.message-assistant').last()).toContainText(answer, { timeout: 30000 })
    await waitForAcceptanceIdle(acceptanceApp.window, conversationId)
    expect(sent).toEqual(['/api/agent/message', '/api/agent/inject-message'])
    const received = model.exchanges.filter(exchange => exchange.request.text.includes(addition))
    expect(received).toHaveLength(1)
    expect(received[0].request.text.split(addition)).toHaveLength(2)
    const parts = received[0].request.messages.flatMap(message => Array.isArray(message.content) ? message.content : [])
    expect(parts.filter(part => part.type === 'image_url' || part.type === 'image')).toHaveLength(1)
    const file = join(acceptanceApp.profile, '.halo/temp/conversations', `${conversationId}.json`)
    const saved = JSON.parse(readFileSync(file, 'utf8')) as { messages: TranscriptMessage[] }
    const additions = saved.messages.filter(message => message.role === 'user' && message.content === addition)
    expect(additions).toHaveLength(1)
    expect(additions[0].images).toHaveLength(1)
  } finally { gate.release() }
})

for (const loss of ['before-host', 'after-host'] as const) {
  test(`a new remote draft stays independent of an unconfirmed addition: ${loss}`, acceptance('remote.session.concurrent-draft', { loss }), async ({ acceptanceApp, model, remote }, info) => {
    test.setTimeout(120000)
    const { page } = remote
    const gate = createModelGate()
    const receipt = createModelGate()
    const addition = 'Review the chart in the screenshot.'
    const next = 'Use the English template.'
    const answer = 'The template is ready.'
    model.respond(request => request.text.includes(next) ? { text: answer } : { text: 'Preparing the report.', hold: gate.promise })
    await remote.login()
    await navigateToChat(page)
    const editor = page.locator('textarea').first()
    const image = page.getByTitle('Remove image', { exact: true })
    const restore = page.getByRole('button', { name: 'Restore', exact: true })
    const requests: AgentSendRequest[] = []
    page.on('request', request => {
      if (request.method() === 'POST' && /\/api\/agent\/(message|inject-message)$/.test(new URL(request.url()).pathname)) requests.push(request.postDataJSON())
    })
    let intercepted = false
    await page.route('**/api/agent/inject-message', async route => {
      if (route.request().postDataJSON().message !== addition) return route.continue()
      if (loss === 'after-host') {
        const response = await route.fetch({ maxRetries: 0 })
        expect(await response.json()).toMatchObject({ success: true })
      }
      intercepted = true
      await receipt.promise
      await route.abort('connectionreset')
    })
    try {
      await sendRemote(page, 'Prepare a short report.')
      await expect(page.locator('.message-assistant').last()).toContainText('Preparing the report.')
      const buffer = PNG.sync.write({ width: 2, height: 2, data: Buffer.alloc(16, 218) })
      await page.locator('input[type="file"]').setInputFiles({ name: 'chart.png', mimeType: 'image/png', buffer })
      await expect(image).toHaveCount(1)
      await sendRemote(page, addition)
      await expect.poll(() => intercepted).toBe(true)
      await editor.fill(next)
      receipt.release()
      await expect(page.getByRole('heading', { name: /Delivery unconfirmed/ })).toBeVisible()
      await expect(restore).toBeVisible()
      await expect(editor).toHaveValue(next)
      await expect(image).toHaveCount(0)
      if (loss === 'before-host') {
        for (const width of [1440, 390]) {
          await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 })
          for (const theme of ['dark', 'light'] as const) {
            await setTheme(page, theme)
            await expect(restore).toBeInViewport()
            await page.locator('[data-onboarding="send-button"]').click({ trial: true, timeout: 2000 })
            await page.getByTitle('Stop generation (Esc)', { exact: true }).click({ trial: true, timeout: 2000 })
            await expect(page.getByRole('heading', { name: /Delivery unconfirmed/ })).toBeVisible()
            expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true)
            await page.screenshot({ path: info.outputPath(`returned-input-${width}-${theme}.png`), animations: 'disabled' })
          }
        }
      }
      await restore.click()
      await expect(page.getByText('Finish your current draft before restoring this message.', { exact: true })).toBeVisible()
      await expect(editor).toHaveValue(next)
      await editor.press('Enter')
      await expect(editor).toHaveValue('')
      await expect.poll(() => requests.length).toBe(3)
      expect(requests.map(item => [item.message, item.images?.length ?? 0])).toEqual([['Prepare a short report.', 0], [addition, 1], [next, 0]])
      await expect.poll(async () => {
        const result = await acceptanceApp.window.evaluate(async id => (await (window as unknown as { halo: HaloAPI }).halo.getConversation('halo-temp', id)).data, requests[0].conversationId)
        return (result as { messages: TranscriptMessage[] }).messages.some(m => m.role === 'user' && m.content === next && !m.images?.length)
      }).toBe(true)
      gate.release()
      await expect(page.locator('.message-assistant').last()).toContainText(answer, { timeout: 30000 })
      await waitForAcceptanceIdle(acceptanceApp.window, requests[0].conversationId)
      await restore.click()
      await expect(editor).toHaveValue(addition)
      await expect(image).toHaveCount(1)
      await expect(restore).toHaveCount(0)
      expect(requests).toHaveLength(3)
      const received = model.exchanges.filter(x => x.request.text.includes(next))
      expect(received).toHaveLength(1)
      expect(received[0].request.text.includes(addition)).toBe(loss === 'after-host')
      const blocks = received[0].request.messages.flatMap(m => Array.isArray(m.content) ? m.content : [])
      expect(blocks.filter(b => b.type === 'image_url' || b.type === 'image')).toHaveLength(loss === 'after-host' ? 1 : 0)
    } finally { receipt.release(); gate.release() }
  })
}

for (const ending of ['stopped', 'replaced', 'completed'] as const) {
  test(`a delayed addition belongs to the original remote reply: ${ending}`, acceptance('remote.session.late-addition', { ending }), async ({ acceptanceApp, model, remote }) => {
    test.setTimeout(120000)
    const { page } = remote
    const first = createModelGate(), second = createModelGate(), delay = createModelGate()
    const start = 'Check the first draft.'
    const addition = 'Review the old appendix too.'
    const replacement = 'New task: check punctuation.'
    const ordinary: AgentSendRequest[] = []
    model.respond(request => request.text.includes(addition) ? { text: 'Appendix reviewed.' }
      : request.text.includes(replacement) ? { text: 'Checking punctuation.', hold: second.promise }
        : { text: 'Checking the draft.', hold: first.promise })
    await remote.login()
    await navigateToChat(page)
    const editor = page.locator('textarea').first()
    const stop = page.getByTitle('Stop generation (Esc)', { exact: true })
    let target: string | undefined
    page.on('request', request => {
      if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/agent/message') ordinary.push(request.postDataJSON())
    })
    await page.route('**/api/agent/inject-message', async route => {
      target = route.request().postDataJSON().expectedTurnId
      await delay.promise
      await route.continue()
    })
    try {
      await sendRemote(page, start)
      await expect(page.locator('.message-assistant').last()).toContainText('Checking the draft.')
      await sendRemote(page, addition)
      await expect.poll(() => target).toBeTruthy()
      if (ending === 'completed') first.release()
      else {
        await stop.click()
        await expect.poll(() => model.exchanges[0].cancelled).toBe(true)
      }
      await expect(stop).toHaveCount(0)
      const { conversationId, spaceId } = ordinary[0]
      await expect.poll(() => acceptanceApp.window.evaluate(async id => {
        const { data } = await (window as unknown as { halo: HaloAPI }).halo.getSessionState(id)
        return (data as { isActive: boolean }).isActive
      }, conversationId)).toBe(false)
      if (ending === 'replaced') {
        await sendRemote(page, replacement)
        await expect(page.locator('.message-assistant').last()).toContainText('Checking punctuation.')
      }
      const reply = page.waitForResponse('**/api/agent/inject-message')
      delay.release()
      expect(await (await reply).json()).toMatchObject({ success: false, code: ending === 'completed' ? 'NO_ACTIVE_TURN' : 'STALE_TURN' })
      if (ending === 'completed') {
        await expect(page.locator('.message-assistant').last()).toContainText('Appendix reviewed.', { timeout: 30000 })
        await expect(editor).toHaveValue('')
        expect(ordinary[1]).toMatchObject({ expectedTurnId: target, spaceId, conversationId, message: addition })
      } else {
        await expect(editor).toHaveValue(addition)
        if (ending === 'replaced') {
          await expect(stop).toBeVisible()
          second.release()
        }
      }
      await expect(stop).toHaveCount(0)
      const expected = ending === 'completed' ? [start, addition] : ending === 'replaced' ? [start, replacement] : [start]
      expect(ordinary.map(r => r.message)).toEqual(expected)
      expect(model.exchanges.filter(x => x.request.text.includes(addition))).toHaveLength(ending === 'completed' ? 1 : 0)
      const saved = JSON.parse(readFileSync(join(acceptanceApp.profile, '.halo/temp/conversations', `${conversationId}.json`), 'utf8')) as { messages: TranscriptMessage[] }
      expect(saved.messages.filter(m => m.role === 'user').map(m => m.content)).toEqual(expected)
    } finally { delay.release(); first.release(); second.release() }
  })
}

test('quick input stays in the editor until the host has started the reply', acceptance('remote.session.starting-reply'), async ({ model, remote }) => {
  const { page } = remote
  const transit = createModelGate(), first = createModelGate()
  const draft = 'Keep this appendix separate.'
  const replacement = 'Start a different review.'
  model.respond(request => request.text.includes(replacement) ? { text: 'Different review complete.' } : { text: 'Starting the review.', hold: first.promise })
  await remote.login()
  await navigateToChat(page)
  const editor = page.locator('textarea').first()
  const stop = page.getByTitle('Stop generation (Esc)', { exact: true })
  const issued: string[] = []
  page.on('request', request => {
    if (request.method() === 'POST' && /\/api\/agent\/(message|inject-message)$/.test(new URL(request.url()).pathname)) issued.push(request.postDataJSON().message)
  })
  await page.route('**/api/agent/message', async route => { await transit.promise; await route.continue() }, { times: 1 })
  try {
    const initial = page.waitForRequest('**/api/agent/message')
    await sendRemote(page, 'Review the draft.')
    const { spaceId, conversationId } = (await initial).postDataJSON() as AgentSendRequest
    await expect(stop).toBeVisible()
    await editor.fill(draft)
    await expect(page.locator('[data-onboarding="send-button"]')).toBeDisabled()
    await editor.press('Enter')
    await expect(editor).toHaveValue(draft)
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
    remote.disconnect()
    await expect(page.getByText('Reconnecting...', { exact: true })).toBeVisible()
    const history = page.waitForResponse(`**/api/spaces/${spaceId}/conversations/${conversationId}`, { timeout: 30000 })
    remote.reconnect()
    expect(await (await history).json()).toMatchObject({ success: true, data: { messages: [] } })
    await expect(page.getByText('Reconnecting...', { exact: true })).toHaveCount(0)
    await expect(page.locator('.message-user').filter({ hasText: 'Review the draft.' })).toBeVisible()
    await expect(stop).toBeVisible()
    await expect(page.locator('[data-onboarding="send-button"]')).toBeDisabled()
    await editor.press('Enter')
    await expect(editor).toHaveValue(draft)
    expect(issued).toEqual(['Review the draft.'])
    expect(model.exchanges).toHaveLength(0)
    transit.release()
    await expect(page.locator('.message-assistant').last()).toContainText('Starting the review.')
    await expect(page.locator('[data-onboarding="send-button"]')).toBeEnabled()
    await expect(editor).toHaveValue(draft)
    await stop.click()
    await expect.poll(() => model.exchanges[0]?.cancelled).toBe(true)
    await expect(stop).toHaveCount(0)
    await expect(editor).toHaveValue(draft)
    await sendRemote(page, replacement)
    await expect(page.locator('.message-assistant').last()).toContainText('Different review complete.')
    await expect(stop).toHaveCount(0)
    expect(issued).toEqual(['Review the draft.', replacement])
    expect(model.exchanges).toHaveLength(2)
    expect(model.exchanges.some(x => x.request.text.includes(draft))).toBe(false)
  } finally { transit.release(); first.release() }
})

async function startOnDesktop(window: Page, target: AgentSendRequest, message: string) {
  const { conversationId, spaceId } = target
  const result = await window.evaluate(request => (globalThis as unknown as { halo: HaloAPI }).halo.sendMessage(request), { spaceId, conversationId, message })
  expect(result.success).toBe(true)
}

test('a rejected fallback leaves the replacement running and stoppable', acceptance('remote.session.replaced-fallback'), async ({ acceptanceApp, model, remote }) => {
  const { page } = remote
  const first = createModelGate(), next = createModelGate(), addition = createModelGate(), fallback = createModelGate()
  const old = 'Include the discarded appendix.'
  const replacement = 'New desktop instructions.'
  model.respond(request => request.text.includes(replacement) ? { text: 'Working on the new instructions.', hold: next.promise } : { text: 'First response.', hold: first.promise })
  await remote.login()
  await navigateToChat(page)
  const stop = page.getByTitle('Stop generation (Esc)', { exact: true })
  await page.route('**/api/agent/inject-message', async route => { await addition.promise; await route.continue() })
  try {
    const initial = page.waitForRequest('**/api/agent/message')
    await sendRemote(page, 'Read this brief.')
    const target = (await initial).postDataJSON() as AgentSendRequest
    await expect(page.locator('.message-assistant').last()).toContainText('First response.')
    const injected = page.waitForRequest('**/api/agent/inject-message')
    await sendRemote(page, old)
    const original = (await injected).postDataJSON().expectedTurnId
    expect(original).toBeTruthy()
    first.release()
    await expect(stop).toHaveCount(0)
    await page.route('**/api/agent/message', async route => { await fallback.promise; await route.continue() })
    const followUp = page.waitForRequest('**/api/agent/message')
    addition.release()
    expect((await followUp).postDataJSON()).toMatchObject({ expectedTurnId: original, message: old })
    await startOnDesktop(acceptanceApp.window, target, replacement)
    await expect(page.locator('.message-assistant').last()).toContainText('Working on the new instructions.')
    const refused = page.waitForResponse('**/api/agent/message')
    fallback.release()
    expect(await (await refused).json()).toMatchObject({ success: false })
    await expect(page.locator('textarea').first()).toHaveValue(old)
    await expect(page.locator('.message-user').filter({ hasText: old })).toHaveCount(0)
    await expect(page.getByText('Failed to send message', { exact: true })).toHaveCount(0)
    await stop.click()
    await expect.poll(() => model.exchanges[1]?.cancelled).toBe(true)
    await expect(stop).toHaveCount(0)
    expect(model.exchanges).toHaveLength(2)
    expect(model.exchanges.some(x => x.request.text.includes(old))).toBe(false)
  } finally { first.release(); next.release(); addition.release(); fallback.release() }
})

test('after reconnect the browser adds to the reply started on desktop while offline', acceptance('remote.session.reconnect-replacement'), async ({ acceptanceApp, model, remote }) => {
  test.setTimeout(90000)
  const { page } = remote
  const first = createModelGate(), next = createModelGate()
  const replacement = 'Switch to the current report.'
  const addition = 'Check the new totals too.'
  model.respond(request => request.text.includes(addition) ? { text: 'New totals checked.' }
    : request.text.includes(replacement) ? { text: 'Checking the new report.', hold: next.promise }
      : { text: 'Checking the old report.', hold: first.promise })
  await remote.login()
  await navigateToChat(page)
  try {
    const initial = page.waitForRequest('**/api/agent/message')
    await sendRemote(page, 'Start with the old report.')
    const target = (await initial).postDataJSON() as AgentSendRequest
    await expect(page.locator('.message-assistant').last()).toContainText('Checking the old report.')
    remote.disconnect()
    await expect(page.getByText('Reconnecting...', { exact: true })).toBeVisible()
    const desktop = acceptanceApp.window
    await desktop.evaluate(id => (globalThis as unknown as { halo: HaloAPI }).halo.stopGeneration(id), target.conversationId)
    await expect.poll(() => model.exchanges[0]?.cancelled).toBe(true)
    const state = () => desktop.evaluate(async id => (await (globalThis as unknown as { halo: HaloAPI }).halo.getSessionState(id)).data as { isActive: boolean; inputTurnId?: string }, target.conversationId)
    await expect.poll(async () => (await state()).isActive).toBe(false)
    await startOnDesktop(desktop, target, replacement)
    await expect.poll(() => model.exchanges[1]?.request.text.includes(replacement)).toBe(true)
    const current = (await state()).inputTurnId
    expect(current).toBeTruthy()
    const recovery = page.waitForResponse(`**/api/agent/session/${target.conversationId}`, { timeout: 30000 })
    remote.reconnect()
    expect(await (await recovery).json()).toMatchObject({ data: { isActive: true, inputTurnId: current } })
    await expect(page.getByText('Reconnecting...', { exact: true })).toHaveCount(0)
    const receipt = page.waitForResponse('**/api/agent/inject-message')
    await sendRemote(page, addition)
    const response = await receipt
    expect(response.request().postDataJSON()).toMatchObject({ message: addition, expectedTurnId: current })
    expect(await response.json()).toMatchObject({ success: true })
    next.release()
    await expect(page.locator('.message-assistant').last()).toContainText('New totals checked.', { timeout: 30000 })
    await expect(page.getByTitle('Stop generation (Esc)', { exact: true })).toHaveCount(0)
    expect(model.exchanges).toHaveLength(3)
    expect(model.exchanges[2].request.text).toContain(replacement)
    expect(model.exchanges[2].request.text.split(addition)).toHaveLength(2)
  } finally { first.release(); next.release() }
})

test('an unconfirmed addition and a refused ordinary send keep their own images', acceptance('remote.session.two-refusals'), async ({ model, remote }) => {
  const { page } = remote
  const reply = createModelGate(), first = createModelGate(), second = createModelGate()
  const editor = page.locator('textarea').first()
  const restore = page.getByRole('button', { name: 'Restore', exact: true })
  const issued: string[] = []
  model.respond(() => ({ text: 'Original response.', hold: reply.promise }))
  await remote.login()
  await navigateToChat(page)
  const submit = async (name: string, color: number) => {
    const buffer = PNG.sync.write({ width: 2, height: 2, data: Buffer.alloc(16, color) })
    await page.locator('input[type="file"]').setInputFiles({ name: `${name}.png`, mimeType: 'image/png', buffer })
    await expect(page.getByTitle('Remove image', { exact: true })).toHaveCount(1)
    await sendRemote(page, name)
  }
  try {
    await sendRemote(page, 'Review these files.')
    await expect(page.locator('.message-assistant').last()).toContainText('Original response.')
    await page.route('**/api/agent/inject-message', async route => {
      issued.push(route.request().postDataJSON().message)
      await first.promise
      await route.abort('connectionreset')
    })
    await submit('First diagram', 110)
    await expect.poll(() => issued).toEqual(['First diagram'])
    reply.release()
    await expect(page.getByTitle('Stop generation (Esc)', { exact: true })).toHaveCount(0)
    await page.route('**/api/agent/message', async route => {
      issued.push(route.request().postDataJSON().message)
      await second.promise
      await route.fulfill({ status: 413, body: 'Request too large' })
    })
    await submit('Second diagram', 195)
    await expect.poll(() => issued).toEqual(['First diagram', 'Second diagram'])
    first.release()
    await expect(restore).toBeVisible()
    await expect(editor).toHaveValue('')
    second.release()
    await expect(editor).toHaveValue('Second diagram')
    await expect(page.getByTitle('Remove image', { exact: true })).toHaveCount(1)
    const preview = page.getByAltText('Second diagram.png', { exact: true })
    await preview.hover()
    await page.getByTitle('Remove image', { exact: true }).click()
    await editor.fill('')
    await restore.click()
    await expect(editor).toHaveValue('First diagram')
    await expect(page.getByAltText('First diagram.png', { exact: true })).toBeVisible()
    await expect(page.getByTitle('Remove image', { exact: true })).toHaveCount(1)
    expect(issued).toEqual(['First diagram', 'Second diagram'])
    expect(model.exchanges).toHaveLength(1)
  } finally { reply.release(); first.release(); second.release() }
})

for (const images of ['single', 'multiple'] as const) {
  test(`remote ${images} images above the small JSON limit reach the model and survive refresh`, acceptance('remote.session.images', { images }), async ({ acceptanceApp, model, remote }, info) => {
    test.setTimeout(120000)
    const count = images === 'single' ? 1 : 2
    const width = images === 'single' ? 256 : 128
    const height = images === 'single' ? 192 : 128
    const fixtures = Array.from({ length: count }, (_, index) => {
      const pixels = randomBytes(width * height * 4)
      for (let at = 3; at < pixels.length; at += 4) pixels[at] = 255
      pixels.set([64 + index * 64, 96, 160, 255], 0)
      const buffer = PNG.sync.write({ width, height, data: pixels })
      expect(PNG.sync.read(buffer).data.equals(pixels)).toBe(true)
      return { name: `remote-image-${index + 1}.png`, mimeType: 'image/png', buffer, pixels }
    })
    const message = `Remote images: ${images}.`
    const reply = 'The remote image message arrived.'
    model.respond(() => ({ text: reply }))
    await remote.login()
    if (images === 'multiple') await remote.page.setViewportSize({ width: 390, height: 844 })
    await navigateToChat(remote.page)
    await remote.page.locator('input[type="file"]').setInputFiles(fixtures.map(({ name, mimeType, buffer }) => ({ name, mimeType, buffer })))
    await expect(remote.page.getByTitle('Remove image', { exact: true })).toHaveCount(count)

    const requestPromise = remote.page.waitForRequest(request => request.method() === 'POST' && new URL(request.url()).pathname === '/api/agent/message')
    await sendRemote(remote.page, message)
    const request = await requestPromise
    const requestBytes = request.postDataBuffer()!.length
    const sent = request.postDataJSON() as AgentSendRequest
    expect(requestBytes).toBeGreaterThan(100 * 1024)
    expect(sent.images).toHaveLength(count)
    for (const [index, image] of sent.images!.entries()) {
      expect(image.mediaType).toBe('image/png')
      const decoded = PNG.sync.read(Buffer.from(image.data, 'base64'))
      expect({ width: decoded.width, height: decoded.height }).toEqual({ width, height })
      expect(decoded.data.equals(fixtures[index].pixels)).toBe(true)
      if (images === 'multiple') expect(Buffer.byteLength(image.data)).toBeLessThan(100 * 1024)
    }
    const response = await request.response()
    expect(response?.status()).toBe(200)
    expect(await response!.json()).toMatchObject({ success: true })
    await expect(remote.page.locator('.message-assistant').last()).toContainText(reply)
    await waitForAcceptanceIdle(acceptanceApp.window, sent.conversationId)
    await expect(remote.page.getByTitle('Stop generation (Esc)', { exact: true })).toHaveCount(0)

    const exchanges = model.exchanges.filter(exchange => exchange.request.lastUserText.includes(message))
    expect(exchanges).toHaveLength(1)
    const received = exchanges[0].request.messages.filter(item => item.role === 'user')
      .flatMap(item => Array.isArray(item.content) ? item.content : [])
      .filter(part => part.type === 'image' || part.type === 'image_url')
    expect(received).toHaveLength(count)
    for (const [index, image] of received.entries()) {
      const expected = sent.images![index]
      expect(image.type === 'image_url'
        ? image.image_url?.url === `data:${expected.mediaType};base64,${expected.data}`
        : image.source?.media_type === expected.mediaType && image.source?.data === expected.data).toBe(true)
    }

    expect(sent.spaceId).toBe('halo-temp')
    const file = join(acceptanceApp.profile, '.halo/temp/conversations', `${sent.conversationId}.json`)
    const saved = JSON.parse(readFileSync(file, 'utf8')) as { title: string; messages: TranscriptMessage[] }
    const user = saved.messages.find(item => item.role === 'user' && item.content === message)!
    expect(user).toBeTruthy()
    expect(JSON.stringify(user.images) === JSON.stringify(sent.images)).toBe(true)
    await remote.page.reload()
    await navigateToChat(remote.page)
    if (images === 'multiple') {
      await remote.page.getByTitle('Conversation history', { exact: true }).click()
      await remote.page.locator('p.truncate').filter({ hasText: saved.title }).click()
    } else {
      await remote.page.getByText(saved.title, { exact: true }).first().click()
    }
    await expect(remote.page.locator('.message-user')).toHaveCount(1)
    await expect(remote.page.locator('.message-assistant').last()).toContainText(reply)
    const restored = remote.page.locator(`[data-message-id="${user.id}"] img`)
    await expect(restored).toHaveCount(count)
    await expect.poll(() => restored.evaluateAll(nodes => nodes.map(node => {
      const image = node as HTMLImageElement
      return { loaded: image.complete && image.naturalWidth > 0, width: image.naturalWidth, height: image.naturalHeight }
    }))).toEqual(Array.from({ length: count }, () => ({ loaded: true, width, height })))
    expect(await restored.evaluateAll((nodes, sources) => nodes.every((node, index) => (node as HTMLImageElement).src === sources[index]),
      sent.images!.map(image => `data:${image.mediaType};base64,${image.data}`))).toBe(true)
    expect(JSON.parse(readFileSync(file, 'utf8')).messages).toEqual(saved.messages)
    expect(model.exchanges.filter(exchange => exchange.request.lastUserText.includes(message))).toHaveLength(1)
    await info.attach('remote-image-delivery', { body: JSON.stringify({ images, count, requestBytes, viewport: remote.page.viewportSize(), storedMessageId: user.id }), contentType: 'application/json' })
  })
}

test('rotating the access code rejects old browser requests and requires a fresh UI login', acceptance('remote.access.rotate'), async ({ acceptanceApp, model, remote }) => {
  test.setTimeout(120000)
  model.respond(request => {
    if (request.lastUserText.includes('Confirm my original remote login.')) return { text: 'Your original remote login works.' }
    if (request.lastUserText.includes('Confirm my renewed remote login.')) return { text: 'Your renewed remote login works.' }
    throw new Error(`An unauthorized or unexpected remote message reached the model: ${request.sequence}`)
  })
  await remote.login()
  await navigateToChat(remote.page)
  await sendRemote(remote.page, 'Confirm my original remote login.')
  await expect(remote.page.locator('.message-assistant').last()).toContainText('Your original remote login works.')
  await expect(remote.page.getByTitle('Stop generation (Esc)', { exact: true })).toHaveCount(0)
  const oldCode = await remote.page.evaluate(() => localStorage.getItem('halo_remote_token'))
  const changed = await acceptanceApp.window.evaluate(() => (globalThis as unknown as { halo: HaloAPI }).halo.regenerateRemotePassword())
  expect(changed.success).toBe(true)
  const newCode = (changed.data as { server: { token: string } }).server.token
  expect(newCode === oldCode).toBe(false)
  await sendRemote(remote.page, 'This old connection must not start work.')
  await expect(remote.page.getByPlaceholder('Access Code', { exact: true })).toBeVisible({ timeout: 30000 })
  expect(model.exchanges).toHaveLength(1)
  await remote.page.getByPlaceholder('Access Code', { exact: true }).fill(oldCode!)
  await remote.page.getByRole('button', { name: 'Connect', exact: true }).click()
  await expect(remote.page.getByText('Invalid code', { exact: true })).toBeVisible()
  await remote.login(newCode)
  await navigateToChat(remote.page)
  await sendRemote(remote.page, 'Confirm my renewed remote login.')
  await expect(remote.page.locator('.message-assistant').last()).toContainText('Your renewed remote login works.')
  await expect(remote.page.getByTitle('Stop generation (Esc)', { exact: true })).toHaveCount(0)
  expect(model.exchanges).toHaveLength(2)
})
