import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { DatabaseSync } from 'node:sqlite'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { basename, join } from 'node:path'
import { buildSync } from 'esbuild'
import type { ElectronApplication, Locator, Page } from '@playwright/test'
import type { HaloAPI } from '../../../src/preload'
import { buildTeamSessionKey, parseAppChatKey } from '../../../src/shared/apps/im-keys'
import type { Team } from '../../../src/shared/apps/team-types'
import type { TranscriptMessage } from '../../../src/shared/types/transcript'
import { acceptance, readAcceptanceConversation, readAcceptanceErrors, sendAcceptanceMessage, waitForAcceptanceIdle } from '../fixtures/acceptance-app'
import { openAutomation, readAutomationRuns, readAutomationState, startAutomation, waitForAutomationResult } from '../fixtures/acceptance-automation'
import { openManagedPerson, readManagedPerson, seedManagedPerson, seedManagedSpace, workspaceCard } from '../fixtures/acceptance-management'
import { createModelGate, modelTool, type AcceptanceModel } from '../fixtures/acceptance-model'
import { test, expect } from '../fixtures/acceptance-remote'
import { expectUsageTotal, replyUsageDetails, usageFigure } from '../fixtures/acceptance-reply-usage'
import { createAwareTeam, installTeammate, systemOf } from '../fixtures/acceptance-team-awareness'
import { teamProfileDatabase } from '../fixtures/acceptance-team-migration'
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
  await expect(tooltip.getByText(reply.calls === 1 ? '1 model call' : `${reply.calls} model calls`, { exact: true })).toBeVisible()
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
  return page.locator('dt').filter({ hasText: /^Tokens(?: · |$)/ }).locator('..').locator('dd').first()
}

async function openUsageDashboard(page: Page, remote = false) {
  const card = page.locator('#usage')
  await card.scrollIntoViewIfNeeded()
  await expect(card.getByRole('heading', { name: 'AI Usage', exact: true })).toBeVisible()
  await card.getByRole('button', { name: 'View full statistics' }).click()
  const title = remote ? 'AI usage on the computer running Halo' : 'AI usage on this device'
  await expect(page.getByRole('heading', { name: title, exact: true, level: 1 })).toBeVisible()
}

test('a successful unmetered stream is estimated but an explicit zero stays zero', acceptance('usage.dashboard.missing-usage'), async ({ model, window }, info) => {
  const turns = [
    { question: 'What time does the museum open?', text: 'The museum opens at ten in the morning.', anthropicUsage: null },
    { question: 'When does the museum close?', text: 'The museum closes at six in the evening.', anthropicUsage: { input_tokens: 0, output_tokens: 0 } },
  ]
  model.respond(request => turns.find(turn => request.lastUserText.includes(turn.question)) ?? { text: 'Museum hours' })
  await navigateToChat(window)
  let target: { spaceId: string; conversationId: string } | undefined
  for (const turn of turns) {
    const sent = await sendAcceptanceMessage(window, turn.question, { expectedTarget: target })
    target ??= sent
    await expect(window.locator('.message-assistant').last()).toContainText(turn.text)
    await waitForAcceptanceIdle(window, sent.conversationId)
  }
  expect(model.exchanges.map(({ request, completed, reply }) => [request.protocol, request.body.stream, completed, reply?.anthropicUsage]))
    .toEqual(turns.map(turn => ['anthropic', true, true, turn.anthropicUsage]))

  await navigateToSettings(window)
  await openUsageDashboard(window)
  const recent = window.getByRole('region', { name: 'Recent activity' })
  await recent.getByRole('button', { name: /2 turns/ }).click()
  const rows = recent.getByRole('button', { name: /Succeeded/ }).and(recent.locator('button:not([aria-expanded])'))
  await expect(rows).toHaveCount(2)
  await expect(rows.first()).toContainText(turns[1].question)
  await expect(rows.last()).toContainText(turns[0].question)
  const total = reportedTokens(window)
  await expect(total).toHaveText(/^[1-9][\d,]*$/)
  const count = await total.innerText()
  const estimate = total.locator('xpath=ancestor::dl').locator('dd').filter({ hasText: /^Including [1-9].* estimated$/ })
  await expect(estimate).toBeVisible()
  await expect(rows.last()).toContainText(await estimate.innerText())
  await expect(rows.first().getByTitle('0', { exact: true })).toBeVisible()
  await expect(rows.first()).not.toContainText('estimated')
  const dialog = window.getByRole('dialog').last()
  const summary = dialog.getByRole('region', { name: 'Activity summary' })
  const amount = summary.getByRole('heading', { name: 'Total tokens this turn' }).locator('..').locator('strong')
  await rows.last().click()
  await expect(amount).toHaveText(count)
  await expect(summary.getByText(`Including ${count} estimated`, { exact: true })).toBeVisible()
  await expect(usageFigure(summary, 'Output')).toHaveText(/^[1-9][\d,]*$/)
  await info.attach('estimated-reply', { body: await dialog.screenshot(), contentType: 'image/png' })
  await dialog.getByRole('button', { name: 'Close', exact: true }).click()
  await rows.first().click()
  await expect(amount).toHaveText('0')
  await expect(summary).not.toContainText('estimated')
})

test.describe('partially metered model calls', () => {
  test.use({ aiSource: async ({ model }, use) => {
    await use({ provider: 'openai', apiType: 'chat_completions', apiUrl: model.url, apiKey: 'local-scripted-endpoint', model: 'openai/gpt-fixture' })
  } })

  for (const viewport of ['desktop', 'mobile'] as const) for (const theme of ['dark', 'light'] as const) {
    test(`cache coverage across two requests at ${viewport} width in ${theme}`, acceptance('usage.dashboard.cache-coverage', { viewport, theme }), async ({ acceptanceApp, model, window }, info) => {
      const file = join(acceptanceApp.profile, '.halo/temp/artifacts/cache-receipt.txt')
      writeFileSync(file, 'Reservation confirmed.')
      model.respond(request => request.sequence === 1
        ? { tools: [modelTool(request, 'Read', { file_path: file }, 'read-receipt')],
          openAiUsage: { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 60 }, completion_tokens: 10, total_tokens: 110 } }
        : { text: 'The reservation is confirmed.', openAiUsage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 } })
      await navigateToChat(window)
      const sent = await sendAcceptanceMessage(window, 'Read the receipt and check my reservation.')
      await expect(window.locator('.message-assistant').last()).toContainText('The reservation is confirmed.')
      await waitForAcceptanceIdle(window, sent.conversationId)
      expect(model.exchanges.map(item => item.request.protocol)).toEqual(['openai', 'openai'])
      expect(model.exchanges[1].request.toolResults).toContainEqual(expect.objectContaining({ text: expect.stringContaining('Reservation confirmed.') }))
      const partial = 'Of which cache read (partially known)'
      async function checkBreakdown(region: Locator) {
        await expect(usageFigure(region, 'Input')).toHaveText('150')
        await expect(usageFigure(region, partial)).toHaveText('60')
        await expect(usageFigure(region, 'Output')).toHaveText('20')
      }
      const button = window.getByRole('button', { name: 'Usage for this reply', exact: true }).last()
      await button.press('Enter')
      await expectUsageTotal(replyUsageDetails(window), 170)
      await checkBreakdown(replyUsageDetails(window))
      await button.press('Escape')
      await navigateToSettings(window)
      await window.locator('#appearance').getByRole('button', { name: theme === 'dark' ? 'Dark' : 'Light', exact: true }).click()
      await expect(window.locator('html')).toHaveClass(theme === 'dark' ? /\btheme-dark\b/ : /\blight\b/)
      const cdp = await window.context().newCDPSession(window)
      try {
        await cdp.send('Emulation.setDeviceMetricsOverride', { width: viewport === 'desktop' ? 1280 : 390, height: 844, deviceScaleFactor: 1, mobile: false })
        await openUsageDashboard(window)
        await expect(reportedTokens(window)).toHaveText('170')
        await checkBreakdown(window.locator('body'))
        await info.attach(`cache-${viewport}-${theme}`, { body: await window.screenshot(), contentType: 'image/png' })
        await window.getByRole('region', { name: 'Recent activity' }).getByRole('button', { name: /Space chat.*Succeeded/ }).click()
        const summary = window.getByRole('region', { name: 'Activity summary' })
        await checkBreakdown(summary)
        await expect(summary.locator('strong').first()).toHaveText('170')
        await expect(summary).not.toContainText('Cache reads:')
        const request = window.getByRole('region', { name: 'Selected request' })
        const first = window.getByRole('button', { name: /^Request 1 ·/ })
        const second = window.getByRole('button', { name: /^Request 2 ·/ })
        await expect(first).toHaveAttribute('aria-expanded', 'false')
        await expect(request).toHaveCount(0)
        await first.press('Enter')
        await expect(first).toHaveAttribute('aria-expanded', 'true')
        await expect(usageFigure(request, 'Uncached input')).toHaveText('40')
        await expect(usageFigure(request, 'Cache read')).toHaveText('60')
        await expect(request).not.toContainText('partially known')
        await info.attach(`cache-detail-${viewport}-${theme}`, { body: await window.screenshot(), contentType: 'image/png' })
        await second.click()
        await expect(first).toHaveAttribute('aria-expanded', 'false')
        await expect(second).toHaveAttribute('aria-expanded', 'true')
        await expect(request).toHaveCount(1)
        await expect(usageFigure(request, 'Input (incl. cache)')).toHaveText('50')
        await expect(request).not.toContainText(/cache read/i)
        await second.press('Enter')
        await expect(request).toHaveCount(0)
        await expect(second).toBeFocused()
      } finally {
        await cdp.send('Emulation.clearDeviceMetricsOverride')
        await cdp.detach()
      }
    })
  }

  test('estimated output respects the reported reasoning subset', acceptance('usage.dashboard.reasoning-subset'), async ({ model, window }, info) => {
    model.respond(() => ({ text: 'OK', openAiUsage: { prompt_tokens: 10, completion_tokens_details: { reasoning_tokens: 200 } } }))
    await navigateToChat(window)
    const sent = await sendAcceptanceMessage(window, 'Confirm the reservation.')
    await expect(window.locator('.message-assistant').last()).toContainText('OK')
    await waitForAcceptanceIdle(window, sent.conversationId)
    const button = window.getByRole('button', { name: 'Usage for this reply', exact: true }).last()
    await button.press('Enter')
    const details = replyUsageDetails(window)
    await expectUsageTotal(details, 210)
    await expect(details).toContainText('Including 200 estimated')
    await expect(usageFigure(details, 'Output')).toHaveText('200')
    await expect(usageFigure(details, 'Of which reasoning')).toHaveText('200')
    await info.attach('reasoning-subset', { body: await details.screenshot(), contentType: 'image/png' })
    await button.press('Escape')
    await navigateToSettings(window)
    await openUsageDashboard(window)
    await expect(reportedTokens(window)).toHaveText('210')
    await expect(window.getByRole('region', { name: 'Recent activity' })).toContainText('Including 200 estimated')
    expect(model.exchanges.map(({ request }) => request.protocol)).toEqual(['openai'])
  })
})

test('unmetered refusal leaves usage unknown', acceptance('usage.dashboard.unmetered-refusal'), async ({ model, window }, info) => {
  const explanation = 'The service declined this request.'
  model.respond(() => ({ refusal: { category: 'policy', explanation }, anthropicUsage: null }))
  await navigateToChat(window)
  const sent = await sendAcceptanceMessage(window, 'Check admission for this date.')
  await expect(window.getByText(explanation, { exact: false }).first()).toBeVisible()
  const errors = await readAcceptanceErrors(window)
  expect(errors).toEqual([expect.objectContaining({ conversationId: sent.conversationId, error: expect.stringContaining(explanation) })])
  await waitForAcceptanceIdle(window, sent.conversationId, { expectedErrors: errors })
  await navigateToSettings(window)
  await openUsageDashboard(window)
  const row = window.getByRole('region', { name: 'Recent activity' }).getByRole('button', { name: /Space chat.*Failed/ })
  await row.click()
  const summary = window.getByRole('region', { name: 'Activity summary' })
  await expect(summary.getByRole('heading', { name: 'Total tokens this turn' }).locator('..').locator('strong')).toHaveText('—')
  await expect(summary).not.toContainText('estimated')
  await expect(reportedTokens(window)).toHaveText('—')
  await info.attach('unmetered-refusal', { body: await summary.screenshot(), contentType: 'image/png' })
  expect(model.exchanges.map(({ request }) => request.protocol)).toEqual(['anthropic'])
})

function seedUsage(profile: string, scenario: 'long' | 'participant' | 'surges', ...args: string[]) {
  const fixtures = fileURLToPath(new URL('../fixtures/', import.meta.url))
  const electronPath: string = createRequire(import.meta.url)('electron')
  const worker = join(fixtures, '.e2e-seed-tmp', `usage-${process.pid}.cjs`)
  buildSync({ entryPoints: [join(fixtures, 'seed-usage-worker.ts')], outfile: worker,
    bundle: true, platform: 'node', format: 'cjs', external: ['better-sqlite3'], logLevel: 'silent' })
  execFileSync(electronPath, [worker, profile, scenario, ...args], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } })
}

function surgeCalendar() {
  const now = new Date()
  // A Monday on January 1 has no completed day in any current period. Only the test window needs another zone.
  for (const timeZone of [undefined, 'Pacific/Kiritimati', 'Etc/GMT+12']) {
    const today = new Date(`${new Intl.DateTimeFormat('sv-SE', { timeZone }).format(now)}T12:00:00`)
    if (today.getDay() !== 1) return { today, timeZone, period: 'This week' }
    if (today.getDate() > 1) return { today, timeZone, period: 'This month' }
    if (today.getMonth() > 0) return { today, timeZone, period: 'This year' }
  }
  throw new Error('No completed calendar day available for usage statistics')
}

const surgeTest = test.extend<{ calendar: ReturnType<typeof surgeCalendar> }>({
  calendar: async ({}, use) => use(surgeCalendar()),
  prepareProfile: async ({ calendar }, use) => use(profile => seedUsage(profile, 'surges', String(calendar.today.getTime()))),
})

for (const viewport of ['desktop', 'mobile'] as const) for (const theme of ['dark', 'light'] as const) {
  surgeTest(`only comparable days trigger usage notices at ${viewport} width in ${theme}`, acceptance('usage.dashboard.surge-evidence', { viewport, theme }), async ({ window, calendar }, info) => {
    await navigateToSettings(window)
    await window.locator('#appearance').getByRole('button', { name: theme === 'dark' ? 'Dark' : 'Light', exact: true }).click()
    await expect(window.locator('html')).toHaveClass(theme === 'dark' ? /\btheme-dark\b/ : /\blight\b/)
    const cdp = await window.context().newCDPSession(window)
    try {
      if (calendar.timeZone) await cdp.send('Emulation.setTimezoneOverride', { timezoneId: calendar.timeZone })
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: viewport === 'desktop' ? 1280 : 390, height: 844, deviceScaleFactor: 1, mobile: false })
      await openUsageDashboard(window)
      await window.getByRole('button', { name: calendar.period, exact: true }).click()
      const sources = window.getByRole('table', { name: 'Source', exact: true })
      for (const name of ['Independent runs', 'Teams', 'Digital human chat', 'Space chat']) await expect(sources.getByText(name, { exact: true })).toBeVisible()
      const notices = window.getByRole('article').filter({ hasText: 'used notably more' })
      await expect(notices).toHaveCount(2)
      const zero = notices.filter({ hasText: 'Digital human chat' })
      await expect(zero).toContainText('30K tokens that day.')
      await expect(zero).toContainText('at or below 0.')
      await expect(zero).not.toContainText('estimat')
      const estimated = notices.filter({ hasText: 'Space chat' })
      await expect(estimated).toContainText('20K tokens that day.')
      await expect(estimated).toContainText('at or below 100.')
      await expect(estimated).toContainText('500 tokens that day were estimated.')
      await expect(estimated).toContainText('The comparison period includes estimates.')
      await estimated.evaluate(node => node.scrollIntoView({ block: 'center' }))
      await info.attach(`surges-${viewport}-${theme}`, { body: await window.screenshot(), contentType: 'image/png' })
      await estimated.getByRole('button', { name: "See that day's work" }).click()
      const dialog = window.getByRole('dialog').last()
      const activity = dialog.getByRole('listitem')
      await expect(activity).toHaveCount(1)
      await expect(activity).toContainText('20K tokens')
      await expect(activity.getByText('Including 500 estimated', { exact: true })).toBeVisible()
      await info.attach(`surge-day-${viewport}-${theme}`, { body: await window.screenshot(), contentType: 'image/png' })
      await activity.getByRole('button').click()
      const summary = dialog.getByRole('region', { name: 'Activity summary' })
      await expect(summary.getByText(/^Selected activity on /)).toContainText('20,000 tokens · Including 500 estimated')
      await info.attach(`surge-activity-${viewport}-${theme}`, { body: await window.screenshot(), contentType: 'image/png' })
    } finally {
      await cdp.send('Emulation.clearDeviceMetricsOverride')
      await cdp.detach()
    }
  })
}

test.describe('existing long activity', () => {
  test.use({ prepareProfile: async ({}, use) => use(profile => seedUsage(profile, 'long')) })
  test('the final request and the linked reply agree with the activity', acceptance('usage.dashboard.long-activity'), async ({ window }, info) => {
    await navigateToSettings(window)
    await openUsageDashboard(window)
    await window.getByRole('region', { name: 'Recent activity' }).getByRole('button', { name: /Space chat.*Succeeded/ }).click()
    const detail = window.getByRole('dialog').last()
    await expect(detail.getByText('110,100', { exact: true })).toHaveCount(2)
    await expect(detail).toContainText('1,102 sends')
    await detail.getByRole('button', { name: /Highest-usage call/ }).click()
    await expect(detail.getByRole('region', { name: 'Selected request' }).getByRole('heading', { name: /^Request [\d,]+$/ })).toBeVisible()
    await expect(detail.getByRole('button', { name: /^Request [\d,]+ ·/ })).toHaveCount(0)
    await detail.getByRole('button', { name: 'View all requests' }).click()
    const request = detail.getByRole('button', { name: 'Request 11 ·' })
    await request.click()
    await expect(request).toHaveAttribute('aria-expanded', 'true')
    await expect(request).toBeInViewport()
    const row = detail.getByRole('region', { name: 'Selected request' })
    await expect(row).toContainText('lookup · Library')
    await expect(row).toContainText('lookup · Archives')
    await info.attach('linked-tools', { body: await row.screenshot(), contentType: 'image/png' })
    const next = detail.getByRole('button', { name: 'Next page' })
    for (let page = 2; page <= 56; page++) {
      await next.click()
      await expect(detail.getByText(`Details · Page ${page}`, { exact: true })).toBeVisible()
      await expect(detail.getByRole('button', { name: `Request ${((page - 1) * 20 + 1).toLocaleString('en-US')} ·` })).toBeVisible()
    }
    await expect(next).toBeDisabled()
    await expect(detail.getByText('110,100', { exact: true })).toHaveCount(2)
    const reply = await window.evaluate(() => (window as unknown as { halo: HaloAPI }).halo.usageGetMessageUsage({ conversationId: 'fixture', messageIds: ['reply'] }))
    expect(reply.data?.reply).toMatchObject({ total: 110100, attempts: 1101, components: { input: { value: 110100 }, output: { value: 0 }, cacheRead: { value: 0 }, cacheCreation: { value: 0 } } })
    await info.attach('last-request', { body: await detail.screenshot(), contentType: 'image/png' })
  })
})

test.describe('temporary participant usage', () => {
  test.use({ prepareProfile: async ({}, use) => use(profile => seedUsage(profile, 'participant')) })
  for (const viewport of ['desktop', 'mobile'] as const) for (const theme of ['dark', 'light'] as const) {
    test(`inspect equal token counts for a guest at ${viewport} width in ${theme}`, acceptance('usage.dashboard.participant-detail', { viewport, theme }), async ({ window }, info) => {
      await navigateToSettings(window)
      await window.locator('#appearance').getByRole('button', { name: theme === 'dark' ? 'Dark' : 'Light', exact: true }).click()
      await expect(window.locator('html')).toHaveClass(theme === 'dark' ? /\btheme-dark\b/ : /\blight\b/)
      const cdp = await window.context().newCDPSession(window)
      try {
        await cdp.send('Emulation.setDeviceMetricsOverride', { width: viewport === 'desktop' ? 1280 : 390, height: 844, deviceScaleFactor: 1, mobile: false })
        await openUsageDashboard(window)
        const month = window.getByRole('button', { name: 'This month', exact: true })
        await month.click()
        const group = window.getByRole('group', { name: 'Group by', exact: true })
        await group.getByRole('button', { name: 'Teams', exact: true }).click()
        await window.getByRole('table', { name: 'Team', exact: true }).getByRole('button', { name: 'Research group' }).click()
        const people = window.getByRole('table', { name: 'Digital human', exact: true })
        await expect(people).toContainText('Other participant')
        await expect(reportedTokens(window)).toHaveText('300')
        const recent = window.getByRole('region', { name: 'Recent activity', exact: true })
        const task = recent.getByRole('button', { name: /4 activities/ })
        await expect(task).toHaveAttribute('aria-expanded', 'false')
        for (const text of ['Research group', '2 members', '300', '2 failed', 'Incomplete usage record']) await expect(task).toContainText(text)
        await expect(task).not.toContainText('Other participant')
        await task.press('Enter')
        const entries = recent.locator('li li button')
        await expect(entries).toHaveCount(4)
        for (const index of [0, 1]) await expect(entries.nth(index)).toHaveAccessibleName(/Other participant.*Failed.*— tokens.*No usage recorded.*Work: 1.0s/)
        const guest = entries.filter({ hasText: 'Guest researcher' })
        await expect(guest).toContainText('200')
        const other = entries.filter({ hasText: 'Other participant' }).filter({ hasText: 'Succeeded' })
        await expect(other).toContainText('100')
        expect(await recent.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
        await info.attach(`team-timeline-${viewport}-${theme}`, { body: await recent.screenshot(), contentType: 'image/png' })
        for (const [entry, member] of [[guest, 'Guest researcher'], [other, 'Other participant'], [entries.first(), 'Other participant']] as const) {
          await entry.click()
          const detail = window.getByRole('dialog').last()
          await expect(detail).toHaveAccessibleName(member)
          await window.keyboard.press('Escape')
          await expect(entry).toBeFocused()
        }
        const sort = recent.getByRole('combobox', { name: 'Sort activity by' })
        const status = recent.getByRole('combobox', { name: 'Status', exact: true })
        await sort.selectOption('tokens')
        await expect(recent.getByRole('listitem')).toHaveCount(4)
        await expect(recent.getByRole('listitem').first()).toContainText('Guest researcher')
        await status.selectOption('failed')
        await sort.selectOption('recent')
        await expect(recent.getByRole('button', { name: /Other participant.*Failed/ })).toHaveCount(2)
        await status.selectOption('all')
        await expect(task).toHaveAttribute('aria-expanded', 'false')
        await people.getByRole('button', { name: 'Guest researcher' }).click()
        await expect(reportedTokens(window)).toHaveText('200')
        await expect(people).not.toContainText('Other participant')
        await expect(month).toHaveAttribute('aria-pressed', 'true')
        await expect(window.getByRole('heading', { name: 'Research group usage · This device only' })).toBeVisible()
        await info.attach(`participant-${viewport}-${theme}`, { body: await window.screenshot(), contentType: 'image/png' })
        await group.getByRole('button', { name: 'Models', exact: true }).click()
        await window.getByRole('table', { name: 'Model', exact: true }).getByRole('button', { name: 'fixture-model' }).click()
        const dialog = window.getByRole('dialog').last()
        const calls = dialog.getByRole('listitem')
        await expect(calls.filter({ hasText: '100 tokens' })).toHaveCount(2)
        const estimated = calls.filter({ hasText: 'Including 100 estimated' })
        await expect(estimated).toHaveCount(1)
        await info.attach(`model-estimates-${viewport}-${theme}`, { body: await window.screenshot(), contentType: 'image/png' })
        await estimated.getByRole('button').click()
        await expect(dialog.getByText(/This call in the selected period:/)).toContainText('Including 100 estimated')
        const summary = dialog.getByRole('region', { name: 'Activity summary' })
        await expect(summary).toContainText('2 files')
        await expect(summary).toContainText('Line counts unknown')
        await info.attach(`selected-estimate-${viewport}-${theme}`, { body: await window.screenshot(), contentType: 'image/png' })
        await dialog.getByRole('button', { name: 'Close', exact: true }).click()
        await dialog.getByRole('button', { name: 'Close', exact: true }).click()
        await expect(reportedTokens(window)).toHaveText('200')
        await expect(window.getByRole('button', { name: /More filters.*2 selected/ })).toBeVisible()
        await window.getByRole('button', { name: 'Settings', exact: true }).first().click()
        await expect(window.locator('#usage')).toBeVisible()
      } finally {
        await cdp.send('Emulation.clearDeviceMetricsOverride')
        await cdp.detach()
      }
    })
  }
})

const deviceGroups = ['Sources', 'Work', 'Digital humans', 'Teams', 'Workspaces', 'Models', 'Tools & skills', 'Trend']
const teamGroups = ['Digital humans', 'Work', 'Sources', 'Models', 'Tools & skills', 'Trend']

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
  const indicator = window.locator('[data-message-id]').filter({ hasText: replies[1].text }).getByRole('button', { name: 'Usage for this reply' }).last()
  const popup = replyUsageDetails(window)
  // A completed reply can still be moving as the transcript follows the last tool card.
  await expect.poll(() => indicator.evaluate(async node => {
    const y = node.getBoundingClientRect().top
    for (let i = 0; i < 4; i++) await new Promise(requestAnimationFrame)
    return node.isConnected && node.getBoundingClientRect().top === y
  })).toBe(true)
  await indicator.hover()
  await expect(popup).toBeVisible()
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
  const thread = recent.getByRole('button', { name: /2 turns/ })
  await expect(thread).toHaveAttribute('aria-expanded', 'false')
  await expect(thread).toContainText(saved.title)
  await expect(thread).toContainText('360')
  await expect(thread).toBeEnabled()
  await thread.focus()
  await expect(thread).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(thread).toHaveAttribute('aria-expanded', 'true')
  const activities = recent.getByRole('button', { name: /Succeeded/ }).and(recent.locator('button:not([aria-expanded])'))
  await expect(activities).toHaveCount(2)
  await expect(activities.first()).toContainText(questions[1].slice(0, 45))
  await expect(activities.last()).toContainText(questions[0])
  await test.info().attach('recent-turns', { body: await recent.screenshot(), contentType: 'image/png' })
  const selected = activities.filter({ hasText: '240' })
  await selected.click()
  const detail = page.getByRole('dialog')
  await expect(detail).toHaveAccessibleName(saved.title)
  await expect(detail.getByRole('heading', { name: 'Total tokens this turn' })).toBeVisible()
  await expect(detail.getByRole('heading', { name: 'Turn duration' })).toBeVisible()
  await expect(detail.getByText('2 model calls', { exact: true })).toBeVisible()
  await expect(detail.getByRole('button', { name: 'Open original conversation' })).toBeVisible()
  const close = detail.getByRole('button', { name: 'Close', exact: true })
  await expect(close).toBeFocused()
  await close.press('Escape')
  await expect(detail).toHaveCount(0)
  await expect(selected).toBeFocused()
  await recent.getByRole('combobox', { name: 'Sort activity by' }).selectOption('tokens')
  await expect(thread).toHaveCount(0)
  await expect(activities).toHaveCount(2)
  await expect(activities.first()).toContainText('240')
  await expect(activities.first()).toContainText(saved.title)
  await recent.getByRole('combobox', { name: 'Status', exact: true }).selectOption('succeeded')
  await recent.getByRole('combobox', { name: 'Sort activity by' }).selectOption('recent')
  await expect(activities.first()).toBeEnabled()
  await expect(activities).toHaveCount(2)
  await expect(thread).toHaveCount(0)
  await recent.getByRole('combobox', { name: 'Status', exact: true }).selectOption('all')
  await expect(thread).toBeVisible()
  const group = page.getByRole('group', { name: 'Group by' })
  await group.getByRole('button', { name: 'Work', exact: true }).click()
  const work = page.getByRole('region', { name: 'Usage by work', exact: true })
  const item = work.getByRole('button').filter({ hasText: '2 activities' })
  await expect(item).toContainText(saved.title)
  await expect(item).toContainText('360')
  await item.click()
  await expect(work.getByRole('button', { name: /Space chat.*Succeeded/ })).toHaveCount(2)
  await test.info().attach('conversation-turns', { body: await work.screenshot(), contentType: 'image/png' })
  await work.getByRole('button', { name: /Space chat.*Succeeded/ }).filter({ hasText: '240' }).click()
  await expect(detail).toHaveAccessibleName(saved.title)
  await detail.getByRole('button', { name: 'Close', exact: true }).press('Escape')
  await group.getByRole('button', { name: 'Trend' }).click()
  const peak = page.getByRole('button', { name: /· 360$/ })
  await peak.click()
  await expect(peak).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByRole('heading', { name: /· 360 tokens$/ })).toHaveCount(1)
  await expect(page.getByRole('region', { name: /^Recent activity · / })).toBeVisible()
  await expect(item).toContainText(saved.title)
  await test.info().attach('trend-work', { body: await page.screenshot(), contentType: 'image/png' })
  await group.getByRole('button', { name: 'Tools & skills' }).click()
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
  await expect(record).toContainText(saved.title)
  await record.press('Enter')
  const selectedTool = page.getByRole('region', { name: 'Selected tool call' })
  await expect(selectedTool.getByRole('heading', { name: 'Read files', exact: true })).toBeInViewport()
  await expect(selectedTool).toContainText('Results can contribute to later requests, not this one.')
  await expect(page.getByRole('dialog').getByText('2 model calls', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'View all requests' })).toBeVisible()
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
    const activityCount = window.locator('dt').filter({ hasText: /^Started in period$/ }).locator('..').locator('dd').first()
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
    const detail = window.getByRole('dialog')
    await expect(detail.getByRole('heading', { name: 'Total tokens this run' })).toBeVisible()
    await expect(detail.getByRole('heading', { name: 'Run duration' })).toBeVisible()
    await detail.getByRole('button', { name: 'Open run details' }).click()
    await expect(window.getByPlaceholder('Reply to continue this run...', { exact: true })).toBeVisible()
    await expect(window.locator('.message-assistant [data-message-content]').filter({ hasText: marker })).toBeVisible()
    await window.getByRole('button', { name: /Tokens used by this run: 240/ }).click()
    await expect(detail.getByRole('heading', { name: 'Total tokens this run' })).toBeVisible()
    await expect(detail.getByRole('button', { name: 'Open run details' })).toHaveCount(0)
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
      await navigateToSettings(window)
      const composition = window.getByRole('switch', { name: 'Record input composition' })
      await expect(composition).toHaveAttribute('aria-checked', 'true')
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

      const listSize = 24
      if (viewport === 'mobile') {
        for (let i = 1; i <= listSize; i++) {
          const opened = await window.evaluate(input => (window as unknown as { halo: HaloAPI }).halo.teamOpenConversation(input), {
            teamId: task.team.id, memberAppId: appId, title: `Layout review ${i}`,
          })
          expect(opened.success, opened.error).toBe(true)
        }
      }
      await openTeamCard(window, task.team.name)
      const cdp = await window.context().newCDPSession(window)
      try {
        await cdp.send('Emulation.setDeviceMetricsOverride', { width, height: 844, deviceScaleFactor: 1, mobile: false })
        const entry = window.getByRole('button', { name: 'Usage', exact: true })
        await expect(entry).toHaveText(viewport === 'mobile' ? '' : 'Usage')
        await expect(entry).toBeInViewport()
        await info.attach(`team-entry-${viewport}-${theme}`, { body: await window.screenshot(), contentType: 'image/png' })
        if (viewport === 'mobile') {
          const search = window.getByRole('searchbox', { name: 'Search tasks', exact: true })
          await search.fill('Layout review')
          const list = window.getByRole('main').filter({ has: search }).last()
          const rows = list.getByText(/^Layout review \d+$/)
          await expect(rows).toHaveCount(listSize)
          await rows.last().scrollIntoViewIfNeeded()
          await expect(list.getByRole('heading', { name: task.team.name, level: 1, exact: true })).not.toBeInViewport()
          await expect(list.getByRole('button', { name: 'View team members', exact: true }).first()).toBeInViewport({ ratio: 1 })
          await expect(entry).toHaveCount(1)
          await expect(entry).toBeInViewport({ ratio: 1 })
          await expect(list.getByRole('button', { name: 'Team settings', exact: true })).toBeInViewport({ ratio: 1 })
          await info.attach(`team-entry-scrolled-${viewport}-${theme}`, { body: await window.screenshot(), contentType: 'image/png' })
        }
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
        await expect(activity.getByText(task.label, { exact: true })).toBeVisible()
        await expect(activity).toContainText(teamMember)
        await expect(activity).not.toContainText(/Task [a-f0-9]{8}/)
        await info.attach('recent-activity', { body: await activity.screenshot(), contentType: 'image/png' })
        await activity.press('Enter')
        const detail = window.getByRole('dialog')
        await expect(detail).toHaveAccessibleName(task.label)
        await expect(detail).toContainText(`${task.team.name} · ${teamMember}`)
        const close = detail.getByRole('button', { name: 'Close', exact: true })
        await expect(close).toBeFocused()
        await expect(detail.getByRole('heading', { name: 'Total tokens this turn' })).toBeVisible()
        await expect(detail.getByRole('heading', { name: 'Turn duration' })).toBeVisible()
        await expect(detail.getByRole('heading', { name: '1 model call' })).toBeVisible()
        await expect(detail.getByRole('heading', { name: 'Input composition', exact: true })).toBeVisible()
        await expect(detail.getByRole('button', { name: /^Request 1 ·/ })).toHaveCount(0)
        const bounds = await detail.evaluate(node => {
          const { x, y, right, bottom } = node.getBoundingClientRect()
          return { inside: x >= 0 && y >= 0 && right <= globalThis.innerWidth + 1 && bottom <= globalThis.innerHeight + 1, atBottom: Math.abs(bottom - globalThis.innerHeight) <= 1, overflows: node.scrollWidth > node.clientWidth }
        })
        expect(bounds).toEqual({ inside: true, atBottom: viewport === 'mobile', overflows: false })
        await info.attach('usage-activity-detail', { body: await window.screenshot(), contentType: 'image/png' })
        await expect(detail.getByText('Uncached input', { exact: true }).first()).toBeVisible()
        const duration = detail.getByRole('button', { name: 'Duration breakdown' })
        if (viewport === 'mobile' && await duration.isVisible()) {
          await duration.press('Enter')
          await expect(duration).toHaveAttribute('aria-expanded', 'true')
        }
        const moreCategories = detail.getByRole('button', { name: /^Show .* more categor/ })
        await moreCategories.press('Enter')
        await expect(detail.getByText('Protocol overhead', { exact: true })).toBeVisible()
        expect(await detail.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true)
        await info.attach('usage-expanded-input', { body: await window.screenshot(), contentType: 'image/png' })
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
  const inScope = page.getByRole('region', { name: 'Recent activity' })
  const thread = inScope.getByRole('button', { name: /2 turns/ })
  await expect(thread).toContainText(person.spec.name)
  await expect(thread).toContainText('360')
  await thread.click()
  await expect(inScope.getByRole('list').getByRole('list').getByRole('button', { name: /Succeeded/ })).toHaveCount(2)
  await expect(inScope.getByRole('button').filter({ hasText: questions[0] })).toContainText('120')
  await expect(inScope.getByRole('button').filter({ hasText: questions[1].slice(0, 45) })).toContainText('240')
  await page.getByRole('button', { name: 'View in full statistics' }).click()
  await expect(page.getByRole('heading', { name: 'AI usage on this device', exact: true, level: 1 })).toBeVisible()
  await expect(reportedTokens(page)).toHaveText('360')
  await expect(thread).toContainText(person.spec.name)
  await expect(thread).toContainText('360')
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
  await thread.click()
  await expect(inScope).toContainText(questions[0])
  const input = { appId: person.id, spaceId: first.spaceId, conversationId: first.conversationId }
  const cleared = await page.evaluate(input => (window as unknown as { halo: HaloAPI }).halo.appChatClear(input), input)
  expect(cleared.success).toBe(true)
  await expect(inScope).not.toContainText(questions[0])
  await expect(thread).toHaveAttribute('aria-expanded', 'true')
  await expect(thread).not.toContainText('deleted conversation')
  const removed = await page.evaluate(input => (window as unknown as { halo: HaloAPI }).halo.appSessionDelete(input), input)
  expect(removed.success).toBe(true)
  await expect(thread).toContainText('deleted conversation')
  await expect(thread).toContainText('360')
  await expect(reportedTokens(page)).toHaveText('480')
  const reopened = await acceptanceApp.restart()
  await navigateToSettings(reopened)
  await openUsageDashboard(reopened)
  const retained = reopened.getByRole('region', { name: 'Recent activity' }).getByRole('button', { name: /deleted conversation.*2 turns/ })
  await expect(retained).toContainText('360')
  await expect(reportedTokens(reopened)).toHaveText('480')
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
  await window.getByRole('button', { name: 'New', exact: true }).first().click()
  const independent = await sendAcceptanceMessage(window, 'Record work outside both teams.')
  await expect(window.locator('.message-assistant').last()).toContainText('No test work requested.')
  await waitForAcceptanceIdle(window, independent.conversationId)

  const desktop = await window.context().newCDPSession(window)
  await desktop.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
  const panel = await openUsageTaskDetails(window, primary)
  await expect(window.getByRole('separator', { name: 'Resize details panel' })).toBeVisible()
  await window.getByTitle('More', { exact: true }).click()
  const openUsage = window.getByRole('button', { name: 'Usage', exact: true })
  await openUsage.click()
  await expectUsageScope(window, `${primary.team.name} usage · This device only`, teamGroups)
  const memberRow = window.getByRole('table', { name: 'Digital human', exact: true }).getByRole('row').filter({ hasText: teamMember })
  await expect(memberRow.getByRole('cell').first()).toHaveText('120', { useInnerText: true })
  await expect(reportedTokens(window)).toHaveText('120')
  const activities = window.getByRole('region', { name: 'Recent activity', exact: true }).getByRole('listitem')
  await expect(activities).toHaveCount(1)
  await expect(activities).toContainText(primary.team.name)
  const group = window.getByRole('group', { name: 'Group by', exact: true })
  await group.getByRole('button', { name: 'Work', exact: true }).click()
  const work = window.getByRole('region', { name: 'Usage by work', exact: true })
  await expect(work.getByRole('button')).toHaveCount(1)
  await expect(work.getByRole('button')).toContainText(primary.label)
  await expect(work.getByRole('button')).toContainText('120')
  await expect(work).not.toContainText(control.label)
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
  await desktop.send('Emulation.clearDeviceMetricsOverride')
  await desktop.detach()

  await navigateToSettings(window)
  await openUsageDashboard(window)
  await expectUsageScope(window, 'AI usage on this device', deviceGroups)
  await group.getByRole('button', { name: 'Teams', exact: true }).click()
  await window.getByRole('table', { name: 'Team', exact: true }).getByRole('button', { name: control.team.name, exact: true }).click()
  await expectUsageScope(window, `${control.team.name} usage · This device only`, teamGroups)
  await expect(memberRow.getByRole('cell').first()).toHaveText('120', { useInnerText: true })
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

test('a member keeps the selected team and month when tracing an input source', acceptance('usage.dashboard.input-composition'),
  async ({ acceptanceApp, model, window }, info) => {
    await navigateToChat(window)
    const member = await installTeammate(window, teamSpace, teamMember, 'Verify the local test receipt.')
    const primary = await createUsageTeamTask(window, 'Receipt reviewers', 'Verify a local result', member)
    const other = await createUsageTeamTask(window, 'Other reviewers', 'Unrelated work', member)
    const file = join(acceptanceApp.profile, '.halo/temp/artifacts/composition-receipt.txt')
    const marker = 'Only the test provider should see this receipt content.'
    writeFileSync(file, marker)
    model.respond(request => {
      if (request.lastUserText.includes('Other group')) return { text: 'Other review complete.' }
      if (request.toolResults.some(item => item.id === 'verify-second')) return { text: 'Both reads verified.' }
      const first = request.toolResults.find(item => item.id === 'verify-first')
      if (first && !first.error && first.text.includes(marker)) return { tools: [modelTool(request, 'Read', { file_path: file }, 'verify-second')] }
      return { tools: [modelTool(request, 'Read', { file_path: file }, 'verify-first')] }
    })
    await navigateToSettings(window)
    const toggle = window.getByRole('switch', { name: 'Record input composition' })
    await expect(toggle).toHaveAttribute('aria-checked', 'true')
    await toggle.click()
    await expect(toggle).toHaveAttribute('aria-checked', 'false')
    await openUsageTeamTask(window, other)
    await sendUsageTeamTurn(window, other, 'Other group check.', 'Other review complete.')
    await navigateToSettings(window)
    await expect(toggle).toHaveAttribute('aria-checked', 'false')
    await toggle.click()
    await expect(toggle).toHaveAttribute('aria-checked', 'true')
    await openUsageTeamTask(window, primary)
    await sendUsageTeamTurn(window, primary, 'Read the test receipt twice.', 'Both reads verified.')
    await openTeamCard(window, primary.team.name)
    await window.getByRole('button', { name: 'Usage', exact: true }).click()
    await expectUsageScope(window, `${primary.team.name} usage · This device only`, teamGroups)
    const month = window.getByRole('button', { name: 'This month', exact: true })
    await month.click()
    await window.getByRole('combobox', { name: 'Workspace', exact: true }).selectOption(teamSpace)
    await window.getByRole('button', { name: /^More filters/ }).click()
    await window.getByRole('group', { name: 'Models', exact: true }).getByRole('checkbox', { name: /claude-sonnet-4-5/ }).check()
    await window.getByRole('button', { name: 'Done', exact: true }).click()
    const memberRow = window.getByRole('table', { name: 'Digital human', exact: true }).getByRole('row').filter({ hasText: teamMember })
    await expect(memberRow.getByRole('cell').first()).toHaveText('360', { useInnerText: true })
    await memberRow.getByRole('button').click()
    await expect(month).toHaveAttribute('aria-pressed', 'true')
    await expect(window.getByText(/This device only.*Receipt reviewers/)).toBeVisible()
    await expect(window.locator('dt').filter({ hasText: /^Tokens · claude-sonnet-4-5$/ })).toBeVisible()
    await expect(window.getByText('Work time across matching activities', { exact: true })).toBeVisible()
    const activities = window.getByRole('region', { name: 'Recent activity', exact: true }).getByRole('listitem')
    await expect(activities).toHaveCount(1)
    await expect(activities).toContainText(primary.label)
    await expect(activities).not.toContainText(other.label)
    await activities.getByRole('button').click()
    const dialog = window.getByRole('dialog').last()
    await expect(dialog).toHaveAccessibleName(primary.label)
    const selectedRequest = dialog.getByRole('region', { name: 'Selected request' })
    const first = dialog.getByRole('button', { name: /^Request 1 ·/ })
    await expect(first).toHaveAttribute('aria-expanded', 'false')
    await first.click()
    await expect(selectedRequest.getByRole('heading', { name: 'Input composition', exact: true })).toBeVisible()
    const third = dialog.getByRole('button', { name: /^Request 3 ·/ })
    await third.click()
    await expect(first).toHaveAttribute('aria-expanded', 'false')
    await expect(third).toHaveAttribute('aria-expanded', 'true')
    await expect(selectedRequest).toHaveCount(1)
    await expect(third.locator('..').getByRole('heading', { name: 'Input composition', exact: true })).toBeVisible()
    await expect(selectedRequest).toContainText('Local estimate')
    await selectedRequest.getByRole('button', { name: /^Show .* more categor/ }).click()
    const results = selectedRequest.getByRole('button', { name: /Tool results/ })
    await expect(results).toHaveAttribute('aria-expanded', 'false')
    await results.click()
    const table = selectedRequest.locator(`[id="${await results.getAttribute('aria-controls')}"] table`)
    await expect(table.getByRole('columnheader', { name: 'Repeated input' })).toBeAttached()
    await expect(table.getByRole('row').filter({ hasText: 'Read' }).getByRole('cell').nth(1)).toHaveText(/^[1-9]/)
    await expect(dialog).not.toContainText(marker)
    await window.keyboard.press('Escape')
    await window.getByRole('button', { name: 'Input sources', exact: true }).click()
    const source = window.getByRole('table', { name: 'Input sources' }).getByRole('row').filter({ hasText: 'Tool results' }).filter({ hasText: 'Read' })
    await expect(source).toHaveCount(1)
    await expect(source.getByRole('cell').nth(2)).toHaveText(/^[1-9]/)
    await source.getByRole('button').click()
    const consuming = dialog.getByRole('listitem').getByRole('button')
    await expect(consuming).toHaveCount(2)
    const amount = await consuming.first().getByText(/^≈ [\d,]+ tokens$/).innerText()
    await consuming.first().click()
    const selectedSource = selectedRequest.getByRole('region', { name: 'Selected input source' })
    await expect(selectedSource).toContainText('Read')
    await expect(selectedSource).toContainText(amount)
    await expect(selectedSource).toContainText('Tool results')
    await expect(selectedSource).toBeInViewport()
    await expect(selectedRequest.getByRole('heading', { name: /^Request [23]$/ })).toBeVisible()
    await info.attach('focused-source', { body: await dialog.screenshot(), contentType: 'image/png' })
    await expect(selectedRequest.locator('tr[aria-current="true"]')).toContainText('Read')
    await expect(selectedRequest.getByRole('heading', { name: 'Input composition', exact: true })).toBeVisible()
    await expect(selectedRequest.getByRole('button', { name: /Tool results/ })).toHaveAttribute('aria-expanded', 'true')
    await selectedRequest.getByRole('button', { name: /Request and send details/ }).click()
    await expect(selectedRequest).toContainText('First response')
    await expect(selectedRequest).toContainText('Estimated locally. Not added to the total.')
    await expect(dialog).not.toContainText('Retried')
    await info.attach('consuming-request', { body: await dialog.screenshot(), contentType: 'image/png' })
    await window.keyboard.press('Escape')
    await window.keyboard.press('Escape')
    await expect(source.getByRole('button')).toBeFocused()
    await window.getByRole('button', { name: 'View in full statistics' }).click()
    await expect(month).toHaveAttribute('aria-pressed', 'true')
    await expect(reportedTokens(window)).toHaveText('360')
    const path = join(acceptanceApp.profile, 'source-export.csv')
    await saveDesktopCsv(acceptanceApp.app, window, path)
    const csv = readFileSync(path, 'utf8')
    expect(csv).toContain('input_category,')
    expect(csv).toContain('input_source,')
    for (const value of [marker, file, primary.epochId, other.team.name]) expect(csv).not.toContain(value)
    const previous = await window.evaluate(teamId => (window as unknown as { halo: HaloAPI }).halo.usageGetInputSources({
      teamIds: [teamId], period: 'month', offset: 0, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    }), other.team.id)
    expect(previous.data).toMatchObject({ covered: 0, missing: 1, rows: [] })
    await window.getByRole('banner').getByRole('button', { name: primary.team.name, exact: true }).click()
    await navigateToSettings(window)
    await toggle.click()
    await expect(toggle).toHaveAttribute('aria-checked', 'false')
    const reopened = await acceptanceApp.restart()
    await navigateToSettings(reopened)
    await expect(reopened.getByRole('switch', { name: 'Record input composition' })).toHaveAttribute('aria-checked', 'false')
    const retained = await reopened.evaluate(async ([recorded, unrecorded]) => {
      const api = (window as unknown as { halo: HaloAPI }).halo
      const scope = { period: 'month' as const, offset: 0, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone }
      const sources = await api.usageGetInputSources({ ...scope, teamIds: [recorded] })
      const usage = await api.usageGetSummary({ ...scope, teamIds: [unrecorded] })
      return { covered: sources.data?.covered, total: usage.data?.tokens.total }
    }, [primary.team.id, other.team.id])
    expect(retained).toEqual({ covered: 3, total: 120 })
  })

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
    await expect(row.getByRole('button', { name: 'Usage for this reply' })).toHaveText('Context 300')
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
      await expect(button).toHaveText('Context 14K')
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
      const cacheLabel = 'Cache read (partially known)'
      await expect(details.locator('dt')).toHaveText(['Total', 'Uncached input', cacheLabel, 'Cache write', 'Output'])
      for (const [label, value] of [['Uncached input', '52,000'], [cacheLabel, '5,000'], ['Cache write', '1,000'], ['Output', '40']]) {
        await expect(usageFigure(details, label)).toHaveText(value)
      }
      await expect(details.getByRole('heading')).toHaveText(['Context usage', 'Usage this turn'])
      await expect(details.getByText('7%', { exact: true })).toBeVisible()
      await expect(details.getByText('14K / 200K', { exact: true })).toBeVisible()
      await expect(details).toContainText('Last recorded input (incl. cache)')
      await expect(details.getByText('Incomplete usage record', { exact: true })).toBeVisible()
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
    await expect(button).toHaveText(history === 'recorded' ? 'Context 100' : 'Context —')
    await expect(button.locator('circle[stroke-dasharray]')).toHaveCount(history === 'recorded' ? 1 : 0)
    await button.press('Enter')
    const details = replyUsageDetails(page)
    await expectUsageTotal(details, 120)
    await expect(details.getByText('1 model call', { exact: true })).toBeVisible()
    if (history === 'recorded') {
      await expect(details.getByText('100 / 1.0K', { exact: true })).toBeVisible()
      await expect(details.getByText('10%', { exact: true })).toBeVisible()
    } else {
      await expect(details.getByText('Context not recorded for this reply', { exact: true })).toBeVisible()
      await expect(details.getByRole('heading', { name: 'Context usage', exact: true })).toHaveCount(0)
      await expect(details.getByText(/\d+%/)).toHaveCount(0)
    }
    expect(model.exchanges).toHaveLength(1)
  })
}

const exportWorkspace = 'Usage export, "selected"'
const controlWorkspace = 'Usage export control'
const exportModel = 'claude-sonnet-4-5'
const exportColumns = ['recordType', 'localTime', 'source', 'digitalHuman', 'team', 'workspace', 'model', 'status', 'totalTokens', 'estimatedTokens', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'durationSec', 'retryReason', 'toolOrSkill', 'result',
  'utcTime', 'offsetMinutes', 'requestRef', 'attempt', 'dispatch', 'basis', 'estimatorVersion', 'coverage', 'category', 'sourceRef',
  'producedEstimate', 'inputEstimate', 'repeatedEstimate', 'firstEstimate', 'unknownEstimate', 'activityRef']

async function recordExportUsage(page: Page, model: AcceptanceModel) {
  await navigateToChat(page)
  const selected = await seedManagedSpace(page, exportWorkspace)
  const control = await seedManagedSpace(page, controlWorkspace)
  const fixtures = [selected, control].map((space, index) => ({
    space, question: `Private CSV prompt marker ${index}`, answer: `Private CSV answer marker ${index}`,
  }))
  model.respond(request => ({ text: fixtures.find(fixture => request.lastUserText.includes(fixture.question))?.answer ?? 'Unrelated scripted response' }))
  const privateValues: string[] = []
  let conversationId = ''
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
    if (space.id === selected.id) conversationId = saved.id
    privateValues.push(question, answer, space.id, saved.id, ...saved.messages.map(message => message.id))
  }
  expect(model.exchanges.map(exchange => exchange.request.protocol)).toEqual(['anthropic', 'anthropic'])
  return { scopeId: selected.id, conversationId, privateValues }
}

async function selectExportScope(page: Page, remote = false) {
  await navigateToSettings(page)
  await openUsageDashboard(page, remote)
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
  const [activity, call, ...breakdown] = rows
  expect(activity).toMatchObject({ ...scoped, recordType: 'activity', status: 'succeeded' })
  expect(call).toMatchObject({ ...scoped, recordType: 'model_call', requestRef: 'R1', model: exportModel, totalTokens: '120', estimatedTokens: '0', inputTokens: '100', outputTokens: '20' })
  expect(new Set(breakdown.map(row => row.recordType))).toEqual(new Set(['input_category', 'input_source']))
  for (const row of breakdown) {
    expect(row).toMatchObject({ ...scoped, requestRef: call.requestRef, model: exportModel, totalTokens: '', estimatedTokens: '', inputTokens: '', outputTokens: '' })
    expect(row.inputEstimate).toMatch(/^\d+$/)
    if (row.recordType === 'input_source') expect(row.sourceRef).toMatch(/^S\d+$/)
  }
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
  const imported = await seedManagedPerson(window, 'Imported label marker')
  const renamed = await window.evaluate(input => (globalThis as unknown as { halo: HaloAPI }).halo.appUpdateSpec(input), {
    appId: imported.id, specPatch: { name: 'Usage CSV, "Reporter"' },
  })
  expect(renamed.success).toBe(true)
  const selected = await readManagedPerson(window, imported.id)
  expect(selected.spec.name).toBe('Usage CSV, "Reporter"')
  const control = await seedManagedPerson(window, 'Usage CSV control')
  const fixtures = [selected, control].map((person, index) => ({ person, question: `Private CSV prompt marker ${index}`, answer: `Private CSV answer marker ${index}` }))
  model.respond(request => ({ text: fixtures.find(fixture => request.lastUserText.includes(fixture.question))?.answer ?? 'Unrelated scripted response' }))
  const privateValues = [acceptanceApp.profile, imported.spec.name]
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
  const { scopeId, conversationId, privateValues } = await recordExportUsage(window, model)
  await remote.login()
  await selectExportScope(remote.page, true)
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
  const recent = remote.page.getByRole('region', { name: 'Recent activity', exact: true })
  await expect(recent).toContainText('Private CSV prompt marker 0')
  const deletion = await window.evaluate(({ scopeId, conversationId }) =>
    (window as unknown as { halo: HaloAPI }).halo.deleteConversation(scopeId, conversationId), { scopeId, conversationId })
  expect(deletion).toMatchObject({ success: true, data: true })
  await expect(recent.getByRole('button', { name: /deleted conversation.*120 tokens/i })).toBeVisible()
  await expect(recent).not.toContainText('Private CSV prompt marker')
  await expect(reportedTokens(remote.page)).toHaveText('120')
  await recent.getByRole('combobox', { name: 'Sort activity by' }).selectOption('tokens')
  await expect(recent.getByRole('button', { name: /deleted conversation.*120 tokens/i })).toBeEnabled()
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
    const management = card.getByRole('button', { name: /^Usage records/ })
    await expect(management).toHaveAttribute('aria-expanded', 'false')
    await expect(action).toHaveCount(0)
    await management.press('Enter')
    await expect(card).toContainText('At 3 GiB of usage data, Halo removes the oldest records first.')
    await action.click()
    const prompt = window.getByRole('alertdialog', { name: 'Clear all usage records?' })
    await expect(prompt).toBeVisible()
    await expect(prompt).toContainText('Recording since')
    await expect(prompt).toContainText('It does not delete conversations')
    await expect(prompt).toContainText('Saved summaries may still appear.')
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
