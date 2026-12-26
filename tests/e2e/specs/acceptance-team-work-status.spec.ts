import { createHash } from 'node:crypto'
import type { Locator, Page } from '@playwright/test'
import type { HaloAPI } from '../../../src/preload'
import type { AutomationAppState } from '../../../src/shared/apps/app-types'
import { buildTeamSessionKey } from '../../../src/shared/apps/im-keys'
import type { Team, TeamConversation, TeamDetail } from '../../../src/shared/apps/team-types'
import { openPeoplePage, openTeamCard } from '../fixtures/acceptance-team-pages'
import { selectTaskMember } from '../fixtures/acceptance-task-member'
import { test, expect, acceptance } from '../fixtures/acceptance-app'
import { createModelGate, type ModelRequest } from '../fixtures/acceptance-model'
import { navigateToChat, setTheme } from '../fixtures/helpers'

const teamName = 'Launch crew'
const memberName = 'Dev'
const message = 'Dev, please draft the launch checklist for this release.'
const answer = 'Dev drafted the launch checklist.'

async function installPerson(page: Page, name: string): Promise<string> {
  const installed = await page.evaluate(input => (globalThis as unknown as { halo: HaloAPI }).halo.appInstall({ spaceId: 'halo-temp',
    spec: { spec_version: '1.0', type: 'automation', version: '1.0.0', name: input, author: 'Acceptance author',
      description: 'A team member whose working state is watched outside the team view.', system_prompt: 'Answer the team message briefly.',
      subscriptions: [], requires: {}, config_schema: [], permissions: [] },
  }), name)
  expect(installed.success, `Install ${name}`).toBe(true)
  return (installed.data as { appId: string }).appId
}

async function teamWorking(page: Page, appId: string): Promise<boolean> {
  const states = await page.evaluate(() => (globalThis as unknown as { halo: HaloAPI }).halo.appGetAllStates())
  expect(states.success).toBe(true)
  return (states.data as Record<string, AutomationAppState>)[appId]?.teamWorking === true
}

/** The space rail's Digital Humans tab, opened from the conversation page of the current space. */
async function openRail(page: Page): Promise<Locator> {
  await navigateToChat(page)
  const files = page.getByRole('button', { name: 'Files', exact: true })
  if (!await files.isVisible()) await page.getByRole('button', { name: 'Open workspace resources', exact: true }).click()
  const strip = files.locator('xpath=..')
  await strip.getByRole('button', { name: 'Digital Humans', exact: true }).click()
  await expect(strip.getByRole('button', { name: 'Digital Humans', exact: true })).toHaveAttribute('aria-current', 'true')
  return page.locator('div.overflow-y-auto:visible').filter({ has: page.locator('[role="button"]') }).filter({ hasText: memberName }).last()
}

function railRow(rail: Locator, name: string): Locator {
  return rail.locator('[role="button"]').filter({ has: rail.page().getByText(name, { exact: true }) })
}

async function expectRail(page: Page, lead: string, status: 'Working' | 'Standing by') {
  const rail = await openRail(page)
  const member = railRow(rail, memberName)
  await expect(member).toHaveCount(1)
  await expect(member.getByText(status, { exact: true })).toBeVisible()
  const leadRow = railRow(rail, lead)
  await expect(leadRow).toHaveCount(1)
  await expect(leadRow.getByText(/^Team lead · /)).toHaveText(/^Team lead · (Standing by|Working)$/)
  await member.hover()
  await expect(member.getByRole('button', { name: 'Chat', exact: true })).toBeVisible()
  await leadRow.hover()
  const chat = leadRow.getByRole('button', { name: 'Chat', exact: true })
  await expect(chat).toBeVisible()
  await expect(chat).toBeEnabled()
  return { rail, leadRow }
}

async function expectSwitcher(page: Page, status: 'Working' | 'Standing by') {
  const other = status === 'Working' ? 'Standing by' : 'Working'
  await openPeoplePage(page)
  await page.getByRole('button', { name: 'My Digital Humans', exact: true }).click()
  await expect(page.locator('article').first()).toBeVisible()
  const card = page.locator('article').filter({ has: page.getByRole('button', { name: memberName, exact: true }) })
  await expect(card).toContainText(status)
  await expect(card).not.toContainText(other)
  await card.getByRole('button', { name: memberName, exact: true }).click()
  const entry = page.getByRole('button', { name: memberName, exact: true }).and(page.locator('[aria-current]'))
  await expect(entry).toHaveCount(1)
  await entry.hover()
  const tooltip = page.getByRole('tooltip').filter({ hasText: memberName })
  await expect(tooltip).toBeVisible()
  await expect(tooltip).toContainText(status)
  await expect(tooltip).not.toContainText(other)
  await page.mouse.move(0, 0)
  await expect(tooltip).toHaveCount(0)
}

async function createTeam(page: Page) {
  await expect.poll(() => page.evaluate(() => (globalThis as unknown as { halo: HaloAPI }).halo.teamList().then(result => result.success)), { timeout: 30000 }).toBe(true)
  const dev = await installPerson(page, memberName)
  const created = await page.evaluate(input => (globalThis as unknown as { halo: HaloAPI }).halo.teamCreate({ input }), {
    name: teamName, goal: 'Prepare the release launch.', owningSpaceId: 'halo-temp',
    memberSourcing: 'manual' as const, collabMode: 'structured' as const, escalationRouting: 'user' as const,
    members: [{ appId: dev, role: 'Engineer' }],
  })
  expect(created.success, `Create team: ${created.error}`).toBe(true)
  return { team: created.data as Team, dev }
}

async function sendInNewTask(page: Page, memberAppId: string) {
  await openTeamCard(page, teamName)
  await page.getByRole('button', { name: 'Start task', exact: true }).first().click()
  const room = await selectTaskMember(page, memberAppId, memberName)
  const composer = room.getByPlaceholder(`Message ${memberName}…`, { exact: true })
  await composer.fill(message)
  await composer.press('Enter')
  await expect(composer).toHaveValue('')
}

// Generate the files inside Chromium so the large batch never crosses Playwright's upload channel.
async function pasteTeamImages(composer: Locator) {
  const encodedBytes = await composer.evaluate(async element => {
    const clipboardData = new DataTransfer()
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 1270
    const ctx = canvas.getContext('2d')!
    const pixels = ctx.createImageData(canvas.width, canvas.height)
    let bytes = 0
    for (let index = 0; index < 10; index++) {
      for (let offset = 0; offset < pixels.data.length; offset += 65536) {
        crypto.getRandomValues(pixels.data.subarray(offset, offset + 65536))
      }
      for (let alpha = 3; alpha < pixels.data.length; alpha += 4) pixels.data[alpha] = 255
      ctx.putImageData(pixels, 0, 0)
      const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob(value => value ? resolve(value) : reject(new Error('PNG encoding failed')), 'image/png'))
      bytes += Math.ceil(blob.size / 3) * 4
      clipboardData.items.add(new File([blob], `sample-${index}.png`, { type: 'image/png' }))
    }
    element.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }))
    await Promise.resolve()
    if (!document.body.innerText.includes('Processing image...')) throw new Error('Expected the image processing indicator')
    element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    return bytes
  })
  expect(encodedBytes).toBeGreaterThan(48 * 1024 * 1024)
}

function modelImages(request: ModelRequest) {
  return request.messages.filter(message => message.role === 'user')
    .flatMap(message => Array.isArray(message.content) ? message.content : [])
    .filter(part => part.type === 'image' || part.type === 'image_url')
    .map(part => {
      const data = part.type === 'image' ? part.source.data : part.image_url.url.split(',')[1]
      return createHash('sha256').update(data).digest('hex')
    })
}

test('a local team member receives the reduced image batch intact before and after restart', acceptance('teams.tasks.image-batch'), async ({ acceptanceApp, model, window }) => {
  test.setTimeout(180000)
  await window.setViewportSize({ width: 1440, height: 1000 })
  const question = 'Compare the launch samples in order.'
  const followUp = 'Please check the same two samples again.'
  const firstAnswer = 'I compared the launch samples.'
  const secondAnswer = 'I checked the samples again.'
  model.respond(request => {
    if (request.lastUserText.includes(followUp)) return { text: secondAnswer }
    if (request.lastUserText.includes(question)) return { text: firstAnswer }
    throw new Error(`Unexpected team image request ${request.sequence}`)
  })
  const { team, dev } = await createTeam(window)
  const tasks = (page: Page) => page.evaluate(async id => {
    const result = await (globalThis as unknown as { halo: HaloAPI }).halo.teamListConversations(id)
    if (!result.success) throw new Error('Could not list team conversations')
    return (result.data as TeamConversation[]).map(task => task.epochId)
  }, team.id)
  await openTeamCard(window, teamName)
  await window.getByRole('button', { name: 'Start task', exact: true }).first().click()
  const room = await selectTaskMember(window, dev, memberName)
  const composer = room.getByPlaceholder(`Message ${memberName}…`, { exact: true })
  await composer.fill(question)
  await pasteTeamImages(composer)
  const remove = room.getByTitle('Remove image', { exact: true })
  const overflow = room.getByText('+6', { exact: true })
  await expect(overflow).toBeVisible({ timeout: 30000 })
  await expect(remove).toHaveCount(4)
  await expect(composer).toHaveValue(question)
  expect(await tasks(window)).toEqual([])
  expect(model.exchanges).toHaveLength(0)
  await composer.press('Enter')
  await expect(window.getByRole('heading', { name: 'Request is too large. Reduce the attachment size or shorten the text.', exact: true })).toBeVisible()
  await expect(composer).toHaveValue(question)
  await expect(overflow).toBeVisible()
  await expect(remove).toHaveCount(4)
  expect(await tasks(window)).toEqual([])
  expect(model.exchanges.length).toBe(0)
  for (const width of [1440, 390]) {
    await window.setViewportSize({ width, height: width === 390 ? 844 : 1000 })
    for (const theme of ['dark', 'light'] as const) {
      await setTheme(window, theme)
      await expect(composer).toHaveValue(question)
      await room.locator('[data-onboarding="send-button"]').click({ trial: true, timeout: 2000 })
      await expect(window.getByRole('heading', { name: /Request is too large/ })).toBeVisible()
      await window.screenshot({ path: test.info().outputPath(`image-limit-${width}-${theme}.png`), animations: 'disabled' })
    }
  }
  await window.setViewportSize({ width: 1440, height: 1000 })

  for (let index = 0; index < 8; index++) {
    const preview = room.getByAltText(`sample-${index}.png`, { exact: true })
    await preview.hover()
    await remove.first().click()
    await expect(preview).toHaveCount(0)
  }
  await expect(remove).toHaveCount(2)
  const expected = await room.locator('img[alt^="sample-"]').evaluateAll(async images => Promise.all(images.map(async image => {
    const encoded = (image as HTMLImageElement).src.split(',')[1]
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(encoded))
    return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('')
  })))
  expect(new Set(expected).size).toBe(2)
  await composer.press('Enter')
  await expect.poll(() => model.exchanges[0]?.completed, { timeout: 45000 }).toBe(true)
  await expect(room).toContainText(firstAnswer, { timeout: 30000 })
  const ids = await tasks(window)
  expect(ids).toHaveLength(1)
  const target = { appId: dev, spaceId: 'halo-temp', teamId: team.id, epochId: ids[0] }
  const conversationId = buildTeamSessionKey(dev, team.id, target.epochId)
  const history = (page: Page) => page.evaluate(async input => {
    const result = await (globalThis as unknown as { halo: HaloAPI }).halo.teamChatMessages(input)
    if (!result.success) throw new Error('Could not read team history')
    const rows = result.data as Array<{ role: string; content: string; images?: Array<{ data: string }> }>
    return Promise.all(rows.filter(row => row.role === 'user').map(async row => ({
      content: row.content,
      images: await Promise.all((row.images ?? []).map(async image => {
        const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(image.data))
        return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('')
      })),
    })))
  }, target)
  const waitForMember = (page: Page) => expect.poll(() => page.evaluate(async input =>
    (await (globalThis as unknown as { halo: HaloAPI }).halo.appChatStatus(input.appId, input.conversationId)).data?.isGenerating,
  { appId: dev, conversationId }), { timeout: 30000 }).toBe(false)
  const saved = [{ content: question, images: expected }]
  await waitForMember(window)
  expect(await history(window)).toEqual(saved)
  expect(model.exchanges.length).toBe(1)
  expect(model.exchanges[0].request.lastUserText).toContain(question)
  expect(modelImages(model.exchanges[0].request)).toEqual(expected)

  const reopened = await acceptanceApp.restart()
  await expect.poll(() => reopened.evaluate(() => (globalThis as unknown as { halo: HaloAPI }).halo.teamList().then(result => result.success)), { timeout: 30000 }).toBe(true)
  expect(await tasks(reopened)).toEqual(ids)
  expect(await history(reopened)).toEqual(saved)
  const sent = await reopened.evaluate(input => (globalThis as unknown as { halo: HaloAPI }).halo.appChatSend(input), {
    appId: dev, spaceId: target.spaceId, conversationId, message: followUp,
  })
  expect(sent.success).toBe(true)
  await expect.poll(() => model.exchanges[1]?.completed, { timeout: 45000 }).toBe(true)
  expect(model.exchanges.length).toBe(2)
  const resumed = model.exchanges[1].request
  expect(resumed.text).toContain(question)
  expect(resumed.text).toContain(firstAnswer)
  expect(resumed.lastUserText).toContain(followUp)
  expect(modelImages(resumed)).toEqual(expected)
  await waitForMember(reopened)
  expect(await history(reopened)).toEqual([...saved, { content: followUp, images: [] }])
  expect(await tasks(reopened)).toEqual(ids)
})

test('the directory, rail and switcher reflect a team task reply and the owned lead offers Chat and details', acceptance('people.directory.team-work-status'), async ({ model, window }, testInfo) => {
  test.setTimeout(180000)
  await window.setViewportSize({ width: 1440, height: 1000 })
  const gate = createModelGate()
  model.respond(request => {
    if (request.lastUserText.includes(message)) return { text: answer, hold: gate.promise }
    throw new Error(`Unexpected team-status model request ${request.sequence}: ${request.lastUserText.slice(-500)}`)
  })
  const { team, dev } = await createTeam(window)
  const detail = await window.evaluate(id => (globalThis as unknown as { halo: HaloAPI }).halo.teamGetDetail(id), team.id)
  const lead = (detail.data as TeamDetail).members.find(member => member.isSystemCoordinator)
  expect(lead, 'The saved team has its own lead').toBeTruthy()
  const leadApp = await window.evaluate(id => (globalThis as unknown as { halo: HaloAPI }).halo.appGet(id), lead!.appId)
  const leadName = (leadApp.data as { spec: { name: string } }).spec.name

  expect(await teamWorking(window, dev)).toBe(false)
  await expectRail(window, leadName, 'Standing by')
  await expectSwitcher(window, 'Standing by')

  await sendInNewTask(window, dev)
  await expect.poll(() => model.exchanges.filter(exchange => exchange.request.lastUserText.includes(message)).length).toBe(1)
  await expect.poll(() => teamWorking(window, dev)).toBe(true)
  await expectRail(window, leadName, 'Working')
  await expectSwitcher(window, 'Working')
  expect(model.exchanges.find(exchange => exchange.request.lastUserText.includes(message))!.completed, 'The member is still answering').toBe(false)

  gate.release()
  const tasks = await window.evaluate(id => (globalThis as unknown as { halo: HaloAPI }).halo.teamListConversations(id), team.id)
  const task = (tasks.data as TeamConversation[])[0]
  await expect.poll(async () => {
    const result = await window.evaluate(input => (globalThis as unknown as { halo: HaloAPI }).halo.appChatSessionState(input.appId, input.conversationId), {
      appId: dev, conversationId: buildTeamSessionKey(dev, team.id, task.epochId),
    })
    return (result.data as { isActive: boolean } | null)?.isActive ?? false
  }, { timeout: 30000 }).toBe(false)
  await expect.poll(async () => {
    const history = await window.evaluate(input => (globalThis as unknown as { halo: HaloAPI }).halo.teamChatMessages(input), { teamId: team.id, epochId: task.epochId, appId: dev, spaceId: 'halo-temp' })
    return (history.data as Array<{ role: string; content: string }>).filter(item => item.role === 'assistant').map(item => item.content)
  }).toEqual([answer])
  await expect.poll(() => teamWorking(window, dev)).toBe(false)
  const { leadRow } = await expectRail(window, leadName, 'Standing by')
  await expect(leadRow.getByText('Team lead · Standing by', { exact: true })).toBeVisible()
  await expectSwitcher(window, 'Standing by')

  const { leadRow: openLead } = await expectRail(window, leadName, 'Standing by')
  await openLead.click()
  await expect(window.getByRole('button', { name: 'Capabilities and settings', exact: true })).toBeVisible()
  await expect(window.getByRole('button', { name: leadName, exact: true }).and(window.locator('[aria-current="true"]'))).toHaveCount(1)
  await testInfo.attach('team-status', { body: JSON.stringify({ team: team.id, dev, lead: lead!.appId, exchanges: model.exchanges.map(exchange => ({ lastUserText: exchange.request.lastUserText, completed: exchange.completed })) }, null, 2), contentType: 'application/json' })
})
