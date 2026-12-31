/**
 * A reply's work, read the way a person reads it: the answer first, what the
 * AI said along the way one click away, the operations between on request,
 * each operation's existing result one more click away, and the task plan in
 * view whatever the operations switch says. The real application runs; only
 * the model endpoint is scripted.
 */

import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { Locator, Page } from '@playwright/test'
import type { HaloAPI } from '../../../src/preload'
import type { Thought } from '../../../src/shared/types/transcript'
import { test, expect, acceptance, sendAcceptanceMessage, waitForAcceptanceIdle } from '../fixtures/acceptance-app'
import { openManagedConversation, seedManagedConversation, seedManagedSpace } from '../fixtures/acceptance-management'
import { createModelGate, modelTool, type ModelReply, type ModelRequest } from '../fixtures/acceptance-model'
import { seedDigitalHumanChat, type SeededDigitalHumanChat } from '../fixtures/seed-digital-human-chat'
import { navigateToChat, openDigitalHumanConversation, setTheme } from '../fixtures/helpers'

test.setTimeout(120000)

const FIRST_WORDS = 'I will check the edges first.'
const SECOND_WORDS = 'The edges pass. Now the hand-off records.'
const ANSWER = 'Found a gap in the hand-off: step 4 is never read back.'
const PLAN = ['Check the edges', 'Read the hand-off records', 'Report the gap']

function plan(done: number) {
  return PLAN.map((content, index) => ({
    content,
    activeForm: `Working on: ${content}`,
    status: index < done ? 'completed' : index === done ? 'in_progress' : 'pending',
  }))
}

function done(request: ModelRequest, id: string): boolean {
  return request.toolResults.some(result => result.id === id)
}

/** The plan tool may be offered directly or only after a tool search; reach it either way. */
function writePlan(request: ModelRequest, id: string, todos: unknown): ModelReply {
  if (request.tools.some(tool => tool === 'TodoWrite' || tool.endsWith('__TodoWrite'))) return { tools: [modelTool(request, 'TodoWrite', { todos }, id)] }
  return { tools: [modelTool(request, 'ToolSearch', { query: 'select:TodoWrite', max_results: 1 }, `${id}-search`)] }
}

async function topOf(locator: Locator): Promise<number> {
  const box = await locator.boundingBox()
  if (!box) throw new Error('Expected the element to be laid out')
  return box.y
}

async function noSidewaysScroll(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true)
}

for (const viewport of ['1280', '390'] as const) {
  test(`a finished reply reads answer first, then words, then operations (${viewport}px)`,
    acceptance('chat.work-history.finished', { viewport }), async ({ window, model }, info) => {
      const space = await seedManagedSpace(window, `Work history ${viewport}`)
      const records = Array.from({ length: 6 }, (_, index) => join(space.path, 'handoff', `step-${index + 1}.md`))
      const marker = randomUUID().slice(0, 8)
      mkdirSync(join(space.path, 'handoff'), { recursive: true })
      records.forEach((file, index) => writeFileSync(file, `Hand-off step ${index + 1} record ${marker}\n`))
      const conversation = await seedManagedConversation(window, space.id, 'Hand-off review', [])

      model.respond(request => {
        if (!request.tools.length) return { text: 'Hand-off review' }
        if (!done(request, 'wh-command')) {
          return { text: FIRST_WORDS, tools: [modelTool(request, 'Bash', { command: `printf 'edges-ok-${marker}'`, description: 'Check the edges' }, 'wh-command')] }
        }
        if (!done(request, 'wh-plan')) return writePlan(request, 'wh-plan', plan(1))
        if (!done(request, 'wh-read-1')) {
          return { text: SECOND_WORDS, tools: records.map((file, index) => modelTool(request, 'Read', { file_path: file }, `wh-read-${index + 1}`)) }
        }
        if (!done(request, 'wh-plan-done')) return writePlan(request, 'wh-plan-done', plan(3))
        return { text: ANSWER }
      })

      await openManagedConversation(window, conversation.title, space.id, { empty: true })
      const turn = await sendAcceptanceMessage(window, 'Review the hand-off records and tell me what is missing.')
      await waitForAcceptanceIdle(window, turn.conversationId, { timeout: 60000 })
      await window.setViewportSize({ width: Number(viewport), height: 844 })

      // Answer first: the work is one folded line above it.
      const reply = window.locator('[data-transcript-index]').filter({ hasText: ANSWER }).last()
      await expect(reply.locator('.message-assistant')).toContainText(ANSWER)
      const header = reply.getByRole('button', { name: /^Work process/ })
      await expect(header).toHaveAttribute('aria-expanded', 'false')
      await expect(reply.getByText(FIRST_WORDS, { exact: true })).toHaveCount(0)
      await expect(reply.getByText('Task plan', { exact: true })).toHaveCount(0)

      // One click: what was said, in order, with the work between as one line each; the plan follows.
      await header.click()
      const first = reply.getByText(FIRST_WORDS, { exact: true })
      const second = reply.getByText(SECOND_WORDS, { exact: true })
      await expect(first).toBeVisible()
      await expect(second).toBeVisible()
      await expect(reply.getByText(ANSWER, { exact: true })).toHaveCount(1)
      await expect(reply.getByRole('button', { name: /operation details/ })).toHaveCount(0)
      await expect(reply.getByText('Task plan', { exact: true })).toBeVisible()
      await expect(reply.getByText(PLAN[2], { exact: true })).toBeVisible()
      await expect(reply.getByRole('button', { name: /^TodoWrite/ })).toHaveCount(0)
      // A stretch with one operation is that operation's own line.
      const commandLine = reply.getByRole('button', { name: /^Command · printf/ })
      const reads = reply.getByRole('button', { name: 'Read 6 files', exact: true })
      await expect(commandLine).toBeVisible()
      await expect(reads).toBeVisible()
      expect(await topOf(first)).toBeLessThan(await topOf(commandLine))
      expect(await topOf(commandLine)).toBeLessThan(await topOf(second))
      expect(await topOf(second)).toBeLessThan(await topOf(reads))
      // Six reads are one line: none is drawn until it is opened.
      await expect(reply.getByRole('button', { name: /^Read · handoff/ })).toHaveCount(0)
      await info.attach(`timeline-${viewport}`, { body: await window.screenshot(), contentType: 'image/png' })

      // One click on an operation shows Halo's existing result for it; the line keeps its shape.
      const command = commandLine
      const closedBox = await command.boundingBox()
      await command.click()
      await expect(reply.getByText(`edges-ok-${marker}`).first()).toBeVisible()
      const openBox = await command.boundingBox()
      expect(Math.round(openBox!.height)).toBe(Math.round(closedBox!.height))
      await reads.click()
      await expect(reply.getByRole('group', { name: 'Read 6 files', exact: true })).toHaveCount(0)
      const readRows = reply.getByRole('button', { name: /^Read · handoff\/step-\d\.md$/ })
      await expect(readRows).toHaveCount(6)
      await readRows.nth(3).click()
      await expect(reply.getByText(`Hand-off step 4 record ${marker}`).first()).toBeVisible()
      await noSidewaysScroll(window)
      await info.attach(`operations-${viewport}`, { body: await window.screenshot(), contentType: 'image/png' })

      // Closing the stretch keeps the words and the plan.
      await reads.click()
      await expect(readRows).toHaveCount(0)
      await expect(second).toBeVisible()
      await expect(reply.getByText('Task plan', { exact: true })).toBeVisible()
    })
}

for (const viewport of ['1280', '390'] as const) {
  test(`long tool groups scroll in place without taking over the reply (${viewport}px)`, {
    annotation: { type: 'acceptance', description: JSON.stringify({ caseId: 'chat.work-history.long-tool-group', evidence: 'ui', mode: 'none', variant: { viewport } }) },
  }, async ({ window }, info) => {
    const answer = 'The records are ready to review.'
    const space = await seedManagedSpace(window, `Long tool group ${viewport}`)
    const conversation = await seedManagedConversation(window, space.id, 'Long tool group', [
      { role: 'assistant', content: Array.from({ length: 35 }, (_, index) => `Earlier hand-off note ${index + 1}.`).join('\n\n') },
      { role: 'user', content: 'Review the hand-off records.' }, { role: 'assistant', content: answer },
    ])
    const thoughts: Thought[] = Array.from({ length: 60 }, (_, index) => {
      const timestamp = new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString()
      return {
        id: `read-${index + 1}`, type: 'tool_use', content: '', toolName: 'Read',
        toolInput: { file_path: `record-${index + 1}.md` }, timestamp,
        toolResult: { output: `Evidence for record ${index + 1}`, isError: false, timestamp },
      }
    })
    const saved = await window.evaluate(({ spaceId, id, thoughts }) => (globalThis as unknown as { halo: HaloAPI }).halo
      .updateLastMessage(spaceId, id, { thoughts }), { spaceId: space.id, id: conversation.id, thoughts })
    expect(saved.success).toBe(true)
    expect(saved.data).toBeTruthy()
    await openManagedConversation(window, conversation.title, space.id)
    await window.setViewportSize({ width: Number(viewport), height: 844 })

    const reply = window.locator('[data-transcript-index]').filter({ hasText: answer }).last()
    await reply.getByRole('button', { name: /^Work process/ }).click()
    const heading = reply.getByRole('button', { name: 'Read 60 files', exact: true })
    await heading.click()
    const list = reply.getByRole('group', { name: 'Read 60 files', exact: true })
    await expect(list.getByRole('button', { name: /^Read · record-/ })).toHaveCount(50)
    await expect.poll(() => list.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThanOrEqual(1)
    const size = await list.evaluate(el => ({ height: el.clientHeight, total: el.scrollHeight, viewport: innerHeight }))
    expect(size.height).toBeLessThanOrEqual(size.viewport / 2)
    expect(size.total).toBeGreaterThan(size.height)
    await noSidewaysScroll(window)
    for (const theme of ['dark', 'light'] as const) {
      await setTheme(window, theme)
      await list.scrollIntoViewIfNeeded()
      await info.attach(`long-tool-group-${viewport}-${theme}`, { body: await window.screenshot(), contentType: 'image/png' })
    }

    await list.getByRole('button', { name: 'Read · record-60.md', exact: true }).click()
    await expect(list.getByText('Evidence for record 60', { exact: true })).toBeVisible()
    await list.evaluate(el => { el.scrollTop = 0 })
    await list.getByRole('button', { name: 'Show 10 earlier steps', exact: true }).click()
    await expect(list.getByRole('button', { name: /^Read · record-/ })).toHaveCount(60)
    await expect(list.getByRole('button', { name: 'Read · record-60.md', exact: true })).toHaveAttribute('aria-expanded', 'true')
    await list.evaluate(el => { el.scrollTop = 0 })
    const chat = window.getByTestId('transcript-scroller')
    await list.hover()
    const before = await chat.evaluate(el => el.scrollTop)
    expect(before).toBeGreaterThan(0)
    await window.mouse.wheel(0, -220)
    await expect.poll(() => chat.evaluate(el => el.scrollTop)).toBeLessThan(before)
    await heading.click()
    await expect(list).toHaveCount(0)
    await expect(reply.locator('.message-assistant')).toContainText(answer)
  })
}

test('a running reply keeps its latest words in view and shows them once when opened',
  acceptance('chat.work-history.running'), async ({ window, model }, info) => {
    const LATEST = 'Now verifying the hand-off timing.'
    const gate = createModelGate()
    const space = await seedManagedSpace(window, 'Work history live')
    const conversation = await seedManagedConversation(window, space.id, 'Live hand-off review', [])
    model.respond(request => {
      if (!request.tools.length) return { text: 'Live hand-off review' }
      if (!done(request, 'live-command')) {
        return { text: FIRST_WORDS, tools: [modelTool(request, 'Bash', { command: "printf 'edges-ok'", description: 'Check the edges' }, 'live-command')] }
      }
      if (!done(request, 'live-plan')) return writePlan(request, 'live-plan', plan(1))
      return { text: LATEST, hold: gate.promise }
    })

    await openManagedConversation(window, conversation.title, space.id, { empty: true })
    const turn = await sendAcceptanceMessage(window, 'Check the hand-off timing.')

    // Folded: what it is doing, the plan's progress, and the latest words.
    const header = window.getByRole('button', { name: /Working on: Read the hand-off records/ })
    await expect(header).toBeVisible({ timeout: 30000 })
    await expect(header).toContainText('Tasks 1/3')
    await expect(window.getByText(LATEST, { exact: true })).toHaveCount(1)
    await expect(window.getByText(FIRST_WORDS, { exact: true })).toHaveCount(0)

    // Opened: what was said and done, in order; the latest words stay in the reply's own bubble, once; the plan in view.
    await header.click()
    await expect(window.getByText(FIRST_WORDS, { exact: true })).toBeVisible()
    await expect(window.getByText(LATEST, { exact: true })).toHaveCount(1)
    await expect(window.locator('.message-working')).toContainText(LATEST)
    expect(await topOf(window.getByText(FIRST_WORDS, { exact: true }))).toBeLessThan(await topOf(window.getByText(LATEST, { exact: true })))
    await expect(window.getByText('Task plan', { exact: true })).toBeVisible()
    await expect(header).not.toContainText('Tasks 1/3')
    await info.attach('running-open', { body: await window.screenshot(), contentType: 'image/png' })

    // Folded again: the latest words stay in view.
    await header.click()
    await expect(window.getByText(LATEST, { exact: true })).toBeVisible()
    await expect(window.getByText(FIRST_WORDS, { exact: true })).toHaveCount(0)

    // Left open when the reply finishes, the work stays open as the saved reply.
    await header.click()
    await expect(window.getByText(FIRST_WORDS, { exact: true })).toBeVisible()
    gate.release()
    await waitForAcceptanceIdle(window, turn.conversationId, { timeout: 60000 })
    const reply = window.locator('[data-transcript-index]').filter({ hasText: LATEST }).last()
    await expect(reply.locator('.message-assistant')).toContainText(LATEST)
    await expect(reply.getByRole('button', { name: /^Work process/ })).toHaveAttribute('aria-expanded', 'true')
    await expect(reply.getByText(FIRST_WORDS, { exact: true })).toBeVisible()
  })

test('a saved reminder keeps the addition, image and stop note in view',
  acceptance('automation.reminders.mixed-history'), async ({ acceptanceApp }, info) => {
    let seeded!: SeededDigitalHumanChat
    const page = await acceptanceApp.restart(profile => {
      seeded = seedDigitalHumanChat(profile, { name: 'Schedule reviewer', turnCount: 1 })
      const records = [
        { type: 'user', _isTrigger: true, _source: 'reminder', message: { role: 'user', content: [{ type: 'text', text: 'Review the schedule' }] } },
        { type: 'system', subtype: 'init' },
        { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'calendar', name: 'Read', input: {} }] } },
        { type: 'user', _isTrigger: true, _source: 'injection', _inputId: 'extra', message: { role: 'user', content: [
          { type: 'text', text: 'Include the revised dates' },
          { type: 'image', _name: 'schedule.png', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' } },
        ] } },
        { type: 'input_outcome', _inputId: 'extra', outcome: 'stopped' },
        { type: 'result', result: '' },
      ]
      appendFileSync(seeded.transcriptPath, records.map((record, i) => JSON.stringify({ ...record, _ts: new Date(Date.UTC(2026, 8, 1, 10, 1, i)).toISOString() })).join('\n') + '\n')
    })
    await navigateToChat(page)
    await openDigitalHumanConversation(page, seeded.name, seeded.turns[0].reply.slice(0, 20))
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 })
      for (const theme of ['dark', 'light'] as const) {
        await setTheme(page, theme)
        await expect(page.getByText('Include the revised dates', { exact: true })).toBeInViewport()
        await expect(page.getByTitle('schedule.png')).toBeInViewport()
        await expect(page.getByText('Stopped, not handled', { exact: true })).toBeInViewport()
        await page.screenshot({ path: info.outputPath(`reminder-${width}-${theme}.png`), animations: 'disabled' })
      }
    }
  })

test('a live work choice follows the person across conversations and restarts', acceptance('chat.work-history.preference-persistence'), async ({ acceptanceApp, model }, info) => {
  test.setTimeout(240000)
  let seeded!: SeededDigitalHumanChat
  let page = await acceptanceApp.restart(profile => { seeded = seedDigitalHumanChat(profile, { name: 'Work preference person', turnCount: 1 }) })
  const firstSpace = await seedManagedSpace(page, 'Work preference first')
  const secondSpace = await seedManagedSpace(page, 'Work preference second')
  const first = await seedManagedConversation(page, firstSpace.id, 'Work preference first chat', [])
  const second = await seedManagedConversation(page, secondSpace.id, 'Work preference second chat', [])
  const home = await seedManagedConversation(page, 'halo-temp', 'Work preference home', [])
  let gate = createModelGate()
  let sequence = 0
  model.respond(() => ({ reasoning: `Reasoning marker ${sequence}`, text: `Answer marker ${sequence}`, hold: gate.promise }))

  const start = async (expectedOpen: boolean) => {
    sequence++
    gate = createModelGate()
    const turn = await sendAcceptanceMessage(page, `Follow work ${sequence}`)
    await expect(page.getByText(`Answer marker ${sequence}`, { exact: true })).toBeVisible({ timeout: 30000 })
    const work = page.locator('.group\\/work').filter({ has: page.locator('svg.animate-spin') }).last()
    await expect(work).toHaveAttribute('aria-expanded', String(expectedOpen))
    return { turn, work }
  }
  const finish = async (turn: { conversationId: string }) => {
    gate.release()
    await waitForAcceptanceIdle(page, turn.conversationId, { timeout: 60000 })
  }

  await openManagedConversation(page, first.title, firstSpace.id, { empty: true })
  const initial = await start(false)
  await initial.work.click()
  await expect(page.locator('p', { hasText: 'Reasoning marker 1' })).toBeVisible()
  await finish(initial.turn)
  const saved = page.locator('[data-transcript-index]').filter({ hasText: 'Answer marker 1' }).last()
  await expect(saved.getByRole('button', { name: /^Work process/ })).toHaveAttribute('aria-expanded', 'true')
  await saved.getByRole('button', { name: /^Work process/ }).click()
  const following = await start(true)
  await finish(following.turn)

  await openManagedConversation(page, second.title, secondSpace.id, { empty: true })
  const otherSpace = await start(true)
  await finish(otherSpace.turn)
  page = await acceptanceApp.restart()
  await openManagedConversation(page, second.title, secondSpace.id)
  const afterRestart = await start(true)
  await afterRestart.work.click()
  await finish(afterRestart.turn)

  await openManagedConversation(page, home.title, 'halo-temp', { empty: true })
  await openDigitalHumanConversation(page, seeded.name, seeded.turns[0].reply.slice(0, 20))
  const personFolded = await start(false)
  await personFolded.work.click()
  const personReasoning = page.getByRole('button', { name: /^Reasoning/ }).last()
  await expect(personReasoning).toHaveAttribute('aria-expanded', 'true')
  await personReasoning.click()
  await finish(personFolded.turn)
  const foldedReply = page.locator('[data-transcript-index]').filter({ hasText: 'Answer marker 5' }).last()
  await expect(foldedReply.getByRole('button', { name: /^Reasoning/ })).toHaveAttribute('aria-expanded', 'false')
  const personFollowing = await start(true)
  await expect(page.locator('p', { hasText: 'Reasoning marker 6' })).toBeVisible()
  await finish(personFollowing.turn)
  const openReply = page.locator('[data-transcript-index]').filter({ hasText: 'Answer marker 6' }).last()
  await expect(openReply.locator('p', { hasText: 'Reasoning marker 6' })).toBeVisible()
  await info.attach('work-preference-journey', { body: JSON.stringify({ completedTurns: sequence }), contentType: 'application/json' })
})

test('grouped live reasoning respects a folded step as more reasoning arrives', acceptance('chat.work-history.live-preference'), async ({ window, model }, info) => {
  const continuation = createModelGate()
  const finish = createModelGate()
  const space = await seedManagedSpace(window, 'Grouped live reasoning')
  const conversation = await seedManagedConversation(window, space.id, 'Grouped live reasoning chat', [])
  model.respond(request => {
    if (!request.tools.length) return { text: 'Grouped live reasoning chat' }
    if (!done(request, 'group-one')) return { tools: [
      modelTool(request, 'Bash', { command: "printf 'group-one'", description: 'First operation' }, 'group-one'),
      modelTool(request, 'Bash', { command: "printf 'group-two'", description: 'Second operation' }, 'group-two'),
    ] }
    return { reasoning: 'First reasoning fragment', reasoningContinuation: { after: continuation.promise, text: ' and the continuation' }, text: 'Grouped reasoning answer', hold: finish.promise }
  })
  await openManagedConversation(window, conversation.title, space.id, { empty: true })
  const turn = await sendAcceptanceMessage(window, 'Show grouped reasoning.')
  const work = window.locator('.group\\/work').filter({ has: window.locator('svg.animate-spin') }).last()
  await expect(work).toBeVisible({ timeout: 30000 })
  await work.click()
  const reasoning = window.getByRole('button', { name: /^Reasoning/ })
  await expect(window.locator('p', { hasText: 'First reasoning fragment' })).toBeVisible({ timeout: 30000 })
  await expect(window.getByRole('button', { name: /group-one/ })).toHaveAttribute('aria-expanded', 'false')
  await expect(window.getByRole('button', { name: /group-two/ })).toHaveAttribute('aria-expanded', 'false')
  await expect(reasoning).toHaveAttribute('aria-expanded', 'true')
  const mobileHistory = window.getByTitle('Conversation history', { exact: true })
  for (const width of [1280, 390]) {
    await window.setViewportSize({ width, height: 844 })
    await expect(mobileHistory).toHaveCount(width === 390 ? 1 : 0)
    for (const theme of ['dark', 'light'] as const) {
      await setTheme(window, theme)
      await expect(reasoning).toBeInViewport()
      await expect(window.locator('p', { hasText: 'First reasoning fragment' })).toBeInViewport()
      await noSidewaysScroll(window)
      await info.attach(`live-reasoning-${width}-${theme}`, { body: await window.screenshot(), contentType: 'image/png' })
    }
  }
  await window.setViewportSize({ width: 1280, height: 844 })
  await expect(mobileHistory).toHaveCount(0)
  await reasoning.click()
  await expect(reasoning).toHaveAttribute('aria-expanded', 'false')
  continuation.release()
  await expect(window.getByText('Grouped reasoning answer', { exact: true })).toBeVisible({ timeout: 30000 })
  await expect(reasoning).toHaveAttribute('aria-expanded', 'false')
  await expect(window.locator('p', { hasText: 'First reasoning fragment' })).toHaveCount(0)
  finish.release()
  await waitForAcceptanceIdle(window, turn.conversationId, { timeout: 60000 })
  await expect(reasoning).toHaveAttribute('aria-expanded', 'false')
  await reasoning.click()
  await expect(window.locator('p', { hasText: 'First reasoning fragment and the continuation' })).toBeVisible()
})

test('reopening a conversation loads each saved work only when opened', acceptance('chat.work-history.lazy-saved-work'), async ({ acceptanceApp, model }) => {
  let page = await acceptanceApp.restart()
  const space = await seedManagedSpace(page, 'Lazy work history')
  const conversation = await seedManagedConversation(page, space.id, 'Lazy work history chat', [])
  let sequence = 0
  model.respond(() => ({ reasoning: `Saved reasoning ${sequence}`, text: `Saved answer ${sequence}` }))
  await openManagedConversation(page, conversation.title, space.id, { empty: true })
  for (sequence = 1; sequence <= 2; sequence++) {
    const turn = await sendAcceptanceMessage(page, `Save work ${sequence}`)
    await waitForAcceptanceIdle(page, turn.conversationId, { timeout: 60000 })
    await expect(page.getByText(`Saved answer ${sequence}`, { exact: true })).toBeVisible()
  }
  page = await acceptanceApp.restart()
  await openManagedConversation(page, conversation.title, space.id)
  const first = page.locator('[data-transcript-index]').filter({ hasText: 'Saved answer 1' }).last()
  const second = page.locator('[data-transcript-index]').filter({ hasText: 'Saved answer 2' }).last()
  const thoughtCount = (row: Locator) => row.evaluate(element => {
    const key = Object.keys(element).find(name => name.startsWith('__reactFiber$'))
    const queue = key ? [(element as any)[key]] : []
    while (queue.length) {
      const fiber = queue.shift()
      if (fiber.memoizedProps?.message?.role === 'assistant') {
        const thoughts = fiber.memoizedProps.message.thoughts
        return Array.isArray(thoughts) ? thoughts.length : thoughts === null ? null : 'missing'
      }
      if (fiber.child) queue.push(fiber.child)
      if (fiber.sibling) queue.push(fiber.sibling)
    }
    return 'missing'
  })
  await expect(first).toBeVisible()
  await expect(second).toBeVisible()
  expect(await thoughtCount(first)).toBeNull()
  expect(await thoughtCount(second)).toBeNull()
  await first.getByRole('button', { name: /^Work process/ }).click()
  await expect(first.getByRole('button', { name: /Reasoning.*Saved reasoning 1/ })).toBeVisible()
  expect(await thoughtCount(second)).toBeNull()
})

test('answer-only replies do not request saved work with the live preference enabled', acceptance('chat.work-history.answer-only-no-read'), async ({ acceptanceApp, model }) => {
  test.setTimeout(240000)
  let page = acceptanceApp.window
  const space = await seedManagedSpace(page, 'Answer only work')
  const preferenceChat = await seedManagedConversation(page, space.id, 'Set work preference', [])
  const answerChat = await seedManagedConversation(page, space.id, 'Answer only chat', [])
  const gate = createModelGate()
  model.respond(request => request.lastUserText.includes('Set preference')
    ? { reasoning: 'Preference reasoning', text: 'Preference answer', hold: gate.promise }
    : { text: 'Only the answer' })
  await openManagedConversation(page, preferenceChat.title, space.id, { empty: true })
  const preferenceTurn = await sendAcceptanceMessage(page, 'Set preference')
  await expect(page.getByText('Preference answer', { exact: true })).toBeVisible({ timeout: 30000 })
  const work = page.locator('.group\\/work').filter({ has: page.locator('svg.animate-spin') }).last()
  await work.click()
  await expect(page.locator('p', { hasText: 'Preference reasoning' })).toBeVisible()
  gate.release()
  await waitForAcceptanceIdle(page, preferenceTurn.conversationId, { timeout: 60000 })
  const preferenceOpen = () => page.evaluate(() => JSON.parse(localStorage.getItem('halo-work-view-prefs') ?? '{}').state?.openWhileRunning)
  await expect.poll(preferenceOpen).toBe(true)

  const observeDetailRequests = async () => {
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('Runtime.enable')
    await cdp.send('Debugger.enable')
    const fn = await cdp.send('Runtime.evaluate', { expression: 'window.halo.getMessageThoughts' })
    if (!fn.result.objectId) throw new Error('Cannot observe the work detail API')
    await cdp.send('Debugger.setBreakpointOnFunctionCall', { objectId: fn.result.objectId })
    let calls = 0
    cdp.on('Debugger.paused', () => { calls++; void cdp.send('Debugger.resume') })
    return { calls: () => calls, close: () => cdp.detach() }
  }
  const hasSeparatedWork = async () => page.locator('[data-transcript-index]').filter({ hasText: 'Only the answer' }).last().evaluate(element => {
    const key = Object.keys(element).find(name => name.startsWith('__reactFiber$'))
    const queue = key ? [(element as any)[key]] : []
    while (queue.length) {
      const fiber = queue.shift()
      if (fiber.memoizedProps?.thoughtsSummary && typeof fiber.memoizedProps.onLoadThoughts === 'function') return true
      if (fiber.child) queue.push(fiber.child)
      if (fiber.sibling) queue.push(fiber.sibling)
    }
    return false
  })

  await openManagedConversation(page, answerChat.title, space.id, { empty: true })
  let observer = await observeDetailRequests()
  const turn = await sendAcceptanceMessage(page, 'Give only the answer')
  await waitForAcceptanceIdle(page, turn.conversationId, { timeout: 60000 })
  await expect(page.getByText('Only the answer', { exact: true })).toBeVisible()
  await expect.poll(hasSeparatedWork).toBe(true)
  await page.waitForTimeout(500)
  expect(observer.calls()).toBe(0)
  await observer.close()

  page = await acceptanceApp.restart()
  await expect.poll(preferenceOpen).toBe(true)
  observer = await observeDetailRequests()
  await openManagedConversation(page, answerChat.title, space.id)
  await expect(page.getByText('Only the answer', { exact: true })).toBeVisible()
  await expect.poll(hasSeparatedWork).toBe(true)
  await page.waitForTimeout(500)
  expect(observer.calls()).toBe(0)
  await page.evaluate(({ spaceId, conversationId }) => window.halo.getMessageThoughts(spaceId, conversationId, 'observation-check'), { spaceId: space.id, conversationId: turn.conversationId })
  expect(observer.calls()).toBe(1)
  await observer.close()
})

test('a digital human stopped mid-sentence keeps the words it had shown after the app restarts',
  acceptance('chat.work-history.person-stopped'), async ({ acceptanceApp, model }, info) => {
    const SHOWN = 'Half of the rollout plan is'
    const gate = createModelGate()
    let seeded!: SeededDigitalHumanChat
    let page = await acceptanceApp.restart(profile => { seeded = seedDigitalHumanChat(profile, { name: 'Rollout planner', turnCount: 1 }) })
    const openChat = async () => {
      await navigateToChat(page)
      await openDigitalHumanConversation(page, seeded.name, seeded.turns[0].reply.slice(0, 20))
      await expect(page.locator('.message-user').first()).toContainText(seeded.turns[0].user)
    }
    model.respond(() => ({ text: SHOWN, hold: gate.promise }))
    await openChat()
    const turn = await sendAcceptanceMessage(page, 'Draft the rollout plan.')
    expect(turn.conversationId).toBe(seeded.conversationId)
    await expect(page.getByText(SHOWN, { exact: true })).toBeVisible({ timeout: 30000 })
    await page.getByTitle('Stop generation (Esc)', { exact: true }).click()
    const interruption = { type: 'error', errorType: 'interrupted', error: 'Stopped by user.', conversationId: turn.conversationId, spaceId: turn.spaceId }
    await waitForAcceptanceIdle(page, turn.conversationId, { timeout: 60000, expectedErrors: [interruption] })
    gate.release()

    page = await acceptanceApp.restart()
    await openChat()
    const reply = page.locator('[data-transcript-index]').filter({ hasText: SHOWN }).last()
    await expect(reply.locator('.message-assistant')).toContainText(SHOWN)
    await expect(reply.getByText('Stopped.', { exact: true })).toBeVisible()
    await expect(page.locator('.message-assistant').filter({ hasText: seeded.turns[0].reply })).toHaveCount(1)
    await info.attach('person-stopped-after-restart', { body: await page.screenshot(), contentType: 'image/png' })
  })

test('a stopped reply still reads as progress, not an answer, after the app restarts',
  acceptance('chat.work-history.stopped'), async ({ acceptanceApp, window, model }, info) => {
    const LATEST = 'Now verifying the hand-off timing.'
    const gate = createModelGate()
    const space = await seedManagedSpace(window, 'Work history stopped')
    const conversation = await seedManagedConversation(window, space.id, 'Stopped hand-off review', [])
    model.respond(request => {
      if (!request.tools.length) return { text: 'Stopped hand-off review' }
      if (!done(request, 'stop-command')) {
        return { text: FIRST_WORDS, tools: [modelTool(request, 'Bash', { command: "printf 'edges-ok'", description: 'Check the edges' }, 'stop-command')] }
      }
      if (!done(request, 'stop-plan')) return writePlan(request, 'stop-plan', plan(1))
      return { text: LATEST, hold: gate.promise }
    })

    await openManagedConversation(window, conversation.title, space.id, { empty: true })
    const turn = await sendAcceptanceMessage(window, 'Check the hand-off timing, then stop when I say.')
    await expect(window.getByText(LATEST, { exact: true })).toBeVisible({ timeout: 30000 })
    // The person is reading the command's result when they stop the reply.
    await window.getByRole('button', { name: /Working on: Read the hand-off records/ }).click()
    await window.getByRole('button', { name: /^Command · printf/ }).click()
    await expect(window.getByText('edges-ok', { exact: true })).toBeVisible()
    await window.getByTitle('Stop generation (Esc)', { exact: true }).click()
    const interruption = {
      type: 'error', errorType: 'interrupted', error: 'Stopped by user.',
      conversationId: turn.conversationId, spaceId: turn.spaceId,
    }
    await waitForAcceptanceIdle(window, turn.conversationId, { timeout: 60000, expectedErrors: [interruption] })
    gate.release()

    // Right after the stop, the chat's own notice (with Continue) speaks for the reply.
    await expect(window.getByText('Stopped by user.', { exact: true })).toBeVisible()
    const reply = () => window.locator('[data-transcript-index]').filter({ hasText: LATEST }).last()
    await expect(reply().getByText('Stopped.', { exact: true })).toHaveCount(0)
    // What they were reading stays open in the saved reply, read from its record.
    await expect(reply().getByRole('button', { name: /^Work process/ })).toHaveAttribute('aria-expanded', 'true')
    await expect(reply().getByRole('button', { name: /^Command · printf/ })).toHaveAttribute('aria-expanded', 'true')
    await expect(reply().getByText('edges-ok', { exact: true })).toBeVisible()

    // After a restart that notice is gone; the reply itself still says how it ended.
    const page = await acceptanceApp.restart()
    await openManagedConversation(page, conversation.title, space.id)
    const saved = page.locator('[data-transcript-index]').filter({ hasText: LATEST }).last()
    await expect(saved.locator('.message-assistant')).toContainText(LATEST)
    await expect(saved.getByText('Stopped.', { exact: true })).toBeVisible()
    await expect(saved.getByText('Above is the progress so far.', { exact: true })).toBeVisible()
    await expect(page.getByText('Stopped by user.', { exact: true })).toHaveCount(0)

    // Its work keeps the earlier words and the same command result, and the plan shows the step it was on as not finished.
    await saved.getByRole('button', { name: /^Work process/ }).click()
    await expect(saved.getByText(FIRST_WORDS, { exact: true })).toBeVisible()
    await saved.getByRole('button', { name: /^Command · printf/ }).click()
    await expect(saved.getByText('edges-ok', { exact: true })).toBeVisible()
    await expect(saved.getByText(LATEST, { exact: true })).toHaveCount(1)
    await expect(saved.getByText('Task plan', { exact: true })).toBeVisible()
    await info.attach('stopped-after-restart', { body: await page.screenshot(), contentType: 'image/png' })
  })
