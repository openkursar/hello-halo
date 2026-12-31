import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { DatabaseSync } from 'node:sqlite'
import { teamProfileDatabase } from '../fixtures/acceptance-team-migration'
import { basename, join } from 'node:path'
import type { ElectronApplication, Locator, Page } from '@playwright/test'
import type { HaloAPI } from '../../../src/preload'
import { buildTeamSessionKey, parseAppChatKey } from '../../../src/shared/apps/im-keys'
import type { Team } from '../../../src/shared/apps/team-types'
import type { TranscriptMessage } from '../../../src/shared/types/transcript'
import { acceptance, readAcceptanceConversation, readAcceptanceErrors, sendAcceptanceMessage, waitForAcceptanceIdle } from '../fixtures/acceptance-app'
import { openAutomation, readAutomationRuns, readAutomationState, startAutomation, waitForAutomationResult } from '../fixtures/acceptance-automation'
import { openManagedPerson, seedManagedPerson, seedManagedSpace, workspaceCard } from '../fixtures/acceptance-management'
import { createModelGate, modelTool, type AcceptanceModel } from '../fixtures/acceptance-model'
import { test, expect } from '../fixtures/acceptance-remote'
import { expectUsageTotal, replyUsageDetails, usageFigure } from '../fixtures/acceptance-reply-usage'
import { createAwareTeam, installTeammate, systemOf } from '../fixtures/acceptance-team-awareness'
import { openTeamCard } from '../fixtures/acceptance-team-pages'
import { navigateToChat, navigateToSettings, navigateToWorkspaces, openDigitalHumanConversation } from '../fixtures/helpers'

const replies = [{ text: 'First usage fixture answer.', calls: 1, tokens: 120 }, { text: 'Second usage fixture answer.', calls: 2, tokens: 240 }]
const dashboard = acceptance('usage.dashboard.open-and-filter')
const attribution = acceptance('chat.usage.reply-attribution', { surface: 'space-chat' })

test.use({ aiSource: async ({ model }, use) => {
  await use({ provider: 'anthropic', apiType: 'anthropic_passthrough', apiUrl: model.url, apiKey: 'local-scripted-endpoint', model: 'claude-sonnet-4-5' })
} })
test.setTimeout(120000)

async function inspectReply(page: Page, reply: typeof replies[number]) {
  const row = page.locator('[data-message-id]').filter({ hasText: reply.text }).filter({ has: page.getByRole('button', { name: 'Usage for this reply' }) }).last()
  await inspectReplyUsage(page, row, reply, button => button.press('Escape'))
}

async function inspectReplyUsage(page: Page, row: Locator, reply: typeof replies[number], dismiss: (button: Locator) => Promise<void>) {
  const button = row.getByRole('button', { name: 'Usage for this reply' })
  await expect(button).toBeAttached()
  await button.press('Enter')
  const tooltip = replyUsageDetails(page)
  await expect(tooltip).toBeVisible()
  await expectUsageTotal(tooltip, reply.tokens)
  await expect(tooltip).toContainText(`${reply.calls} model calls`)
  await dismiss(button)
  await expect(tooltip).toHaveCount(0)
}

function scriptTwoReplies(model: AcceptanceModel, profile: string) {
  const fixtureFile = join(profile, '.halo/temp/artifacts/usage-evidence.txt')
  const marker = 'The tool read this isolated usage evidence.'
  writeFileSync(fixtureFile, `${marker}\n`)
  const questions = ['Give me the first usage fixture answer.', 'Read the usage fixture file and give me the second answer.']
  const steps: { name: string; protocol: string; readMarker?: boolean }[] = []
  model.respond(request => {
    const result = request.toolResults.find(entry => entry.id === 'usage-read-evidence')
    if (result || request.lastUserText.includes(questions[1])) {
      steps.push({ name: result ? 'second-reply' : 'second-tool-call', protocol: request.protocol, ...(result ? { readMarker: !result.error && result.text.includes(marker) } : {}) })
      if (result) return { text: replies[1].text }
      return { tools: [modelTool(request, 'Read', { file_path: fixtureFile }, 'usage-read-evidence')] }
    }
    if (request.lastUserText.includes(questions[0])) {
      steps.push({ name: 'first-reply', protocol: request.protocol })
      return { text: replies[0].text }
    }
    return { text: 'Usage fixture conversation' }
  })
  return { questions, steps }
}

function reportedTokens(page: Page) {
  return page.locator('dt').filter({ hasText: /^Tokens$/ }).locator('..').locator('dd').first()
}

async function openUsageDashboard(page: Page) {
  const card = page.locator('#usage')
  await card.scrollIntoViewIfNeeded()
  await expect(card.getByRole('heading', { name: 'AI Usage', exact: true })).toBeVisible()
  await card.getByRole('button', { name: 'View full statistics' }).click()
  await expect(page.getByRole('heading', { name: 'AI usage on this device', exact: true, level: 1 })).toBeVisible()
}

const deviceGroups = ['Sources', 'Digital humans', 'Teams', 'Workspaces', 'Models', 'Tools & skills', 'Trend']
const teamGroups = ['Digital humans', 'Sources', 'Models', 'Tools & skills', 'Trend']

async function expectUsageScope(page: Page, title: string, groups: string[]) {
  await expect(page.getByRole('heading', { name: title, level: 1, exact: true })).toBeVisible()
  const group = page.getByRole('group', { name: 'Group by', exact: true })
  await expect(group.getByRole('button')).toHaveText(groups)
  await expect(group.getByRole('button', { pressed: true })).toHaveText(groups[0])
  await expect(page.getByRole('combobox', { name: 'Workspace', exact: true })).toBeVisible()
}

async function toggleUsageTeam(page: Page, name: string, checked: boolean) {
  await page.getByRole('button', { name: /^More filters/ }).click()
  await page.getByRole('group', { name: 'Teams', exact: true }).getByRole('checkbox', { name, exact: true }).setChecked(checked)
  await page.getByRole('button', { name: 'Done', exact: true }).click()
}

const expectedScript = [
  { name: 'first-reply', protocol: 'anthropic' },
  { name: 'second-tool-call', protocol: 'anthropic' },
  { name: 'second-reply', protocol: 'anthropic', readMarker: true },
]

test('local usage opens from Settings, and two completed replies retain their own totals after restart', { annotation: [dashboard.annotation, attribution.annotation] }, async ({ acceptanceApp, model, window }) => {
  const { questions, steps } = scriptTwoReplies(model, acceptanceApp.profile)
  await navigateToChat(window)
  const first = await sendAcceptanceMessage(window, questions[0])
  await expect(window.locator('.message-assistant').last()).toContainText(replies[0].text)
  await waitForAcceptanceIdle(window, first.conversationId)
  const second = await sendAcceptanceMessage(window, questions[1])
  expect(second.conversationId).toBe(first.conversationId)
  await expect(window.locator('.message-assistant').last()).toContainText(replies[1].text)
  await waitForAcceptanceIdle(window, first.conversationId)
  expect(steps).toEqual(expectedScript)
  const saved = await readAcceptanceConversation(window, first.spaceId, first.conversationId)
  const indicator = window.getByRole('button', { name: 'Usage for this reply' }).last()
  const popup = replyUsageDetails(window)
  await indicator.hover()
  await expectUsageTotal(popup, replies[1].tokens)
  await indicator.click()
  await expect(popup).toHaveCount(0)
  await indicator.click()
  await expectUsageTotal(popup, replies[1].tokens)
  await window.mouse.move(2, 2)
  await expect(popup).toHaveCount(0)
  for (const reply of replies) await inspectReply(window, reply)

  const page = await acceptanceApp.restart()
  await navigateToChat(page)
  await page.getByText(saved.title, { exact: true }).first().click()
  for (const reply of replies) await inspectReply(page, reply)

  await navigateToSettings(page)
  await openUsageDashboard(page)
  const period = page.getByRole('button', { name: 'This month', exact: true })
  const chat = page.getByRole('group', { name: 'Sources', exact: true }).getByRole('button', { name: 'Chat', exact: true })
  await period.click()
  await chat.click()
  await expect(reportedTokens(page)).toHaveText('360')
  const recent = page.getByRole('region', { name: 'Recent activity', exact: true })
  const activities = recent.getByRole('button', { name: /Space chat.*Succeeded/ })
  await expect(activities).toHaveCount(2)
  const selected = activities.filter({ hasText: '240' })
  await selected.click()
  const detail = page.getByRole('dialog')
  await expect(detail.getByText('Duration split', { exact: true })).toBeVisible()
  await expect(detail.getByText('2 model calls', { exact: true })).toBeVisible()
  await expect(detail.getByRole('button', { name: 'Open original conversation' })).toBeVisible()
  const close = detail.getByRole('button', { name: 'Close', exact: true })
  await expect(close).toBeFocused()
  await close.press('Escape')
  await expect(detail).toHaveCount(0)
  await expect(selected).toBeFocused()

  await page.getByRole('group', { name: 'Group by' }).getByRole('button', { name: 'Tools & skills' }).click()
  const tool = page.getByRole('table', { name: 'Tools', exact: true }).getByRole('button', { name: 'Read files' })
  await tool.press('Enter')
  const records = page.getByRole('dialog', { name: 'Read files', exact: true })
  const record = records.getByRole('listitem').getByRole('button')
  await expect(record).toHaveCount(1)
  const centered = await records.evaluate(node => {
    const rect = node.getBoundingClientRect()
    return Math.abs(rect.left - (innerWidth - rect.right)) <= 2 && Math.abs(rect.top - (innerHeight - rect.bottom)) <= 2
  })
  expect(centered).toBe(true)
  await record.press('Enter')
  await expect(page.getByRole('dialog').getByText('2 model calls', { exact: true })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(record).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(tool).toBeFocused()
  await expect(period).toHaveAttribute('aria-pressed', 'true')
  await expect(chat).toHaveAttribute('aria-pressed', 'true')
  await page.getByRole('button', { name: 'This year', exact: true }).click()
  await page.getByRole('button', { name: /^More filters/ }).click()
  await page.getByRole('group', { name: 'Models', exact: true }).getByRole('checkbox', { name: /claude-sonnet-4-5/ }).check()
  await page.getByRole('button', { name: 'Done', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Export CSV', exact: true })).toBeEnabled()
  await expect(reportedTokens(page)).toHaveText('360')
  await tool.click()
  await expect(record).toHaveCount(1)
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await expect(page.locator('#usage').getByRole('button', { name: 'View full statistics' })).toBeInViewport()
})

test('a rejected duplicate is not counted as work and the original run opens its own process',
  acceptance('usage.dashboard.trigger-and-original-run'), async ({ acceptanceApp, model, window }) => {
  const person = await seedManagedPerson(window, 'Usage run observer')
  const notification = await window.evaluate(appId => (globalThis as unknown as { halo: HaloAPI }).halo.appUpdateOverrides({
    appId, overrides: { notificationLevel: 'none' },
  }), person.id)
  expect(notification.success).toBe(true)
  const port = await new Promise<number>((resolve, reject) => {
    const listener = createServer()
    listener.once('error', reject)
    listener.listen(0, '127.0.0.1', () => {
      const assigned = (listener.address() as { port: number }).port
      listener.close(error => error ? reject(error) : resolve(assigned))
    })
  })
  const remote = await window.evaluate(port => (globalThis as unknown as { halo: HaloAPI }).halo.enableRemoteAccess(port), port)
  expect(remote.success).toBe(true)
  const server = (remote.data as { server: { port: number; token: string | null; running: boolean } }).server
  expect(server.running && Boolean(server.token)).toBe(true)

  const gate = createModelGate()
  const reportId = 'usage-original-process-report'
  const marker = 'The owned automation left this original process receipt.'
  const receipts: { ok: boolean; saved: boolean }[] = []
  let openedRequests = 0
  model.respond(request => {
    const result = request.toolResults.find(entry => entry.id === reportId)
    if (result) {
      receipts.push({ ok: !result.error, saved: result.text.includes('Report saved') })
      return { text: marker }
    }
    openedRequests++
    return { text: 'The isolated run is in progress.', hold: gate.promise,
      tools: [modelTool(request, 'report_to_user', { type: 'run_complete', message: marker }, reportId)] }
  })
  try {
    await openAutomation(window, { appId: person.id, name: person.spec.name, session: acceptanceApp })
    const run = await startAutomation(window, person.id)
    expect(run.triggerType).toBe('manual')
    await expect.poll(() => openedRequests, { timeout: 45000 }).toBe(1)
    expect((await readAutomationState(window, person.id)).runningRunId).toBe(run.runId)
    const duplicate = await fetch(`http://127.0.0.1:${server.port}/api/apps/${encodeURIComponent(person.id)}/trigger`, {
      method: 'POST', headers: { Authorization: `Bearer ${server.token}` }, signal: AbortSignal.timeout(10_000),
    })
    expect(duplicate.ok).toBe(true)
    expect(await duplicate.json()).toMatchObject({ success: false, error: expect.stringContaining('already running or queued') })
    gate.release()
    await waitForAutomationResult(window, person.id, run.runId, 'ok')
    expect((await readAutomationRuns(window, person.id)).map(entry => entry.runId)).toEqual([run.runId])
    expect(openedRequests).toBe(1)
    expect(receipts).toEqual([{ ok: true, saved: true }])

    await navigateToSettings(window)
    await openUsageDashboard(window)
    const sources = window.getByRole('group', { name: 'Sources', exact: true })
    const independent = sources.getByRole('button', { name: 'Independent runs', exact: true })
    const period = window.getByRole('button', { name: 'This month', exact: true })
    await period.click()
    await independent.click()
    const recent = window.getByRole('region', { name: 'Recent activity', exact: true })
    const activityCount = window.locator('dt').filter({ hasText: /^Activities$/ }).locator('..').locator('dd').first()
    const rows = recent.getByRole('listitem')
    const status = recent.getByRole('combobox', { name: 'Status', exact: true })
    await expect(activityCount).toHaveText('1')
    await expect(reportedTokens(window)).toHaveText('240')
    await expect(rows).toHaveCount(2)
    await status.selectOption('skipped')
    const rejected = rows.filter({ hasText: 'Rejected' })
    await expect(rows).toHaveCount(1)
    await expect(rejected).toContainText(person.spec.name)
    await expect(rejected).toContainText('Manual run')
    await expect(rejected).toContainText(/—\s*—/)
    await expect(rejected.getByRole('button')).toHaveCount(0)
    await expect(rejected.getByRole('link')).toHaveCount(0)
    await rejected.click()
    await expect(window.getByRole('dialog')).toHaveCount(0)
    await expect(activityCount).toHaveText('1')
    await expect(reportedTokens(window)).toHaveText('240')

    await sources.getByRole('button', { name: 'Chat', exact: true }).click()
    await expect(recent.getByText('No matching activity in this period')).toBeVisible()
    await expect(activityCount).toHaveText('0')
    await independent.click()
    await expect(rejected).toBeVisible()
    await expect(status).toHaveValue('skipped')
    await expect(period).toHaveAttribute('aria-pressed', 'true')
    await status.selectOption('succeeded')
    await expect(rows).toHaveCount(1)
    await recent.getByRole('button', { name: /Usage run observer.*Succeeded/ }).click()
    await window.getByRole('dialog').getByRole('button', { name: 'Open run details' }).click()
    await expect(window.getByPlaceholder('Reply to continue this run...', { exact: true })).toBeVisible()
    await expect(window.locator('.message-assistant [data-message-content]').filter({ hasText: marker })).toBeVisible()
  } finally { gate.release() }
})

for (const viewport of ['desktop', 'mobile'] as const) {
  for (const theme of ['dark', 'light'] as const) {
    test(`usage dashboard is keyboard operable at ${viewport} width in the ${theme} theme`, acceptance('usage.dashboard.layout', { viewport, theme }), async ({ model, window }, info) => {
      const width = viewport === 'desktop' ? 1280 : 390
      const answer = 'This activity is available for the layout check.'
      model.respond(() => ({ text: answer }))
      await navigateToChat(window)
      const appId = await installTeammate(window, teamSpace, teamMember, 'Review the layout sample.')
      const task = await createUsageTeamTask(window, 'Layout review team', 'Dashboard sample', appId)
      await openUsageTeamTask(window, task)
      await sendUsageTeamTurn(window, task, 'Record a usage activity for the dashboard layout check.', answer)

      await navigateToSettings(window)
      const appearance = window.locator('#appearance')
      await appearance.getByRole('button', { name: theme === 'dark' ? 'Dark' : 'Light', exact: true }).click()
      const themeClass = theme === 'dark' ? /\btheme-dark\b/ : /\blight\b/
      await expect(window.locator('html')).toHaveClass(themeClass)
      await expect.poll(() => window.evaluate(async () => {
        const config = await (window as unknown as { halo: HaloAPI }).halo.getConfig()
        return config.success ? (config.data as { appearance?: { theme?: string } } | undefined)?.appearance?.theme : undefined
      })).toBe(theme)

      await openTeamCard(window, task.team.name)
      const cdp = await window.context().newCDPSession(window)
      try {
        await cdp.send('Emulation.setDeviceMetricsOverride', { width, height: 844, deviceScaleFactor: 1, mobile: false })
        const entry = window.getByRole('button', { name: 'Usage', exact: true })
        await expect(entry).toHaveText(viewport === 'mobile' ? '' : 'Usage')
        await expect(entry).toBeInViewport()
        await info.attach(`team-entry-${viewport}-${theme}`, { body: await window.screenshot(), contentType: 'image/png' })
        await entry.press('Enter')
        await expectUsageScope(window, `${task.team.name} usage · This device only`, teamGroups)
        await window.getByRole('button', { name: task.team.name, exact: true }).click()
        await expect(window.getByRole('heading', { name: task.team.name, exact: true })).toBeVisible()
        await cdp.send('Emulation.clearDeviceMetricsOverride')
        await navigateToSettings(window)
        await cdp.send('Emulation.setDeviceMetricsOverride', { width, height: 844, deviceScaleFactor: 1, mobile: false })
        await openUsageDashboard(window)
        const main = window.getByRole('main')
        await expect(window.locator('html')).toHaveClass(themeClass)
        await expect(reportedTokens(window)).toHaveText('120')
        const assertNoPageOverflow = () => expect.poll(() => main.evaluate(node => ({
          width: globalThis.innerWidth,
          pageOverflows: document.documentElement.scrollWidth > globalThis.innerWidth,
          dashboardOverflows: node.scrollWidth > node.clientWidth,
        }))).toEqual({ width, pageOverflows: false, dashboardOverflows: false })
        await assertNoPageOverflow()
        const more = main.getByRole('button', { name: 'More filters', exact: true })
        await more.press('Enter')
        const filters = window.getByRole('dialog').filter({ has: window.getByRole('button', { name: 'Done', exact: true }) })
        await expect(filters).toBeInViewport()
        await window.keyboard.press('Escape')
        await expect(filters).toHaveCount(0)
        await expect(more).toBeFocused()
        await info.attach('usage-dashboard', { body: await window.screenshot(), contentType: 'image/png' })

        const activity = main.getByRole('region', { name: 'Recent activity' }).getByRole('button', { name: /Layout review team.*Succeeded/ })
        await activity.press('Enter')
        const detail = window.getByRole('dialog')
        const close = detail.getByRole('button', { name: 'Close', exact: true })
        await expect(close).toBeFocused()
        await expect(detail.getByRole('heading', { name: 'Duration split' })).toBeVisible()
        await expect(detail.getByRole('heading', { name: '1 model calls' })).toBeVisible()
        const bounds = await detail.evaluate(node => {
          const { x, y, right, bottom } = node.getBoundingClientRect()
          return { inside: x >= 0 && y >= 0 && right <= globalThis.innerWidth + 1 && bottom <= globalThis.innerHeight + 1, atBottom: Math.abs(bottom - globalThis.innerHeight) <= 1, overflows: node.scrollWidth > node.clientWidth }
        })
        expect(bounds).toEqual({ inside: true, atBottom: viewport === 'mobile', overflows: false })
        await info.attach('usage-activity-detail', { body: await window.screenshot(), contentType: 'image/png' })
        await close.press('Escape')
        await expect(detail).toHaveCount(0)
        await expect(activity).toBeFocused()
        await assertNoPageOverflow()

        await toggleUsageTeam(window, task.team.name, true)
        await expectUsageScope(window, `${task.team.name} usage · This device only`, teamGroups)
        const heading = window.getByRole('heading', { level: 1 })
        expect(await heading.evaluate(node => node.scrollHeight <= node.clientHeight && node.scrollWidth <= node.clientWidth)).toBe(true)
        await expect(main.getByRole('table', { name: 'Digital human', exact: true })).toContainText(teamMember)
        await expect(reportedTokens(window)).toHaveText('120')
        await assertNoPageOverflow()
        await info.attach(`team-usage-${viewport}-${theme}`, { body: await window.screenshot(), contentType: 'image/png' })
      } finally {
        await cdp.send('Emulation.clearDeviceMetricsOverride')
        await cdp.detach()
      }
    })
  }
}

async function openNewPersonChat(page: Page, name: string) {
  await openManagedPerson(page, name)
  await page.getByTitle('Opens the conversation with this digital human in the workspace chat', { exact: true }).click()
  await expect(page.getByTitle(`Chatting with ${name}`, { exact: true })).toBeVisible()
}

async function waitForPersonReply(page: Page, appId: string, conversationId: string, text: string) {
  await expect(page.locator('.message-assistant [data-message-content]').last()).toHaveText(text)
  await expect.poll(() => page.evaluate(async ({ appId, conversationId }) => {
    const session = await (window as unknown as { halo: HaloAPI }).halo.appChatSessionState(appId, conversationId)
    if (!session.success || !session.data) throw new Error('The digital human conversation could not be read')
    return (session.data as { isActive: boolean }).isActive
  }, { appId, conversationId })).toBe(false)
  await expect(page.getByTitle('Stop generation (Esc)', { exact: true })).toHaveCount(0)
  expect(await readAcceptanceErrors(page)).toEqual([])
}

const personAttribution = acceptance('chat.usage.reply-attribution', { surface: 'digital-human-chat' })
const personScope = acceptance('usage.dashboard.scoped-entries', { scope: 'digital-human' })
test('a digital human’s two reply totals survive restart and their usage scope excludes another person', { annotation: [personAttribution.annotation, personScope.annotation] }, async ({ acceptanceApp, model, window }) => {
  await navigateToChat(window)
  const person = await seedManagedPerson(window, 'Usage scope primary')
  const control = await seedManagedPerson(window, 'Usage scope control')
  const { questions, steps } = scriptTwoReplies(model, acceptanceApp.profile)

  await openNewPersonChat(window, person.spec.name)
  const first = await sendAcceptanceMessage(window, questions[0])
  const chat = parseAppChatKey(first.conversationId)
  if (!chat) throw new Error('The first reply must belong to a digital human’s own conversation')
  expect(chat).toMatchObject({ appId: person.id, channel: 'local' })
  expect(first.spaceId).toBe(person.spaceId)
  await waitForPersonReply(window, person.id, first.conversationId, replies[0].text)
  const second = await sendAcceptanceMessage(window, questions[1], { expectedTarget: first })
  expect(second.conversationId).toBe(first.conversationId)
  await waitForPersonReply(window, person.id, first.conversationId, replies[1].text)
  expect(steps).toEqual(expectedScript)
  for (const reply of replies) await inspectReply(window, reply)
  const chatName = 'Saved usage attribution chat'
  const renamed = await window.evaluate(input => (window as unknown as { halo: HaloAPI }).halo.imSessionsSetCustomName(input), {
    appId: person.id, channel: chat.channel, chatId: chat.chatId, name: chatName,
  })
  expect(renamed.success).toBe(true)

  await openNewPersonChat(window, control.spec.name)
  const controlTurn = await sendAcceptanceMessage(window, 'Supply a separate control reply for the other digital human.')
  expect(parseAppChatKey(controlTurn.conversationId)).toMatchObject({ appId: control.id, channel: 'local' })
  await waitForPersonReply(window, control.id, controlTurn.conversationId, 'Usage fixture conversation')

  const page = await acceptanceApp.restart()
  await navigateToChat(page)
  await openDigitalHumanConversation(page, person.spec.name, chatName)
  await expect(page.getByTitle(`Chatting with ${person.spec.name}`, { exact: true })).toBeVisible()
  for (const reply of replies) await inspectReply(page, reply)

  await openManagedPerson(page, person.spec.name)
  await page.getByRole('button', { name: 'Usage', exact: true }).click()
  await expect(reportedTokens(page)).toHaveText('360')
  const inScope = page.getByRole('region', { name: 'Recent activity' }).getByRole('listitem')
  await expect(inScope).toHaveCount(2)
  for (const row of await inScope.all()) await expect(row).toContainText(person.spec.name)
  await page.getByRole('button', { name: 'View in full statistics' }).click()
  await expect(page.getByRole('heading', { name: 'AI usage on this device', exact: true, level: 1 })).toBeVisible()
  await expect(reportedTokens(page)).toHaveText('360')
  await expect(page.getByRole('region', { name: 'Recent activity' }).getByRole('listitem')).toHaveCount(2)
  await page.getByRole('button', { name: /More filters.*1 selected/ }).click()
  const people = page.getByRole('group', { name: 'People', exact: true })
  await expect(people.getByRole('checkbox', { name: person.spec.name, exact: true })).toBeChecked()
  await expect(people.getByRole('checkbox', { name: control.spec.name, exact: true })).not.toBeChecked()
  await page.getByRole('button', { name: 'Done', exact: true }).click()
  await page.getByRole('button', { name: 'Clear filters', exact: true }).first().click()
  await expect(reportedTokens(page)).toHaveText('480')
  await expect(page.getByRole('region', { name: 'Recent activity' }).getByRole('listitem').filter({ hasText: control.spec.name })).toHaveCount(1)
  await page.getByRole('button', { name: 'Back', exact: true }).click()
  await expect(page.getByRole('heading', { name: person.spec.name, exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'View in full statistics' })).toBeVisible()
  await expect(reportedTokens(page)).toHaveText('360')

  await navigateToSettings(page)
  await openUsageDashboard(page)
  const period = page.getByRole('button', { name: 'This month', exact: true })
  const chatSource = page.getByRole('group', { name: 'Sources', exact: true }).getByRole('button', { name: 'Chat', exact: true })
  await period.click()
  await chatSource.click()
  await expect(reportedTokens(page)).toHaveText('480')
  const cdp = await page.context().newCDPSession(page)
  try {
    // Force the table below the fold even on large displays so restoration is measurable.
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 350, deviceScaleFactor: 1, mobile: false })
    const peopleGroup = page.getByRole('group', { name: 'Group by' }).getByRole('button', { name: 'Digital humans', exact: true })
    await peopleGroup.click()
    const personRow = page.getByRole('region', { name: 'Usage breakdown' }).getByRole('button', { name: person.spec.name, exact: true })
    await personRow.scrollIntoViewIfNeeded()
    const main = page.getByRole('main')
    const scrollTop = await main.evaluate(node => node.scrollTop)
    expect(scrollTop).toBeGreaterThan(0)
    await personRow.click()
    await expect(reportedTokens(page)).toHaveText('360')
    await page.getByRole('button', { name: 'AI Usage', exact: true }).click()
    await expect(period).toHaveAttribute('aria-pressed', 'true')
    await expect(chatSource).toHaveAttribute('aria-pressed', 'true')
    await expect(peopleGroup).toHaveAttribute('aria-pressed', 'true')
    await expect(personRow).toBeInViewport()
    await expect.poll(() => main.evaluate(node => node.scrollTop)).toBeCloseTo(scrollTop, 0)
    await expect(reportedTokens(page)).toHaveText('480')
  } finally {
    await cdp.send('Emulation.clearDeviceMetricsOverride')
    await cdp.detach()
  }
})

const teamSpace = 'halo-temp'
const teamMember = 'Usage teammate'

interface UsageTeamTask {
  team: Team
  label: string
  epochId: string
  appId: string
}

async function createUsageTeamTask(page: Page, name: string, label: string, appId: string): Promise<UsageTeamTask> {
  const created = await page.evaluate(input => (window as unknown as { halo: HaloAPI }).halo.teamCreate({ input }), {
    name, goal: 'Review isolated test work.', owningSpaceId: teamSpace,
    memberSourcing: 'manual' as const, collabMode: 'structured' as const, escalationRouting: 'user' as const,
    members: [{ appId, memberName: teamMember, role: 'Reviewer' }],
  })
  expect(created.success, `Create the standing team: ${created.error ?? ''}`).toBe(true)
  const team = created.data as Team
  const opened = await page.evaluate(input => (window as unknown as { halo: HaloAPI }).halo.teamOpenConversation(input), { teamId: team.id, title: label, memberAppId: appId })
  expect(opened.success, `Create a task for the local member: ${opened.error ?? ''}`).toBe(true)
  const { epochId } = opened.data as { epochId: string }
  return { team, label, epochId, appId }
}

function taskRoom(page: Page) {
  return page.getByRole('region', { name: 'Conversation', exact: true })
}

async function openUsageTaskDetails(page: Page, task: UsageTeamTask) {
  await openTeamCard(page, task.team.name)
  await page.getByRole('searchbox', { name: 'Search tasks', exact: true }).fill(task.label)
  await page.getByRole('button').filter({ has: page.getByText(task.label, { exact: true }) }).click()
  const panel = page.getByRole('region', { name: 'Task details', exact: true })
  await expect(panel.getByRole('heading', { name: task.label, exact: true })).toBeVisible()
  return panel
}

async function openUsageTeamTask(page: Page, task: UsageTeamTask) {
  const panel = await openUsageTaskDetails(page, task)
  await panel.getByRole('button', { name: 'Open conversation', exact: true }).click()
  const room = taskRoom(page)
  const recipient = room.locator(`[data-app-id="${task.appId}"]`)
  await recipient.click()
  await expect(recipient).toHaveAttribute('aria-pressed', 'true')
  await page.mouse.move(0, 0)
  return room
}

async function sendUsageTeamTurn(page: Page, task: UsageTeamTask, question: string, answer: string) {
  const room = taskRoom(page)
  await expect(room.locator(`[data-app-id="${task.appId}"]`)).toHaveAttribute('aria-pressed', 'true')
  const input = room.locator('textarea')
  await input.fill(question)
  await input.press('Enter')
  await expect(input).toHaveValue('')
  await expect(room.getByText(answer, { exact: true })).toBeVisible()
  const conversationId = buildTeamSessionKey(task.appId, task.team.id, task.epochId)
  await expect.poll(() => page.evaluate(async ({ appId, conversationId }) => {
    const session = await (window as unknown as { halo: HaloAPI }).halo.appChatSessionState(appId, conversationId)
    if (!session.success) throw new Error('The member’s real team conversation could not be inspected')
    return (session.data as { isActive: boolean } | null)?.isActive === true
  }, { appId: task.appId, conversationId }), { timeout: 30000 }).toBe(false)
  const history = () => page.evaluate(async data => {
    const result = await (window as unknown as { halo: HaloAPI }).halo.teamChatMessages(data)
    if (!result.success || !Array.isArray(result.data)) throw new Error('The member’s real transcript could not be read')
    return result.data as TranscriptMessage[]
  }, { teamId: task.team.id, epochId: task.epochId, spaceId: teamSpace, appId: task.appId })
  await expect.poll(async () => {
    const messages = await history()
    return {
      input: messages.filter(message => message.role === 'user' && message.content === question).length,
      output: messages.filter(message => message.role === 'assistant' && message.content === answer && !message.error).length,
    }
  }).toEqual({ input: 1, output: 1 })
  const stored = (await history()).find(message => message.role === 'assistant' && message.content === answer && !message.error)
  if (!stored?.id) throw new Error('The completed reply must have a durable message ID')
  return stored.id
}

test('a standing team’s Usage button scopes local work to that team and returns to the same task', acceptance('usage.dashboard.scoped-entries', { scope: 'team' }), async ({ model, window }) => {
  await navigateToChat(window)
  const appId = await installTeammate(window, teamSpace, teamMember, 'Answer the owner’s isolated team question.')
  const primary = await createUsageTeamTask(window, 'Usage release crew', 'Release usage review', appId)
  const control = await createUsageTeamTask(window, 'Usage control crew', 'Control usage review', appId)
  const fixtures = [primary, control].map((task, index) => ({ task, question: `Review team usage sample ${index}.`, answer: `Team usage sample ${index} reviewed.` }))
  model.respond(request => ({ text: fixtures.find(({ question }) => request.lastUserText.includes(question))?.answer ?? 'No test work requested.' }))
  for (const { task, question, answer } of fixtures) {
    await openUsageTeamTask(window, task)
    await sendUsageTeamTurn(window, task, question, answer)
  }
  expect(model.exchanges.map(exchange => exchange.request.protocol)).toEqual(['anthropic', 'anthropic'])
  await navigateToChat(window)
  await window.getByRole('button', { name: 'New conversation', exact: true }).first().click()
  const independent = await sendAcceptanceMessage(window, 'Record work outside both teams.')
  await expect(window.locator('.message-assistant').last()).toContainText('No test work requested.')
  await waitForAcceptanceIdle(window, independent.conversationId)

  const panel = await openUsageTaskDetails(window, primary)
  await window.getByTitle('More', { exact: true }).click()
  const openUsage = window.getByRole('button', { name: 'Usage', exact: true })
  await openUsage.click()
  await expectUsageScope(window, `${primary.team.name} usage · This device only`, teamGroups)
  const memberRow = window.getByRole('table', { name: 'Digital human', exact: true }).getByRole('row').filter({ hasText: teamMember })
  await expect(memberRow.getByRole('cell').first()).toHaveText('120')
  await expect(reportedTokens(window)).toHaveText('120')
  const activities = window.getByRole('region', { name: 'Recent activity', exact: true }).getByRole('listitem')
  await expect(activities).toHaveCount(1)
  await expect(activities).toContainText(primary.team.name)
  await window.getByRole('button', { name: /More filters.*1 selected/ }).click()
  const filter = window.getByRole('group', { name: 'Teams', exact: true })
  await expect(filter.getByRole('checkbox', { name: primary.team.name, exact: true })).toBeChecked()
  await expect(filter.getByRole('checkbox', { name: control.team.name, exact: true })).not.toBeChecked()
  await window.getByRole('button', { name: 'Done', exact: true }).click()
  await window.getByRole('button', { name: 'Clear filters', exact: true }).first().click()
  await expectUsageScope(window, 'AI usage on this device', deviceGroups)
  await expect(reportedTokens(window)).toHaveText('360')
  await expect(activities).toHaveCount(3)
  await expect(activities.filter({ hasText: control.team.name })).toHaveCount(1)
  await window.getByRole('button', { name: primary.team.name, exact: true }).click()
  await expect(panel.getByRole('heading', { name: primary.label, exact: true })).toBeVisible()
  await expect(window.getByRole('searchbox', { name: 'Search tasks' })).toHaveValue(primary.label)
  await panel.getByRole('button', { name: 'Open conversation', exact: true }).click()
  const room = taskRoom(window)
  await expect(room.locator(`[data-app-id="${appId}"]`)).toHaveAttribute('aria-pressed', 'true')
  await expect(room.getByText(fixtures[0].answer, { exact: true })).toBeVisible()
  await expect(room.getByText(fixtures[1].answer, { exact: true })).toHaveCount(0)

  await navigateToSettings(window)
  await openUsageDashboard(window)
  await expectUsageScope(window, 'AI usage on this device', deviceGroups)
  const group = window.getByRole('group', { name: 'Group by', exact: true })
  await group.getByRole('button', { name: 'Teams', exact: true }).click()
  await window.getByRole('table', { name: 'Team', exact: true }).getByRole('button', { name: control.team.name, exact: true }).click()
  await expectUsageScope(window, `${control.team.name} usage · This device only`, teamGroups)
  await expect(memberRow.getByRole('cell').first()).toHaveText('120')
  await expect(activities).toHaveCount(1)
  await expect(activities).toContainText(control.team.name)

  const models = group.getByRole('button', { name: 'Models', exact: true })
  await models.click()
  await window.getByRole('button', { name: 'This month', exact: true }).click()
  await window.getByRole('combobox', { name: 'Workspace', exact: true }).selectOption(teamSpace)
  await expect(models).toHaveAttribute('aria-pressed', 'true')
  await expect(reportedTokens(window)).toHaveText('120')
  await toggleUsageTeam(window, primary.team.name, true)
  await expectUsageScope(window, '2 teams · Usage on this device', deviceGroups)
  await expect(reportedTokens(window)).toHaveText('240')
  await expect(activities).toHaveCount(2)
  for (const { task } of fixtures) await expect(activities.filter({ hasText: task.team.name })).toHaveCount(1)
  await toggleUsageTeam(window, control.team.name, false)
  await expectUsageScope(window, `${primary.team.name} usage · This device only`, teamGroups)
  await expect(activities).toHaveCount(1)
  await expect(activities).toContainText(primary.team.name)
})

// Only read-only tasks open a member's execution record instead of a homepage conversation.
// Change the entry route with the fixture shut down, leaving the real transcript and usage intact.
function prepareReadOnlyTask(profile: string, task: UsageTeamTask) {
  const db = new DatabaseSync(teamProfileDatabase(profile))
  try {
    const result = db.prepare('UPDATE team_epochs SET chat_key = ? WHERE team_id = ? AND id = ?').run(`im:fixture:${task.epochId}`, task.team.id, task.epochId)
    expect(result.changes).toBe(1)
  } finally { db.close() }
}

async function openUsageReplay(page: Page, task: UsageTeamTask) {
  const panel = await openUsageTaskDetails(page, task)
  await panel.locator(`[data-link-app="${task.appId}"]`).first().click()
  await panel.getByRole('button', { name: 'Execution record', exact: true }).click()
  await expect(panel.getByText(task.label, { exact: true }).first()).toBeVisible()
  return panel
}

async function inspectTeamReplyUsage(page: Page, task: UsageTeamTask, surface: 'team-member-chat' | 'team-task-replay', ids: string[]) {
  const transcript = surface === 'team-task-replay' ? await openUsageReplay(page, task) : await openUsageTeamTask(page, task)
  if (surface === 'team-task-replay') {
    for (const reply of replies) {
      const record = transcript.locator('summary').filter({ hasText: 'Human request' }).filter({ hasText: reply.text })
      await expect(record).toHaveCount(1)
      await record.click()
    }
  }
  for (const [index, reply] of replies.entries()) {
    const row = transcript.locator(`[data-message-id=${JSON.stringify(ids[index])}]`)
    await expect(row).toHaveCount(1)
    await expect(row.getByText(reply.text, { exact: true })).toBeVisible()
    await inspectReplyUsage(page, row, reply, async () => {
      if (surface === 'team-task-replay') await transcript.locator('summary').first().focus()
      else await transcript.locator('textarea').focus()
    })
  }
}

for (const surface of ['team-member-chat', 'team-task-replay'] as const) {
  test(`${surface} keeps each saved team reply’s usage after restart`, acceptance('chat.usage.reply-attribution', { surface }), async ({ acceptanceApp, model, window }) => {
    await navigateToChat(window)
    const appId = await installTeammate(window, teamSpace, teamMember, 'Answer the owner’s isolated team question.')
    const task = await createUsageTeamTask(window, 'Usage replay crew', 'Verify team reply usage', appId)
    const { questions, steps } = scriptTwoReplies(model, acceptanceApp.profile)
    await openUsageTeamTask(window, task)
    const ids: string[] = []
    for (const [index, question] of questions.entries()) ids.push(await sendUsageTeamTurn(window, task, question, replies[index].text))
    expect(new Set(ids).size).toBe(2)
    expect(steps).toEqual(expectedScript)
    expect(model.exchanges).toHaveLength(3)
    const active = surface === 'team-task-replay' ? await acceptanceApp.restart(profile => prepareReadOnlyTask(profile, task)) : window
    await inspectTeamReplyUsage(active, task, surface, ids)
    const page = await acceptanceApp.restart()
    await navigateToChat(page)
    await inspectTeamReplyUsage(page, task, surface, ids)
    expect(model.exchanges).toHaveLength(3)
  })
}

test('a local team task offers usage only on finished replies, including after a teammate speaks mid-turn', acceptance('chat.usage.team-live-settlement'), async ({ model, window, acceptanceApp }, info) => {
  const senderPrompt = 'Send the requested receipt to the reviewer.'
  const sender = await installTeammate(window, teamSpace, 'Receipt sender', senderPrompt)
  const appId = await installTeammate(window, teamSpace, teamMember, 'Review the receipt.')
  const { team, intended } = await createAwareTeam(window, {
    spaceId: teamSpace, name: 'Receipt review team', askerAppId: sender, askerRole: 'Coordinator',
    teammateAppId: appId, teammateRole: 'Reviewer', intendedLabel: 'Review task receipts', unrelatedLabel: 'Other task',
  })
  const task = { team, ...intended, appId }
  const room = await openUsageTeamTask(window, task)
  const note = 'The second reviewer confirmed the receipt.'
  const partial = 'Reading the local receipt.'
  const answer = 'The task receipt is verified.'
  const file = join(acceptanceApp.profile, '.halo/temp/artifacts/live-usage.txt')
  writeFileSync(file, 'Verified receipt contents.')
  const firstCall = createModelGate()
  const finalCall = createModelGate()
  let delivery: string | undefined
  let readNote = false
  model.respond(request => {
    if (systemOf(request).includes(senderPrompt)) {
      const sent = request.toolResults.find(item => item.id === 'send-task-receipt')
      if (!sent) return { tools: [modelTool(request, 'team_send', { to: appId, message: note }, 'send-task-receipt')] }
      delivery = sent.text
      return { text: 'Receipt sent.' }
    }
    const read = request.toolResults.find(item => item.id === 'read-task-receipt')
    if (read) {
      readNote = !read.error && read.text.includes('Verified receipt contents.') && request.text.includes(note)
      return { text: answer, hold: finalCall.promise, anthropicUsage: { input_tokens: 300, output_tokens: 10 } }
    }
    if (request.lastUserText.includes('File the first receipt')) return { text: replies[0].text }
    return { text: partial, tools: [modelTool(request, 'Read', { file_path: file }, 'read-task-receipt')], hold: firstCall.promise }
  })
  try {
    const firstId = await sendUsageTeamTurn(window, task, 'File the first receipt.', replies[0].text)
    const firstRow = room.locator(`[data-message-id=${JSON.stringify(firstId)}]`)
    const usage = room.getByRole('button', { name: 'Usage for this reply', exact: true })
    const inspectFirst = () => inspectReplyUsage(window, firstRow, replies[0], () => room.locator('textarea').focus())
    await room.locator('textarea').fill('Read the local receipt and confirm it.')
    await room.locator('textarea').press('Enter')
    await expect(room.locator('.message-working')).toContainText(partial)
    await expect(usage).toHaveCount(1)
    await inspectFirst()
    const sent = await window.evaluate(input => (window as unknown as { halo: HaloAPI }).halo.teamSendToMember(input), {
      teamId: team.id, epochId: intended.epochId, spaceId: teamSpace, appId: sender, message: 'Please send your receipt to the reviewer.',
    })
    expect(sent.success).toBe(true)
    await expect.poll(() => delivery).toContain('while they were working')
    firstCall.release()
    await expect(room.locator('.message-working')).toContainText(answer)
    expect(readNote).toBe(true)
    await openUsageTeamTask(window, task)
    await expect(room.locator('.message-working')).toContainText(answer)
    await expect(usage).toHaveCount(1)
    await inspectFirst()
    await info.attach('active-team-reply', { body: await room.locator('.message-working').filter({ hasText: answer }).screenshot(), contentType: 'image/png' })
    finalCall.release()
    const row = room.locator('[data-message-id]').filter({ has: window.getByText(answer, { exact: true }) }).last()
    await expect(usage).toHaveCount(2)
    await expect(row.getByRole('button', { name: 'Usage for this reply' })).toHaveText('300')
    await inspectReplyUsage(window, row, { text: answer, calls: 2, tokens: 430 }, async () => {
      await info.attach('settled-team-usage', { body: await replyUsageDetails(window).screenshot(), contentType: 'image/png' })
      await room.locator('textarea').focus()
    })
    await inspectFirst()
  } finally {
    firstCall.release()
    finalCall.release()
  }
})

for (const surface of ['space-chat', 'team-member-chat', 'team-task-replay'] as const) {
  test(`${surface} distinguishes the last model context from the cost of a whole reply`, acceptance('chat.usage.context-and-turn', { surface }), async ({ acceptanceApp, model, window }, info) => {
    const answer = 'The final context receipt is ready.'
    const question = 'Read the receipt and confirm the final context.'
    const file = join(acceptanceApp.profile, '.halo/temp/artifacts/context-receipt.txt')
    const marker = 'Context fixture for the second model call.'
    writeFileSync(file, marker)
    let readReceipt = false
    model.respond(request => {
      const result = request.toolResults.find(item => item.id === 'read-context-receipt')
      if (result) {
        readReceipt = !result.error && result.text.includes(marker)
        return { text: answer, anthropicUsage: { input_tokens: 8_000, cache_read_input_tokens: 5_000, cache_creation_input_tokens: 1_000, output_tokens: 20 } }
      }
      return { tools: [modelTool(request, 'Read', { file_path: file }, 'read-context-receipt')], anthropicUsage: { input_tokens: 44_000, output_tokens: 20 } }
    })
    await navigateToChat(window)
    let task: UsageTeamTask | undefined
    let title: string | undefined
    let id: string
    if (surface === 'space-chat') {
      const turn = await sendAcceptanceMessage(window, question)
      await expect(window.locator('.message-assistant').last()).toContainText(answer)
      await waitForAcceptanceIdle(window, turn.conversationId)
      const saved = await readAcceptanceConversation(window, turn.spaceId, turn.conversationId)
      const message = saved.messages.find(item => item.role === 'assistant' && item.content.includes(answer))
      if (!message?.id) throw new Error('The completed reply should have a saved identity')
      id = message.id
      title = saved.title
    } else {
      const appId = await installTeammate(window, teamSpace, teamMember, 'Verify the context receipt with the owner.')
      task = await createUsageTeamTask(window, 'Context review team', 'Inspect reply context', appId)
      await openUsageTeamTask(window, task)
      id = await sendUsageTeamTurn(window, task, question, answer)
    }
    expect(readReceipt).toBe(true)
    expect(model.exchanges.map(item => item.request.protocol)).toEqual(['anthropic', 'anthropic'])

    const active = surface === 'team-task-replay' && task ? await acceptanceApp.restart(profile => prepareReadOnlyTask(profile, task)) : window
    for (const stage of ['completed', 'reopened']) {
      const page = stage === 'completed' ? active : await acceptanceApp.restart()
      if (stage === 'reopened') await navigateToChat(page)
      let transcript: Locator = page.locator('body')
      if (task) {
        transcript = surface === 'team-task-replay' ? await openUsageReplay(page, task) : await openUsageTeamTask(page, task)
        if (surface === 'team-task-replay') await transcript.locator('summary').filter({ hasText: answer }).click()
      } else if (stage === 'reopened') {
        await page.getByText(title!, { exact: true }).first().click()
      }
      const row = transcript.locator(`[data-message-id=${JSON.stringify(id)}]`)
      await expect(row.getByText(answer, { exact: true })).toBeVisible()
      const button = row.getByRole('button', { name: 'Usage for this reply', exact: true })
      await expect(button).toHaveText('14K')
      const arc = button.locator('circle[stroke-dasharray]')
      await expect(arc).toHaveCount(1)
      const fraction = await arc.evaluate(node => {
        const [filled, full] = node.getAttribute('stroke-dasharray')!.split(/[ ,]+/).map(Number)
        return filled / full
      })
      expect(fraction).toBeCloseTo(0.07, 3)
      await button.press('Enter')
      const details = replyUsageDetails(page)
      await expectUsageTotal(details, 58_040)
      await expect(details.getByText('2 model calls', { exact: true })).toBeVisible()
      await expect(details.locator('dt')).toHaveText(['Total', 'Input', 'Output', 'Cache read', 'Cache write'])
      for (const [label, value] of [['Input', '52K'], ['Output', '40'], ['Cache read', '5.0K'], ['Cache write', '1.0K']]) {
        await expect(usageFigure(details, label)).toHaveText(value)
      }
      await expect(details.getByRole('heading')).toHaveText(['Usage this turn', 'Context Window'])
      await expect(details.getByText('7%', { exact: true })).toBeVisible()
      await expect(details.getByText('Used 14K / 200K', { exact: true })).toBeVisible()
      await info.attach(`reply-usage-${stage}`, { body: await details.screenshot(), contentType: 'image/png' })
      await button.press('Escape')
    }
    expect(model.exchanges).toHaveLength(2)
  })
}

for (const history of ['recorded', 'missing', 'without-call-receipt'] as const) {
  test(`a historical team reply with its window ${history} uses only the original context evidence`, acceptance('chat.usage.historical-team-context', { window: history }), async ({ acceptanceApp, model, window }, info) => {
    const question = 'Find the archived team receipt.'
    const answer = 'The archived team receipt is present.'
    const usage = { input_tokens: 100, output_tokens: 20 }
    model.respond(() => ({ text: answer, anthropicUsage: usage }))
    await navigateToChat(window)
    const appId = await installTeammate(window, teamSpace, teamMember, 'Read the owner’s archived receipt.')
    const task = await createUsageTeamTask(window, 'Archive review team', 'Check the old receipt', appId)
    await openUsageTeamTask(window, task)
    const id = await sendUsageTeamTurn(window, task, question, answer)
    const page = await acceptanceApp.restart(async profile => {
      const runs = join(profile, '.halo/temp/.halo/apps', appId, 'runs')
      const files = readdirSync(runs).filter(name => name.endsWith('.jsonl') && readFileSync(join(runs, name), 'utf8').includes(answer))
      expect(files).toHaveLength(1)
      const file = join(runs, files[0])
      // Recreate an older transcript after shutdown: leave the actual calls and the usage database intact.
      const events = readFileSync(file, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line))
      const frames = events.map(event => ({ type: event.type, root: event.parent_tool_use_id == null, stream: event.event?.type, id: event.message?.id ?? event.event?.message?.id, model: event.message?.model ?? event.event?.message?.model, usage: event.message?.usage ?? event.event?.message?.usage ?? event.event?.usage, context: event._contextUsage }))
      await info.attach('historical-source-frames', { body: JSON.stringify(frames), contentType: 'application/json' })
      const result = events.findLast(event => event.type === 'result' && event.parent_tool_use_id == null)
      expect(result?._contextUsage).toMatchObject({ inputTokens: usage.input_tokens, outputTokens: usage.output_tokens, contextWindow: 200_000 })
      const assistant = events.findLast(event => event.type === 'assistant' && event.parent_tool_use_id == null && event.message?.content?.some((block: { type: string; text?: string }) => block.type === 'text' && block.text === answer))
      expect(assistant?.message?.model).toBe('claude-sonnet-4-5')
      // Older producers put the call receipt on the assistant message instead of the result snapshot.
      if (history === 'without-call-receipt') {
        expect(assistant.message.usage).toMatchObject({ input_tokens: 0, output_tokens: 0 })
      } else {
        assistant.message.usage = { ...assistant.message.usage, ...usage }
      }
      for (const event of events) {
        delete event._contextUsage
        if (event.type === 'result') {
          if (history !== 'missing') {
            event.modelUsage = { ...event.modelUsage, [assistant.message.model]: { ...event.modelUsage?.[assistant.message.model], contextWindow: 1_000 } }
          } else {
            for (const receipt of Object.values(event.modelUsage ?? {}) as Array<{ contextWindow?: number }>) delete receipt.contextWindow
          }
        }
      }
      writeFileSync(file, events.map(event => JSON.stringify(event)).join('\n') + '\n')
    })
    await navigateToChat(page)
    const room = await openUsageTeamTask(page, task)
    const row = room.locator(`[data-message-id=${JSON.stringify(id)}]`)
    await expect(row.getByText(answer, { exact: true })).toBeVisible()
    const button = row.getByRole('button', { name: 'Usage for this reply', exact: true })
    await expect(button).toHaveText(history === 'recorded' ? '100' : '—')
    await expect(button.locator('circle[stroke-dasharray]')).toHaveCount(history === 'recorded' ? 1 : 0)
    await button.press('Enter')
    const details = replyUsageDetails(page)
    await expectUsageTotal(details, 120)
    await expect(details.getByText('1 model calls', { exact: true })).toBeVisible()
    if (history === 'recorded') {
      await expect(details.getByText('Used 100 / 1.0K', { exact: true })).toBeVisible()
      await expect(details.getByText('10%', { exact: true })).toBeVisible()
    } else {
      await expect(details.getByText('Context not recorded for this reply', { exact: true })).toBeVisible()
      await expect(details.getByRole('heading', { name: 'Context Window', exact: true })).toHaveCount(0)
      await expect(details.getByText(/\d+%/)).toHaveCount(0)
    }
    expect(model.exchanges).toHaveLength(1)
  })
}

const exportWorkspace = 'Usage export, "selected"'
const controlWorkspace = 'Usage export control'
const exportModel = 'claude-sonnet-4-5'
const exportColumns = ['recordType', 'localTime', 'source', 'digitalHuman', 'team', 'workspace', 'model', 'status', 'totalTokens', 'estimatedTokens', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'durationSec', 'retryReason', 'toolOrSkill', 'result', 'activityRef']

async function recordExportUsage(page: Page, model: AcceptanceModel) {
  await navigateToChat(page)
  const selected = await seedManagedSpace(page, exportWorkspace)
  const control = await seedManagedSpace(page, controlWorkspace)
  const fixtures = [selected, control].map((space, index) => ({
    space, question: `Private CSV prompt marker ${index}`, answer: `Private CSV answer marker ${index}`,
  }))
  model.respond(request => ({ text: fixtures.find(fixture => request.lastUserText.includes(fixture.question))?.answer ?? 'Unrelated scripted response' }))
  const privateValues: string[] = []
  for (const { space, question, answer } of fixtures) {
    await navigateToWorkspaces(page)
    await workspaceCard(page, space.name).click()
    await expect(page.getByTitle(`Current workspace: ${space.name} — click to switch`, { exact: true })).toBeVisible()
    const turn = await sendAcceptanceMessage(page, question)
    expect(turn.spaceId).toBe(space.id)
    await expect(page.locator('.message-assistant [data-message-content]').last()).toHaveText(answer)
    await waitForAcceptanceIdle(page, turn.conversationId)
    const saved = await readAcceptanceConversation(page, space.id, turn.conversationId)
    expect(saved.messages.map(message => message.content)).toEqual([question, answer])
    privateValues.push(question, answer, space.id, saved.id, ...saved.messages.map(message => message.id))
  }
  expect(model.exchanges.map(exchange => exchange.request.protocol)).toEqual(['anthropic', 'anthropic'])
  return { scopeId: selected.id, privateValues }
}

async function selectExportScope(page: Page) {
  await navigateToSettings(page)
  await openUsageDashboard(page)
  const period = page.getByRole('button', { name: 'This month', exact: true })
  await period.click()
  await expect(period).toHaveAttribute('aria-pressed', 'true')
  const activity = page.getByRole('region', { name: 'Recent activity', exact: true })
  await expect(reportedTokens(page)).toHaveText('240')
  await expect(activity.getByRole('listitem').filter({ hasText: controlWorkspace })).toHaveCount(1)
  const workspace = page.getByRole('combobox', { name: 'Workspace', exact: true })
  await workspace.selectOption({ label: exportWorkspace })
  await expect(reportedTokens(page)).toHaveText('120')
  await expect(activity.getByRole('listitem')).toHaveCount(1)
  await expect(activity.getByRole('listitem')).toContainText(exportWorkspace)
}

function expectScopedCsv(bytes: Buffer, name: string, privateValues: string[], scope: { column: 'workspace' | 'digitalHuman'; name: string; excludes: string; source: 'space_chat' | 'human_chat' }) {
  expect(bytes.subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]))
  const content = bytes.subarray(3).toString('utf8')
  expect(content).not.toMatch(/(?<!\r)\n|\r(?!\n)|\ufffd/)
  for (const value of [...privateValues, scope.excludes]) expect(content).not.toContain(value)
  const [metadata, header, ...lines] = content.split('\r\n')
  expect(lines.pop()).toBe('')
  const range = /^# Halo AI usage · (\d{4}-\d{2}-01) – (\d{4}-\d{2}-\d{2}) · exported /.exec(metadata)
  if (!range) throw new Error('The export must describe the selected calendar month')
  const [, first, last] = range
  const [year, month] = first.split('-').map(Number)
  expect(last).toBe(new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10))
  expect(name).toBe(`halo-ai-usage-${first.replaceAll('-', '')}-${last.replaceAll('-', '')}.csv`)
  expect(header.split(',')).toEqual(exportColumns)
  expect(lines).toHaveLength(2)
  const rows = lines.map(line => {
    const matches = [...line.matchAll(/(?:^|,)("(?:[^"]|"")*"|[^,"]*)(?=,|$)/g)]
    expect(matches.map(match => match[0]).join('')).toBe(line)
    const fields = matches.map(match => match[1])
    expect(fields).toHaveLength(exportColumns.length)
    expect(fields[exportColumns.indexOf(scope.column)]).toBe(`"${scope.name.replaceAll('"', '""')}"`)
    return Object.fromEntries(exportColumns.map((key, index) => {
      const field = fields[index]
      return [key, field.startsWith('"') ? field.slice(1, -1).replaceAll('""', '"') : field]
    }))
  })
  const scoped = { [scope.column]: scope.name, source: scope.source, activityRef: 'A1' }
  expect(rows).toEqual([
    expect.objectContaining({ ...scoped, recordType: 'activity', status: 'succeeded' }),
    expect.objectContaining({ ...scoped, recordType: 'model_call', model: exportModel, totalTokens: '120', estimatedTokens: '0', inputTokens: '100', outputTokens: '20' }),
  ])
}

async function saveDesktopCsv(app: ElectronApplication, page: Page, filePath: string) {
  // Substitute only the OS file selection; export calculation, IPC and disk writes stay real.
  const dialog = await app.evaluateHandle(({ dialog }, path) => {
    const original = dialog.showSaveDialog
    const calls: Electron.SaveDialogOptions[] = []
    dialog.showSaveDialog = async (...args: [Electron.SaveDialogOptions] | [Electron.BaseWindow, Electron.SaveDialogOptions]) => {
      const options = args.length === 2 ? args[1] : args[0]
      if (!options.filters?.some(filter => filter.extensions.includes('csv'))) {
        return args.length === 2 ? original(args[0], args[1]) : original(args[0])
      }
      calls.push(options)
      return { canceled: false, filePath: path }
    }
    return { calls, restore: () => { dialog.showSaveDialog = original } }
  }, filePath)
  try {
    const exportButton = page.getByRole('button', { name: 'Export CSV', exact: true })
    await exportButton.click()
    const notice = page.getByRole('heading', { name: `Exported ${basename(filePath)}`, exact: true })
    await expect(notice).toBeVisible()
    const calls = await dialog.evaluate(observation => observation.calls)
    expect(calls).toEqual([{ defaultPath: expect.stringMatching(/^halo-ai-usage-/), filters: [{ name: 'CSV', extensions: ['csv'] }] }])
    return calls[0].defaultPath!
  } finally {
    await dialog.evaluate(observation => observation.restore())
    await dialog.dispose()
  }
}

const workspaceExport = { column: 'workspace', name: exportWorkspace, excludes: controlWorkspace, source: 'space_chat' } as const

test('desktop usage saves a workspace CSV without exposing conversation content', acceptance('usage.dashboard.record-lifecycle', { operation: 'desktop-export' }), async ({ acceptanceApp, model, window }, info) => {
  const { privateValues } = await recordExportUsage(window, model)
  await selectExportScope(window)
  const path = info.outputPath('saved-usage.csv')
  const name = await saveDesktopCsv(acceptanceApp.app, window, path)
  expectScopedCsv(readFileSync(path), name, [...privateValues, acceptanceApp.profile], workspaceExport)
  await info.attach('scoped-usage-csv', { path, contentType: 'text/csv' })
})

test('packaged usage saves a digital-human CSV without exposing conversation content', acceptance('usage.dashboard.packaged-export'), async ({ acceptanceApp, model, window }, info) => {
  if (!process.env.HALO_ACCEPTANCE_MODE) test.skip(!process.env.HALO_E2E_PACKAGED_APP, 'Requires a controlled packaged executable')
  expect(await acceptanceApp.app.evaluate(({ app }) => app.isPackaged)).toBe(true)
  await navigateToChat(window)
  const selected = await seedManagedPerson(window, 'Usage CSV, "Reporter"')
  const control = await seedManagedPerson(window, 'Usage CSV control')
  const fixtures = [selected, control].map((person, index) => ({ person, question: `Private CSV prompt marker ${index}`, answer: `Private CSV answer marker ${index}` }))
  model.respond(request => ({ text: fixtures.find(fixture => request.lastUserText.includes(fixture.question))?.answer ?? 'Unrelated scripted response' }))
  const privateValues = [acceptanceApp.profile]
  for (const { person, question, answer } of fixtures) {
    await openNewPersonChat(window, person.spec.name)
    const turn = await sendAcceptanceMessage(window, question)
    expect(parseAppChatKey(turn.conversationId)).toMatchObject({ appId: person.id, channel: 'local' })
    await waitForPersonReply(window, person.id, turn.conversationId, answer)
    privateValues.push(question, answer, person.id, turn.conversationId)
  }
  await openManagedPerson(window, selected.spec.name)
  await window.getByRole('button', { name: 'Usage', exact: true }).click()
  await expect(reportedTokens(window)).toHaveText('120')
  await window.getByRole('button', { name: 'View in full statistics', exact: true }).click()
  const period = window.getByRole('button', { name: 'This month', exact: true })
  await period.click()
  await expect(period).toHaveAttribute('aria-pressed', 'true')
  await expect(reportedTokens(window)).toHaveText('120')
  const activity = window.getByRole('region', { name: 'Recent activity', exact: true }).getByRole('listitem')
  await expect(activity).toHaveCount(1)
  await expect(activity).toContainText(selected.spec.name)
  const path = info.outputPath('saved-usage.csv')
  const name = await saveDesktopCsv(acceptanceApp.app, window, path)
  expectScopedCsv(readFileSync(path), name, privateValues, { column: 'digitalHuman', name: selected.spec.name, excludes: control.spec.name, source: 'human_chat' })
  await info.attach('scoped-usage-csv', { path, contentType: 'text/csv' })
  await window.getByRole('button', { name: 'Clear filters', exact: true }).first().click()
  await expect(reportedTokens(window)).toHaveText('240')
  await expect(activity.filter({ hasText: control.spec.name })).toHaveCount(1)
})

test('a Remote Access browser downloads a scoped CSV without exposing conversation content', acceptance('usage.dashboard.remote-export'), async ({ acceptanceApp, model, remote, window }, info) => {
  expect(await acceptanceApp.app.evaluate(({ app }) => app.isPackaged)).toBe(true)
  const { scopeId, privateValues } = await recordExportUsage(window, model)
  await remote.login()
  await selectExportScope(remote.page)
  const url = new URL('/api/usage/export-csv', remote.url).href
  const [response, download] = await Promise.all([
    remote.page.waitForResponse(response => response.url() === url && response.request().method() === 'POST'),
    remote.page.waitForEvent('download'),
    remote.page.getByRole('button', { name: 'Export CSV', exact: true }).click(),
  ])
  expect(response.ok()).toBe(true)
  expect(response.request().postDataJSON()).toMatchObject({ workspaceIds: [scopeId], period: 'month', offset: 0 })
  const path = info.outputPath('downloaded-usage.csv')
  await download.saveAs(path)
  expect(await download.failure()).toBeNull()
  const bytes = readFileSync(path)
  expectScopedCsv(bytes, download.suggestedFilename(), [...privateValues, acceptanceApp.profile], workspaceExport)
  await info.attach('scoped-usage-csv', { path, contentType: 'text/csv' })
})

for (const operation of ['cancel-clear', 'confirm-clear'] as const) {
  const binding = acceptance('usage.dashboard.record-lifecycle', { operation })
  test(`clear operation ${operation} does not change the conversation`, { annotation: binding.annotation }, async ({ model, window }) => {
    const reply = 'The existing conversation must remain.'
    model.respond(() => ({ text: reply }))
    await navigateToChat(window)
    const sent = await sendAcceptanceMessage(window, 'Record this reply before checking the usage settings.')
    await expect(window.locator('.message-assistant').last()).toContainText(reply)
    await waitForAcceptanceIdle(window, sent.conversationId)
    const before = await readAcceptanceConversation(window, sent.spaceId, sent.conversationId)
    await navigateToSettings(window)
    const card = window.locator('#usage')
    await card.scrollIntoViewIfNeeded()
    const action = card.getByRole('button', { name: 'Clear usage records' })
    await action.click()
    const prompt = window.getByRole('alertdialog', { name: 'Clear all usage records?' })
    await expect(prompt).toBeVisible()
    await prompt.getByRole('button', { name: operation === 'confirm-clear' ? 'Clear' : 'Cancel', exact: true }).click()
    await expect(prompt).toHaveCount(0)
    if (operation === 'confirm-clear') {
      await expect(card.getByText(/No usage recorded yet/)).toBeVisible()
      await expect(card.getByRole('button', { name: 'View full statistics' })).toHaveCount(0)
    } else {
      await expect(card.getByRole('button', { name: 'View full statistics' })).toBeVisible()
    }
    const after = await readAcceptanceConversation(window, sent.spaceId, sent.conversationId)
    expect(after.messages.map(message => [message.id, message.content])).toEqual(before.messages.map(message => [message.id, message.content]))
  })
}
