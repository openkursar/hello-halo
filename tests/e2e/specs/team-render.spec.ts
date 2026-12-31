/**
 * Production checklist §2 — UI & interaction (render layer), automatable subset.
 *
 * §2 is otherwise a manual-testing blind spot (pixel-level animation, perceived
 * flicker, long observation cannot be asserted headlessly); this spec covers
 * the sub-checks a real renderer CAN verify headlessly (see
 * tests/decentralized/CHECKLIST-COVERAGE.md §2). Items 2.2, 2.6, 2.7 remain
 * manual — recorded as such in the checklist results, not silently skipped.
 */

import { test, expect } from '../fixtures/electron'
import { buildTeamSessionKey } from '../../../src/shared/apps/im-keys'
import { navigateToApps, setTheme } from '../fixtures/helpers'
import type { ElectronApplication, Locator, Page } from '@playwright/test'
import { openHomepageTeamGroup, openTaskConversation, openTeamWorkbench, selectTaskMember, taskMemberRail } from '../fixtures/team-workbench'

test.use({
  appStoreRegistries: [['official', 'mcp-official', 'smithery', 'claude-skills', 'skillhub'].map(id => ({
    id, name: id, url: `https://example.invalid/${id}`, enabled: false,
  })), { scope: 'test' }],
})

/** Navigate to the Teams tab inside the Studio/Apps page. */
async function navigateToTeams(window: Page) {
  await navigateToApps(window)
  await window.getByRole('button', { name: /^Teams\b|^团队/ }).click()
  // Empty state or team list — either proves the view mounted
  // (actual copy from TeamList.tsx).
  await window.waitForSelector(
    'text=/New team|Join a team|新建团队|加入团队/i',
    { timeout: 10000 }
  )
}

test.describe('Team render — §2 automatable subset', () => {
  test.setTimeout(60000)

  test('deferred legacy repair preserves a clear way back to the original conversation', async ({ electronApp, window }) => {
    await openTeamWorkbench(electronApp, window, { legacyRecovery: { ownedHere: true, ownerName: null, repairDeferred: true } })
    const notice = window.getByRole('status').filter({ hasText: 'This team is still working in its original conversation.' })
    await expect(notice).toBeVisible()
    await expect(notice.getByRole('button', { name: 'Retry', exact: true })).toBeEnabled()
    await expect(notice.getByRole('button', { name: 'Return to conversation', exact: true })).toBeEnabled()
    await expect(window.getByRole('button', { name: 'New task', exact: true })).toHaveCount(0)
    await window.setViewportSize({ width: 375, height: 812 })
    await expect(notice).toBeInViewport()
    expect(await window.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true)
    await window.screenshot({ path: 'tests/e2e/results/team-repair-deferred-mobile.png' })
  })

  test('legacy recovery identifies the teammate and does not ask the current user to update', async ({ electronApp, window }) => {
    await openTeamWorkbench(electronApp, window, { legacyRecovery: { ownedHere: false, ownerName: '张三' } })
    await window.evaluate(() => localStorage.setItem('halo-locale', 'zh-CN'))
    await window.reload()
    await window.getByRole('button', { name: '数字人', exact: true }).first().click()
    await window.getByRole('button', { name: /^Teams\b|^团队/ }).click()
    await window.getByRole('button', { name: /Workbench review/ }).click()
    await expect(window.getByText(/请张三将客户端更新到新版/)).toBeVisible()
    await expect(window.getByText(/你这边无需升级/)).toBeVisible()
    await expect(window.getByRole('button', { name: /^(New task|新建任务)$/ })).toHaveCount(0)
    await window.setViewportSize({ width: 375, height: 812 })
    expect(await window.evaluate(() => document.documentElement.scrollWidth <= globalThis.innerWidth + 1)).toBe(true)
    await window.screenshot({ path: 'tests/e2e/results/team-legacy-owner-notice-mobile.png' })
  })

  test('2.1 (proxy): Teams view renders with zero console/page errors over an observation window', async ({ window }) => {
    const consoleErrors: string[] = []
    const pageErrors: string[] = []
    window.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text())
    })
    window.on('pageerror', (err) => pageErrors.push(err.message))

    await navigateToTeams(window)

    // Observation window (scaled: the checklist's literal "10 minutes of
    // watching" is a manual pass; this catches immediate render loops).
    await window.waitForTimeout(15000)

    // The view must still be interactive (not white-screened): the tab bar exists.
    const alive = await window.getByRole('button', { name: /^Teams\b|^团队/ }).count()
    expect(alive).toBeTruthy()

    const updateDepthErrors = [...consoleErrors, ...pageErrors].filter((e) =>
      /Maximum update depth|Too many re-renders/i.test(e)
    )
    expect(updateDepthErrors, `render-loop errors: ${updateDepthErrors.join('\n')}`).toHaveLength(0)
    // Filter benign noise (favicon, devtools, network to model endpoints absent in test env)
    const hardErrors = consoleErrors.filter((e) =>
      !/favicon|net::|ERR_INTERNET|Failed to load resource/i.test(e)
    )
    expect(hardErrors, `console errors: ${hardErrors.join('\n')}`).toHaveLength(0)

    await window.screenshot({ path: 'tests/e2e/results/team-render-teams-view.png' })
  })

  test('2.3: no horizontal overflow at mobile width (<640px)', async ({ window }) => {
    await navigateToTeams(window)
    await window.setViewportSize({ width: 375, height: 812 })
    await window.waitForTimeout(1000)

    const overflow = await window.evaluate(() => {
      const el = document.documentElement
      return {
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
        bodyScrollWidth: document.body.scrollWidth,
        bodyClientWidth: document.body.clientWidth,
      }
    })
    expect(
      overflow.scrollWidth,
      `horizontal overflow at 375px: ${JSON.stringify(overflow)}`
    ).toBeLessThanOrEqual(overflow.clientWidth + 1)

    await window.screenshot({ path: 'tests/e2e/results/team-render-mobile-375.png' })
  })

  test('2.4: theme toggle keeps the Teams view alive in both themes', async ({ window }) => {
    await navigateToTeams(window)

    for (const theme of ['light', 'dark'] as const) {
      await setTheme(window, theme)
      await window.evaluate((t) => localStorage.setItem('halo-theme', t), theme)
      await window.waitForTimeout(500)
      const alive = await window.getByRole('button', { name: /^Teams\b|^团队/ }).count()
      expect(alive, `Teams view died after switching to ${theme}`).toBeTruthy()
      await window.screenshot({ path: `tests/e2e/results/team-render-theme-${theme}.png` })
    }
  })

  test('2.5: switching to Chinese translates the tab and leaves no bare i18n keys', async ({ window }) => {
    await navigateToTeams(window)

    await window.evaluate(() => {
      localStorage.setItem('halo-locale', 'zh-CN')
    })
    await window.reload()
    await window.waitForSelector('#root', { timeout: 15000 })
    await window.getByRole('button', { name: '数字人', exact: true }).click()
    const zhTab = window.getByRole('button', { name: /^团队/ })
    await expect(zhTab).toBeVisible()
    await zhTab.click()

    // Heuristic: no visible text node looks like a raw i18n key (dotted.lower.case).
    const rawKeys = await window.evaluate(() => {
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
      const suspicious: string[] = []
      let n: Node | null
      while ((n = walker.nextNode())) {
        const text = (n.textContent ?? '').trim()
        if (/^[a-z][a-zA-Z0-9]*(\.[a-z][a-zA-Z0-9]*){2,}$/.test(text)) suspicious.push(text)
      }
      return suspicious
    })
    expect(rawKeys, `bare i18n keys visible: ${rawKeys.join(', ')}`).toHaveLength(0)

    await window.screenshot({ path: 'tests/e2e/results/team-render-zh.png' })
  })
})


test.describe('Task workbench interaction', () => {
  test.setTimeout(60000)

  async function captureTeamView(window: Page, surface: string, control: Locator, prepare?: (width: number) => Promise<void>) {
    await window.mouse.move(0, 0)
    for (const width of [1440, 390]) {
      await window.setViewportSize({ width, height: width === 390 ? 844 : 1000 })
      await prepare?.(width)
      await expect(control).toBeInViewport()
      for (const theme of ['light', 'dark'] as const) {
        await setTheme(window, theme)
        expect(await window.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true)
        await window.screenshot({ path: test.info().outputPath(`team-${surface}-${width}-${theme}.png`), animations: 'disabled' })
      }
    }
    await window.setViewportSize({ width: 1440, height: 1000 })
  }

  async function rejectLeadSend(app: ElectronApplication, message: string, epochId = 'epoch-0') {
    await expect.poll(() => app.evaluate(() => {
      const pending = (globalThis as any).pendingWorkbenchSend
      return pending && { appId: pending.appId, epochId: pending.epochId, message: pending.message }
    })).toEqual({ appId: 'lead', epochId, message })
    await app.evaluate(() => (globalThis as any).pendingWorkbenchSend.rejectSend())
  }

  function ui(caseId: string) {
    return { annotation: { type: 'acceptance', description: JSON.stringify({ caseId, evidence: 'ui', mode: 'none', variant: {} }) } }
  }

  // Only a team awaiting coordinator repair still uses the compact preview and activity drawer.
  async function openDrawerTask(app: ElectronApplication, page: Page, options: Parameters<typeof openTeamWorkbench>[2] = {}) {
    await openTeamWorkbench(app, page, { ...options, legacyRecovery: { ownedHere: true, ownerName: null, repairDeferred: true } })
    await page.getByRole('navigation', { name: 'Tasks', exact: true }).getByRole('button', { name: /Product research/ }).click()
    const room = page.getByRole('region', { name: 'Task room' })
    await expect(room.getByText('Please research this product.', { exact: true })).toBeVisible()
    return room
  }

  async function expandPreview(room: Locator, count: number) {
    const segment = room.locator('details').filter({ hasText: `${count} collaboration messages` })
    await expect(segment).toHaveCount(1)
    await expect(segment).not.toHaveAttribute('open', '')
    await segment.locator('summary').click()
    await expect(segment.locator('ol > li')).toHaveCount(3)
    return segment
  }

  async function showActivity(page: Page, segment: Locator) {
    await segment.getByRole('button', { name: 'View more in task activity', exact: true }).click()
    const activity = page.getByRole('dialog', { name: 'Task activity' })
    await expect(activity.getByRole('heading', { name: 'Product research' })).toBeVisible()
    return activity
  }

  test('bounded collaboration previews preserve task and member boundaries', ui('teams.decisions.preview-scope'), async ({ electronApp, window }) => {
    const room = await openDrawerTask(electronApp, window)
    const segment = await expandPreview(room, 100)
    await expect(room.getByText(/Unrelated coordination record|This must stay out of the Lead conversation|Only visible in the second task/)).toHaveCount(0)
    await expect(segment.locator('ol time')).toHaveCount(3)
    for (const index of [98, 99, 100]) await expect(segment.getByText(`Evidence from source ${index}. Ready for review.`, { exact: true })).toBeVisible()
    await expect(segment.getByText('Evidence from source 1. Ready for review.', { exact: true })).toHaveCount(0)
    const activity = await showActivity(window, segment)
    await expect(activity.getByText('Compare product capabilities', { exact: true })).toHaveCount(1)
    await expect(activity.getByText('Collect product documentation', { exact: true })).toHaveCount(0)
    await expect(activity.getByText('research-notes.md', { exact: true })).toHaveCount(1)
    await expect(activity.locator('[data-activity-id="coord-99"]')).toBeFocused()
    await expect(activity.locator('[data-activity-id="unrelated"]')).toBeVisible()
    const records = activity.locator('[data-activity-id]')
    await expect.poll(async () => {
      await records.last().scrollIntoViewIfNeeded()
      return records.count()
    }).toBe(101)
    await expect(activity.locator('[data-activity-id="coord-0"]')).toContainText('Evidence from source 1.')
    await expect(activity.locator('[data-activity-id="other-task"]')).toHaveCount(0)
    await expect(activity.getByText(/Release notes coordination|Only visible in the second task/)).toHaveCount(0)
    await window.keyboard.press('Escape')
    await expect(activity).toHaveCount(0)
    await expect(segment).toHaveAttribute('open', '')
  })

  test('malformed collaboration timestamps preserve the conversation and complete activity', ui('teams.decisions.unknown-time'), async ({ electronApp, window }) => {
    const pageErrors: string[] = []
    window.on('pageerror', error => pageErrors.push(error.message))
    const room = await openDrawerTask(electronApp, window, { timestampAnomalies: true })
    const segment = await expandPreview(room, 7)
    await expect(segment.locator('ol > li').filter({ hasText: 'Preserved collaboration content:' })).toHaveCount(3)
    await expect(room.getByText(/Invalid Date|NaN/)).toHaveCount(0)
    const activity = await showActivity(window, segment)
    for (const kind of ['invalid', 'missing', 'null', 'overflow', 'underflow', 'iso', 'milliseconds']) {
      const record = activity.locator(`[data-activity-id="timestamp-${kind}"]`)
      await expect(record.getByText(`Preserved collaboration content: ${kind}`, { exact: true })).toBeVisible()
      if (kind === 'iso' || kind === 'milliseconds') {
        const datetime = await record.locator('time').getAttribute('datetime')
        expect(Number.isFinite(Date.parse(datetime ?? ''))).toBe(true)
      } else {
        await expect(record.getByText('Time unknown', { exact: true })).toBeVisible()
        await expect(record.locator('time[datetime]')).toHaveCount(0)
      }
    }
    await expect(activity.getByText(/Invalid Date|NaN/)).toHaveCount(0)
    await window.keyboard.press('Escape')
    await expect(activity).toHaveCount(0)
    await openTeamWorkbench(electronApp, window, { timestampAnomalies: true })
    const chat = await openTaskConversation(window)
    await expect(chat.getByText('Please research this product.', { exact: true })).toBeVisible()
    await expect(chat.locator('textarea')).toBeEditable()
    expect(pageErrors).toEqual([])
  })

  test('task details and mobile progress point to the same conversation question', ui('teams.decisions.task-reply'), async ({ electronApp, window }) => {
    await openTeamWorkbench(electronApp, window, { withDecision: true })
    const question = 'Approve the research scope?'
    const link = window.getByRole('button', { name: 'Reply in conversation', exact: true })
    const row = window.locator('[data-decision-id="decision-1"]')
    await captureTeamView(window, 'task-reply', link, async () => {
      await expect(row).toContainText(question)
      await expect(row.locator('textarea, input')).toHaveCount(0)
      await expect(row.getByRole('button')).toHaveCount(1)
    })
    await link.click()
    const answer = window.getByRole('textbox', { name: question, exact: true })
    await expect(answer).toBeFocused()
    await taskMemberRail(window).getByRole('button', { name: /View team progress$/ }).click()
    await expect(link).toBeVisible()
    await window.setViewportSize({ width: 390, height: 844 })
    await expect(row.locator('textarea, input')).toHaveCount(0)
    await link.click()
    await expect(link).not.toBeVisible()
    await expect(answer).toBeFocused()
    await expect(answer).toBeInViewport()
  })

  test('a decision links back to its single answering surface', ui('teams.decisions.answer-location'), async ({ electronApp, window }) => {
    const room = await openDrawerTask(electronApp, window, { withDecision: true })
    await room.getByRole('button', { name: /^Task activity/ }).click()
    const activity = window.getByRole('dialog', { name: 'Task activity' })
    const question = 'Approve the research scope?'
    await expect(activity.getByText(question, { exact: true })).toBeVisible()
    await expect(activity.getByRole('button', { name: /Approve scope|Submit and continue/ })).toHaveCount(0)
    await activity.getByRole('button', { name: /Go to conversation to answer/ }).click()
    await expect(activity).toHaveCount(0)
    const answer = room.getByRole('textbox', { name: question, exact: true })
    await expect(answer).toHaveCount(1)
    await expect(answer).toBeFocused()
    await room.getByRole('button', { name: 'Approve scope', exact: true }).click()
    await room.getByRole('button', { name: 'Submit and continue this work', exact: true }).click()
    await expect(answer).toHaveCount(0)
    await expect(room.getByText('Your answer has been received.', { exact: true })).toBeVisible()
    await expect(room.getByText(/decisions need your answer/)).toHaveCount(0)
  })

  test('history failure is distinguishable from empty and can recover', ui('teams.decisions.history-retry'), async ({ electronApp, window }) => {
    await openTeamWorkbench(electronApp, window, { historyFailure: true })
    const room = await openTaskConversation(window)
    const error = room.getByText('Couldn’t load the chat history right now.', { exact: true })
    await expect(error).toBeVisible()
    await expect(room.getByText(/No messages yet|Send a message to start chatting|You have not talked to this digital human/)).toHaveCount(0)
    await room.getByRole('button', { name: 'Try again', exact: true }).click()
    await expect(room.getByText('Please research this product.', { exact: true })).toBeVisible()
    await expect(error).toHaveCount(0)
  })

  test('a successful connection retry clears the team alert but preserves the failure record', ui('teams.tasks.model-check'), async ({ electronApp, window }) => {
    await openTeamWorkbench(electronApp, window, { failedTurn: 'model' })
    const panel = window.getByRole('region', { name: 'Task details', exact: true })
    const check = panel.getByRole('button', { name: 'Test connection', exact: true })
    const pending = () => electronApp.evaluate(() => typeof (globalThis as any).completeModelCheck === 'function')
    await expect(panel).toContainText('Its model quota or rate limit was hit')
    await captureTeamView(window, 'manual-check', check)
    expect(await pending()).toBe(false)
    await openHomepageTeam(window)
    const row = window.getByRole('button', { name: 'Product research', exact: true })
    await expect(row.locator('..').locator('[aria-label="error"]')).toBeVisible()
    await row.click()
    await selectTaskMember(window, 'Research')
    const researcher = taskMemberRail(window).locator('[data-rail-item][data-app-id="research"]')
    const card = window.locator('[data-member-card]')
    const failure = card.getByRole('button', { name: /quota or rate limit/ })
    await captureTeamView(window, 'member-error', failure, async () => {
      await researcher.hover()
      await failure.hover()
    })
    await researcher.hover()
    await card.getByRole('button', { name: 'View details' }).click()
    const profile = window.getByRole('heading', { name: 'Research', exact: true })
    await expect(profile).toBeVisible()
    await researcher.hover()
    await failure.click()
    await expect(profile).toHaveCount(0)
    await expect(window.getByRole('heading', { name: 'Product research', exact: true })).toBeVisible()
    await expect(window.getByRole('button', { name: 'Test connection', exact: true })).toBeEnabled()
    await window.getByRole('button', { name: 'Collapse canvas' }).click()
    expect(await pending()).toBe(false)
    await navigateToApps(window)
    await window.getByRole('button', { name: /^Teams\b|^团队/ }).click()
    await expect(window.getByRole('heading', { name: 'Workbench review' })).toBeVisible()
    await window.getByRole('button', { name: /^Product research/ }).first().click()
    await expect(check).toBeEnabled()
    expect(await pending()).toBe(false)
    await check.click()
    await expect(panel.getByRole('button', { name: 'Testing...', exact: true })).toBeDisabled()
    await expect.poll(pending).toBe(true)
    await electronApp.evaluate(() => (globalThis as any).completeModelCheck([]))
    const retry = panel.getByRole('button', { name: 'Check failed — tap to retry' })
    await expect(retry).toBeEnabled()
    await expect(panel).toContainText('Its model quota or rate limit was hit')
    await retry.click()
    await expect.poll(pending).toBe(true)
    await electronApp.evaluate(() => (globalThis as any).completeModelCheck(['quota']))
    await expect(panel).not.toContainText('Its model quota or rate limit was hit')
    await expect(panel.getByRole('button', { name: 'Ignore', exact: true })).toHaveCount(0)
    const record = panel.getByRole('button', { name: /^Collaboration record/ })
    await captureTeamView(window, 'model-check', record)
    await record.click()
    await expect(window.locator('[data-activity-id="quota"]')).toContainText('429 rate limit')
    await expect(window.locator('[data-activity-id="ignored-quota"]')).toHaveCount(0)
    await openHomepageTeam(window)
    await expect(row).toBeVisible()
    await expect(row.locator('..').locator('[aria-label="error"]')).toHaveCount(0)
    expect(await pending()).toBe(false)
    expect(await electronApp.evaluate(() => (globalThis as any).modelChecks)).toEqual([['quota'], ['quota']])
    await window.screenshot({ path: test.info().outputPath('team-model-check-home.png') })
  })

  test('ignore team errors from Tasks without losing questions or newer failures', ui('notifications.attention.ignore-team-errors'), async ({ electronApp, window }) => {
    await openTeamWorkbench(electronApp, window, { stoppedModels: { members: ['lead'] } })
    await window.getByRole('button', { name: 'Tasks', exact: true }).first().click()
    const errors = window.getByRole('button', { name: /^Ignore team error:/ })
    const all = window.getByRole('button', { name: 'Ignore all team errors' })
    const question = window.getByText('Workbench review · Needs your reply', { exact: true })
    const teammate = window.getByText('Workbench review · Partner review failed', { exact: true })
    await expect(teammate).toBeVisible()
    await expect(errors).toHaveCount(4)
    await captureTeamView(window, 'task-errors', errors.first(), async () => {
      await expect(window.getByRole('button', { name: 'Ignore team error: Review partner notes' })).toHaveCount(0)
      await errors.first().hover()
      await expect(errors.first()).toHaveCSS('opacity', '1')
      await expect(errors).toHaveText(['Ignore', 'Ignore', 'Ignore', 'Ignore'])
      await expect(all).toHaveCount(0)
    })
    const ignore = (title: string) => window.getByRole('button', { name: `Ignore team error: ${title}`, exact: true }).click()
    await ignore('Draft the launch plan')
    await expect(errors).toHaveCount(3)
    await expect(question).toBeVisible()
    await ignore('Price the competitors')
    await expect(window.getByText('Workbench review · New connection error')).toBeVisible()
    await ignore('Write the weekly report')
    await expect(errors).toHaveCount(2)
    await ignore('Run the regression pass')
    await errors.filter({ hasText: 'Retry' }).click()
    await expect(errors).toHaveCount(1)
    await expect(teammate).toBeVisible()
    await expect(window.getByText('Workbench review · New connection error')).toBeVisible()
    await expect(question).toBeVisible()
  })

  test('ignore one team alert only after confirmation and keep its record', ui('teams.tasks.ignore-failure'), async ({ electronApp, window }) => {
    await openTeamWorkbench(electronApp, window, { failedTurn: 'model' })
    const panel = window.getByRole('region', { name: 'Task details', exact: true })
    const ignore = panel.getByRole('button', { name: 'Ignore', exact: true })
    const warning = panel.getByText('Its model quota or rate limit was hit', { exact: true })
    await expect(ignore).toHaveAttribute('title', /whole team/)
    await captureTeamView(window, 'ignore-failure', ignore, async width => {
      if (width !== 1440) return
      const row = panel.getByRole('row').filter({ has: window.getByRole('button', { name: 'Ignore', exact: true }) })
      const bounds = await row.evaluate(element => {
        const rect = element.getBoundingClientRect()
        const buttons = Array.from(element.querySelectorAll('button'), button => button.getBoundingClientRect())
        return { centers: buttons.map(button => button.top + button.height / 2), right: rect.right - buttons.at(-1)!.right }
      })
      expect(Math.max(...bounds.centers) - Math.min(...bounds.centers)).toBeLessThan(5)
      expect(bounds.right).toBeLessThanOrEqual(20)
    })
    const settle = async (success: boolean) => {
      await expect.poll(() => electronApp.evaluate(() => typeof (globalThis as any).completeIgnore)).toBe('function')
      await electronApp.evaluate((_, value) => (globalThis as any).completeIgnore(value), success)
    }
    await ignore.click()
    await expect(ignore).toBeDisabled()
    await expect(warning).toBeVisible()
    await settle(false)
    const retry = panel.getByRole('button', { name: 'Could not ignore — tap to retry' })
    await expect(retry).toBeEnabled()
    await expect(warning).toBeVisible()
    await retry.click()
    await settle(true)
    await expect(warning).toHaveCount(0)
    await expect(ignore).toHaveCount(0)
    await panel.getByRole('button', { name: /^Collaboration record/ }).click()
    await expect(window.locator('[data-activity-id="quota"]')).toContainText('429 rate limit')
    await expect(window.locator('[data-activity-id="ignored-quota"]')).toHaveCount(0)
    await openHomepageTeam(window)
    const row = window.getByRole('button', { name: 'Product research', exact: true })
    await expect(row).toBeVisible()
    await expect(row.locator('..').locator('[aria-label="error"]')).toHaveCount(0)
    expect(await electronApp.evaluate(() => (globalThis as any).modelChecks)).toEqual([])
  })

  test('test my members one row at a time while teammate errors remain read-only', ui('teams.tasks.model-check-members'), async ({ electronApp, window }) => {
    await openTeamWorkbench(electronApp, window, { failedTurn: 'model', temporaryParticipants: true })
    const panel = window.getByRole('region', { name: 'Task details', exact: true })
    const row = (id: string) => panel.locator(`[role="row"][data-link-app="${id}"]`).filter({ hasText: 'Errored' })
    const check = (id: string) => row(id).getByRole('button', { name: 'Test connection', exact: true })
    const scrollTo = async (width: number, control: Locator) => {
      // Docking replaces the entire panel, including the row we want to scroll to.
      await expect(panel.getByRole('button', { name: width === 390 ? 'Back' : 'Close details', exact: true })).toBeVisible()
      await control.scrollIntoViewIfNeeded()
    }
    const readOnly = async () => {
      for (const id of ['remote', 'temporary-remote']) {
        await expect(row(id)).toContainText('Its model quota or rate limit was hit')
        await expect(row(id).getByRole('button', { name: /Test connection|Ignore/ })).toHaveCount(0)
      }
    }
    await expect(row('research')).toContainText('Its model quota or rate limit was hit')
    await expect(row('lead')).toContainText('Its model service was unavailable')
    await captureTeamView(window, 'member-checks', check('research'), async width => {
      await scrollTo(width, check('research'))
      await readOnly()
      for (const column of ['member', 'state', 'on', 'note']) {
        const starts = await panel.locator(`.attention-${column}`).evaluateAll(cells => cells.map(cell => cell.getBoundingClientRect().left))
        expect(starts.length).toBeGreaterThanOrEqual(4)
        expect(Math.max(...starts) - Math.min(...starts)).toBeLessThan(2)
      }
      for (const id of ['lead', 'research']) {
        const testButton = await check(id).evaluate(button => button.getBoundingClientRect().toJSON())
        const ignore = await row(id).getByRole('button', { name: 'Ignore', exact: true }).evaluate(button => button.getBoundingClientRect().toJSON())
        expect(Math.min(testButton.bottom, ignore.bottom), `${id} actions share one line`).toBeGreaterThan(Math.max(testButton.top, ignore.top))
      }
      for (const name of ['Test connection', 'Ignore']) {
        const actions = panel.getByRole('button', { name, exact: true })
        await expect(actions).toHaveCount(2)
        for (const id of ['lead', 'research']) await expect(row(id).getByRole('button', { name, exact: true })).toBeEnabled()
        if (width === 1440) {
          const [first, second] = await actions.evaluateAll(buttons => buttons.map(button => button.getBoundingClientRect().left))
          expect(Math.abs(first - second)).toBeLessThan(2)
        }
      }
    })
    for (const [id, activityId] of [['research', 'quota'], ['lead', 'lead-service']]) {
      await check(id).click()
      const testing = row(id).getByRole('button', { name: 'Testing...', exact: true })
      await expect(testing).toBeDisabled()
      await expect.poll(() => electronApp.evaluate(() => typeof (globalThis as any).completeModelCheck)).toBe('function')
      if (id === 'research') {
        await expect(check('lead')).toBeEnabled()
        await captureTeamView(window, 'partial-check', testing, width => scrollTo(width, testing))
      }
      await electronApp.evaluate((_, verified) => (globalThis as any).completeModelCheck([verified]), activityId)
      await expect(row(id)).toHaveCount(0)
      await readOnly()
    }
    await expect(panel.getByRole('button', { name: /^(Test connection|Ignore|Testing\.\.\.|Connection succeeded at the last check|Check failed — tap to retry)$/ })).toHaveCount(0)
    expect(await electronApp.evaluate(() => (globalThis as any).modelChecks)).toEqual([['quota'], ['lead-service']])
    const remote = row('temporary-remote')
    await captureTeamView(window, 'temporary-warning', remote, width => scrollTo(width, remote))
  })

  test('a newer activity time alone does not erase a failed lead execution', ui('teams.tasks.lead-failure'), async ({ electronApp, window }) => {
    await openTeamWorkbench(electronApp, window, { remoteDecision: true, failedTurn: 'reply' })
    const panel = window.getByRole('region', { name: 'Task details', exact: true })
    const waiting = panel.getByText(/Needs Taylor to confirm/).first()
    await expect(waiting).toBeVisible()
    await expect(panel).toContainText('A previous turn failed')
    await expect(panel).not.toContainText('Its last turn failed')
    await expect(panel).not.toContainText('Connection succeeded at the last check')
    await captureTeamView(window, 'lead-failure', waiting)
  })

  test('a delivery receipt clears only the lost message, not the quota warning', ui('teams.tasks.delivery-receipt'), async ({ electronApp, window }) => {
    await openTeamWorkbench(electronApp, window, { remoteDecision: true, failedTurn: true })
    const panel = window.getByRole('region', { name: 'Task details', exact: true })
    const waiting = panel.getByText(/Needs Taylor to confirm/).first()
    await expect(waiting).toBeVisible()
    await expect(panel).toContainText('Its model quota or rate limit was hit')
    await expect(panel).not.toContainText('Its message never arrived')
    await expect(panel).not.toContainText('Needs Research to resend')
    await captureTeamView(window, 'delivery-receipt', waiting)
  })

  test('a teammate decision is visible in context without becoming my action item', ui('teams.decisions.teammate-question'), async ({ electronApp, window }) => {
    await openTeamWorkbench(electronApp, window, { remoteDecision: 'with-check' })
    const others = window.locator('section').filter({ has: window.getByRole('button', { name: /^Waiting on others/ }) })
    const task = others.getByRole('button', { name: /Product research/ })
    await expect(task).toContainText(/\d+m ago/)
    await task.getByRole('img', { name: 'Periodic checks: 1' }).hover()
    const checks = window.getByRole('dialog').filter({ hasText: 'Review outstanding evidence.' })
    await expect(checks).toContainText('Runs so far: 3')
    await expect(checks).not.toContainText('Check release notes.')
    await expect(checks.getByRole('button', { name: 'Stop' })).toHaveCount(0)
    await window.mouse.move(0, 0)
    await expect(checks).toBeHidden()
    const panel = window.getByRole('region', { name: 'Task details', exact: true })
    await captureTeamView(window, 'task-checks', checks, async width => {
      await expect(panel.getByRole('button', { name: width === 390 ? 'Back' : 'Close details', exact: true })).toBeVisible()
      await panel.getByRole('button', { name: 'Periodic checks: 1' }).click()
      await expect(checks).toContainText('Taylor’s computer is offline')
      await expect(checks).not.toContainText('Check release notes.')
      await expect(checks.getByRole('button', { name: 'Stop' })).toBeVisible()
    })
    await expect(panel.getByRole('button', { name: 'Close details' })).toBeVisible()
    const room = await openTaskConversation(window)
    await selectTaskMember(window, 'Remote Analyst')
    const card = room.getByRole('article').filter({ hasText: 'Should Taylor approve the collected evidence before publication?' })
    await expect(card.getByText('Waiting for Taylor’s decision', { exact: true })).toBeVisible()
    await expect(card.getByText('You can follow this decision here, but only the digital human’s owner can answer it.', { exact: true })).toBeVisible()
    await expect(card.getByRole('button')).toHaveCount(0)
    await expect(room.getByRole('textbox')).toHaveCount(0)
    await expect(room.getByRole('button', { name: /Approve|Submit and continue/ })).toHaveCount(0)
  })

  async function openHomepageTeam(window: Page) {
    await window.getByRole('button', { name: 'Conversation', exact: true }).first().click()
    await openHomepageTeamGroup(window)
  }

  test('homepage task identity, drafts and old-entry navigation stay together', { annotation: { type: 'acceptance', description: JSON.stringify({ caseId: 'teams.tasks.homepage', evidence: 'ui', mode: 'none', variant: { entry: 'desktop', width: 'wide' } }) } }, async ({ electronApp, window }) => {
    await openTeamWorkbench(electronApp, window, { remoteLead: true, withDecision: 'other-tasks' })
    await openHomepageTeam(window)
    await window.getByRole('button', { name: 'Product research', exact: true }).click()
    const room = window.getByRole('region', { name: 'Conversation' })
    await expect(room).toHaveCount(1)
    await expect(room.locator('textarea')).toHaveCount(0)
    await expect(room.getByText('Lead is Teammate’s digital human. To ask it something, tell Research.', { exact: true })).toBeVisible()
    const rail = taskMemberRail(window)
    const current = rail.locator('[aria-pressed="true"]')
    await expect(current).toHaveAccessibleName(/^Lead( · |$)/)
    // Avatars only: the hover card opened by the click brings its own action into the group.
    const labels = () => rail.locator('button[aria-pressed]').evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-label')?.split(' · ')[0]))
    const order = await labels()
    await selectTaskMember(window, 'Research')
    expect(await labels()).toEqual(order)
    await expect(room.getByRole('button', { name: /Needs your answer in Release notes/ })).toBeVisible()
    await expect(room.getByRole('button', { name: /Needs your answer in Budget review/ })).toBeVisible()
    const input = room.getByPlaceholder(/Message Research/)
    const selectorBounds = await rail.boundingBox()
    const inputBounds = await input.boundingBox()
    expect(selectorBounds!.y).toBeLessThan(inputBounds!.y)
    expect(inputBounds!.y - selectorBounds!.y).toBeLessThan(200)
    await input.fill('Product task draft')
    await captureTeamView(window, 'homepage', input)
    await expect(input).toHaveValue('Product task draft')
    await window.getByRole('button', { name: 'Release notes', exact: true }).click()
    await selectTaskMember(window, 'Research')
    await expect(input).toHaveValue('')
    await input.fill('Release task draft')
    await window.getByRole('button', { name: 'Product research', exact: true }).click()
    await expect(input).toHaveValue('Product task draft')
    await window.getByRole('button', { name: 'New', exact: true }).click()
    await expect(room).toHaveCount(0)
    await expect(window.locator('textarea')).toBeVisible()
    // The team page watches the same task; the drafts wait in the homepage room.
    await navigateToApps(window)
    await window.getByRole('button', { name: /^Teams\b|^团队/ }).click()
    const backToTeams = window.getByRole('button', { name: 'Back to teams', exact: true })
    if (!await window.getByRole('heading', { name: 'Workbench review' }).count()) await window.getByRole('button', { name: /Workbench review/ }).first().click()
    await window.getByRole('button', { name: /Product research/ }).first().click()
    await expect(window.getByRole('region', { name: 'Task details', exact: true })).toHaveCount(1)
    await expect(backToTeams.or(window.getByRole('button', { name: 'Close details', exact: true })).first()).toBeVisible()
    await openHomepageTeam(window)
    await window.getByRole('button', { name: 'Product research', exact: true }).click()
    await expect(current).toHaveAccessibleName(/^Research( · |$)/)
    await expect(input).toHaveValue('Product task draft')
    await room.getByRole('button', { name: /Needs your answer in Budget review/ }).click()
    await expect(room.getByRole('textbox', { name: 'Approve Budget review?' })).toBeFocused()
  })

  test('a new team conversation opens without task onboarding', { annotation: { type: 'acceptance', description: JSON.stringify({ caseId: 'teams.tasks.conversation-entry', evidence: 'ui', mode: 'none', variant: { entry: 'desktop', width: 'wide' } }) } }, async ({ electronApp, window }) => {
    await openTeamWorkbench(electronApp, window, { allowCreate: true })
    await openHomepageTeam(window)
    await window.getByRole('button', { name: 'Workbench review', exact: true }).hover()
    await window.getByRole('button', { name: 'Start task', exact: true }).click()
    const room = window.getByRole('region', { name: 'Conversation', exact: true })
    await expect(room.getByText('No messages yet', { exact: true })).toBeVisible()
    await expect(room.getByText('Tell the team what you need. Send it and the task begins.', { exact: true })).toBeVisible()
    await expect(taskMemberRail(window).locator('[aria-pressed="true"]')).toHaveAccessibleName(/^Lead( · |$)/)
    await expect(room.locator('textarea')).toBeEditable()
    await expect(room.getByText('Start a new task', { exact: true })).toHaveCount(0)
    await expect(room.getByText('Send your first message to create a task. Your digital human will coordinate with the team.', { exact: true })).toHaveCount(0)
    await expect(window.getByRole('button', { name: 'Complete task', exact: true })).toHaveCount(0)
  })

  test('only the first submitted message creates a team task', { annotation: { type: 'acceptance', description: JSON.stringify({ caseId: 'teams.tasks.first-send', evidence: 'ui', mode: 'none', variant: {} }) } }, async ({ electronApp, window }) => {
    await openTeamWorkbench(electronApp, window, { allowCreate: true })
    await openHomepageTeam(window)
    await window.getByRole('button', { name: 'Workbench review', exact: true }).hover()
    await window.getByRole('button', { name: 'Start task', exact: true }).click()
    const input = window.getByRole('region', { name: 'Conversation', exact: true }).locator('textarea')
    const message = 'Compare the two release candidates'
    const row = window.getByRole('button', { name: message, exact: true })
    const submitted = () => electronApp.evaluate(() => (globalThis as any).workbenchSubmission)
    await input.fill(message)
    await expect(row).toHaveCount(0)
    expect(await submitted()).toEqual({ opened: [], sent: [] })
    await input.press('Enter')
    await expect.poll(submitted).toEqual({ opened: ['created-2'], sent: [{ appId: 'lead', epochId: 'created-2', message }] })
    await expect(row).toHaveCount(1)
  })

  test('switching tasks keeps the original draft, messages and collaboration record separate', { annotation: { type: 'acceptance', description: JSON.stringify({ caseId: 'teams.tasks.task-switch', evidence: 'ui', mode: 'none', variant: {} }) } }, async ({ electronApp, window }) => {
    await openTeamWorkbench(electronApp, window)
    const room = await openTaskConversation(window)
    const input = room.locator('textarea')
    const original = room.getByText('Please research this product.', { exact: true })
    const second = 'Only visible in the second task.'
    await expect(original).toBeVisible()
    await input.fill('Follow up on product research')
    await window.getByRole('button', { name: 'Release notes', exact: true }).click()
    await expect(input).toHaveValue('')
    await expect(original).toHaveCount(0)
    await taskMemberRail(window).getByRole('button', { name: /View team progress$/ }).click()
    await window.getByRole('button', { name: /^Collaboration record/ }).click()
    await expect(window.getByRole('article').filter({ hasText: second })).toBeVisible()
    await expect(window.getByRole('article').filter({ hasText: 'Evidence from source' })).toHaveCount(0)
    await window.getByRole('button', { name: 'Product research', exact: true }).click()
    await expect(original).toBeVisible()
    await expect(input).toHaveValue('Follow up on product research')
    await expect(room.getByText(second, { exact: true })).toHaveCount(0)
    // Canvas tabs keep their own task until the user opens the selected task's progress.
    await taskMemberRail(window).getByRole('button', { name: /View team progress$/ }).click()
    await expect(window.getByRole('heading', { name: 'Product research', exact: true })).toBeVisible()
    await window.getByRole('button', { name: /^Collaboration record/ }).click()
    await expect(window.getByRole('article').filter({ hasText: 'Evidence from source' }).first()).toBeVisible()
    await expect(window.getByRole('article').filter({ hasText: second })).toHaveCount(0)
  })

  test('renaming supports cancel and updates the room and task list together', ui('teams.tasks.rename'), async ({ electronApp, window }) => {
    await openTeamWorkbench(electronApp, window)
    const room = await openTaskConversation(window)
    const row = window.getByRole('button', { name: 'Product research', exact: true })
    const rename = async (title: string, key: 'Escape' | 'Enter') => {
      await row.hover()
      await row.locator('..').getByRole('button', { name: 'More', exact: true }).click()
      await window.getByRole('menuitem', { name: 'Rename', exact: true }).click()
      const input = window.getByRole('textbox', { name: 'Conversation title...', exact: true })
      await expect(input).toHaveValue('Product research')
      await input.fill(title)
      await input.press(key)
    }
    await rename('Discard this title', 'Escape')
    await expect(row).toHaveAttribute('aria-current', 'true')
    await expect(window.getByRole('banner')).toContainText('Product research')
    await rename('Research brief', 'Enter')
    await expect(window.getByRole('button', { name: 'Research brief', exact: true })).toHaveAttribute('aria-current', 'true')
    await expect(row).toHaveCount(0)
    await expect(window.getByRole('banner')).toContainText('Research brief')
    await expect(room.getByText('Please research this product.', { exact: true })).toBeVisible()
  })

  test('a rejected first message remains recoverable in the newly created task', ui('teams.tasks.first-send-rejected'), async ({ electronApp, window }) => {
    await openTeamWorkbench(electronApp, window, { allowCreate: true, sendFailure: true })
    await openHomepageTeam(window)
    await window.getByRole('button', { name: 'Workbench review', exact: true }).hover()
    await window.getByRole('button', { name: 'Start task', exact: true }).click()
    const input = window.getByRole('region', { name: 'Conversation', exact: true }).locator('textarea')
    const message = 'Draft requiring a retry'
    const row = window.getByRole('button', { name: message, exact: true })
    await input.fill(message)
    await input.press('Enter')
    await expect(row).toHaveAttribute('aria-current', 'true')
    await expect(window.getByRole('banner')).toContainText(message)
    await expect(input).toHaveValue('')
    await rejectLeadSend(electronApp, message, 'created-2')
    await expect(input).toHaveValue(message)
    await window.getByRole('button', { name: 'Product research', exact: true }).click()
    await expect(input).toHaveValue('')
    await row.click()
    await expect(input).toHaveValue(message)
    expect(await electronApp.evaluate(() => (globalThis as any).workbenchSubmission)).toEqual({ opened: ['created-2'], sent: [{ appId: 'lead', epochId: 'created-2', message }] })
  })

  test('mobile drawers, composer and expanded previews fit in both themes', ui('teams.tasks.narrow-drawers'), async ({ electronApp, window }, info) => {
    const room = await openDrawerTask(electronApp, window)
    const mobile = { width: 375, height: 812 }
    await window.setViewportSize(mobile)
    const segment = await expandPreview(room, 100)
    for (const theme of ['light', 'dark'] as const) {
      await setTheme(window, theme)
      await expect(segment.locator('li').last()).toBeVisible()
      expect(await window.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true)
      const activity = await showActivity(window, segment)
      await expect(activity.locator('[data-activity-id="coord-99"]')).toBeFocused()
      expect((await activity.boundingBox())!.width).toBeLessThanOrEqual(mobile.width)
      await window.screenshot({ path: info.outputPath(`activity-${theme}.png`), animations: 'disabled' })
      await window.keyboard.press('Escape')
      await expect(activity).toHaveCount(0)
      await expect(segment).toHaveAttribute('open', '')
    }
    // The recovery workbench locks sending. Check the writable conversation at the same width.
    await window.setViewportSize({ width: 1440, height: 1000 })
    await openTeamWorkbench(electronApp, window)
    const chat = await openTaskConversation(window)
    await window.setViewportSize(mobile)
    await chat.getByRole('button', { name: 'Received a message from Research', exact: true }).click()
    for (const theme of ['light', 'dark'] as const) {
      await setTheme(window, theme)
      await expect(chat.getByText('Evidence from source 100. Ready for review.', { exact: true })).toBeVisible()
      const input = chat.locator('textarea')
      await expect(input).toBeInViewport()
      await input.fill(`Mobile draft ${theme}`)
      await expect(input).toHaveValue(`Mobile draft ${theme}`)
      expect(await window.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true)
      await window.screenshot({ path: info.outputPath(`conversation-${theme}.png`), animations: 'disabled' })
    }
  })

  test('system inputs stay out of human bubbles while requested answers remain visible', ui('teams.decisions.audience'), async ({ electronApp, window }, info) => {
    await openTeamWorkbench(electronApp, window, { provenanceMessages: true })
    const room = await openTaskConversation(window)
    const notice = '[System] A teammate stopped its work. Internal notification.'
    const direct = '[System] This is my literal message, not a system event.'
    const older = '[System] This older human message has no origin metadata.'
    const response = 'Internal response to the teammate stopping.'
    await expect(room.getByText('Your literal message is preserved.', { exact: true })).toBeVisible()
    await expect(room.getByText(notice)).toHaveCount(0)
    for (const text of [direct, older, response]) await expect(room.getByText(text, { exact: true })).toBeVisible()
    for (const text of [direct, older]) await expect(room.locator('.justify-end').getByText(text, { exact: true })).toBeVisible()
    for (const [label, text] of [['From a remote conversation', 'Check the source numbers.'], ['Operator A', 'Compare the totals.']]) {
      const row = room.getByText(label, { exact: true }).locator('..')
      await expect(row.locator('.justify-start').getByText(text, { exact: true })).toBeVisible()
    }
    await captureTeamView(window, 'remote-author', room.getByText('From a remote conversation', { exact: true }))
    await taskMemberRail(window).getByRole('button', { name: /View team progress$/ }).click()
    await window.getByRole('button', { name: /^Collaboration record/ }).click()
    const record = window.locator('article[data-message-id="stopped-system"]')
    await expect(record.getByText('System notification', { exact: true })).toBeVisible()
    await expect(record.locator('details')).not.toHaveAttribute('open', '')
    await expect(record.getByRole('button', { name: 'Collapse', exact: true })).toHaveCount(0)
    await expect(record.getByText('Read details', { exact: true })).toBeVisible()
    await record.scrollIntoViewIfNeeded()
    await window.screenshot({ path: info.outputPath('notifications-collapsed.png') })
    await record.locator('summary').click()
    await expect(record.getByText(notice).filter({ visible: true })).toBeVisible()
    await expect(record.getByText('End of internal notification.').filter({ visible: true })).toBeVisible()
    await expect(record.locator('[class*="bg-primary"]')).toHaveCount(0)
    const history = record.locator('../..')
    for (const text of [direct, older, response, 'Only visible in the second task.']) await expect(history.getByText(text, { exact: true })).toHaveCount(0)
    await window.screenshot({ path: info.outputPath('notifications-expanded.png') })
    await window.setViewportSize({ width: 375, height: 812 })
    await expect(record).toBeVisible()
    expect(await window.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true)
    await window.screenshot({ path: info.outputPath('notifications-mobile-expanded.png') })
  })

  test('a member’s earlier reply to a teammate stays in that member’s conversation after direct contact', ui('teams.decisions.delegated-audience'), async ({ electronApp, window }) => {
    await openTeamWorkbench(electronApp, window, { collaborationJourney: true })
    const room = await openTaskConversation(window)
    const conclusion = 'Final research conclusion after consulting Research.'
    const earlierReply = 'Research completed before any human contacted me.'
    const question = 'Explain your findings to me.'
    const explanation = 'Here is the explanation you requested.'
    const followup = 'I have also validated those findings for you.'
    const notice = '[System] Source validation finished.'
    const expectLeadConversation = async () => {
      await expect(room.getByText(conclusion, { exact: true })).toBeVisible()
      for (const text of [earlierReply, question, explanation, followup, notice, '[Team message from Research] The investigation is complete.']) {
        await expect(room.getByText(text, { exact: true })).toHaveCount(0)
      }
    }
    const expectResearchConversation = async () => {
      const reply = room.getByText(earlierReply, { exact: true })
      await expect(reply).toHaveCount(1)
      await expect(reply).toBeVisible()
      for (const text of [conclusion, notice, '[Team message from Lead] Investigate the product.']) {
        await expect(room.getByText(text, { exact: true })).toHaveCount(0)
      }
    }
    await expectLeadConversation()
    await taskMemberRail(window).getByRole('button', { name: /View team progress$/ }).click()
    await window.getByRole('button', { name: /^Collaboration record/ }).click()
    const history = window.locator('[data-activity-id="unrelated"]').locator('../..')
    await expect(history.getByText(earlierReply, { exact: true })).toBeVisible()
    await expect(history.getByText(conclusion, { exact: true })).toHaveCount(0)
    const rail = taskMemberRail(window)
    const pick = async (name: 'Research' | 'Lead') => {
      await rail.getByRole('button', { name: /^All 3 members/ }).click()
      const panel = window.getByRole('dialog', { name: 'All members', exact: true })
      await panel.getByRole('button').filter({ has: window.getByText(name, { exact: true }) }).click()
      await expect(panel).toHaveCount(0)
      await expect(rail.getByRole('button', { pressed: true })).toHaveAccessibleName(new RegExp(`^${name}( · |$)`))
    }
    await pick('Research')
    await expect(room.getByRole('button', { name: /Sent a message to Lead/ })).toBeVisible()
    await expectResearchConversation()
    for (const text of [question, explanation, followup]) await expect(room.getByText(text, { exact: true })).toHaveCount(0)
    await window.screenshot({ path: test.info().outputPath('research-before-contact.png'), animations: 'disabled' })
    const input = room.locator('textarea')
    await input.fill(question)
    await input.press('Enter')
    await expect(input).toHaveValue('')
    await expect(history.getByText(notice, { exact: true })).toBeVisible()
    await pick('Lead')
    await expectLeadConversation()
    await pick('Research')
    for (const text of [question, explanation, followup]) await expect(room.getByText(text, { exact: true })).toBeVisible()
    await expectResearchConversation()
    await window.screenshot({ path: test.info().outputPath('research-after-contact.png'), animations: 'disabled' })
    await expect(history.getByText(earlierReply, { exact: true })).toBeVisible()
    for (const text of [explanation, followup]) await expect(history.getByText(text, { exact: true })).toHaveCount(0)
  })

  test('temporary collaborators stay in their task and preserve local and remote ownership', ui('teams.tasks.temporary-participants'), async ({ electronApp, window }, info) => {
    await openTeamWorkbench(electronApp, window, { temporaryParticipants: true })
    const room = await openTaskConversation(window)
    const rail = taskMemberRail(window)
    const panel = window.getByRole('dialog', { name: 'All members', exact: true })
    const pick = async (name: string) => {
      await rail.getByRole('button', { name: /^All 5 members/ }).click()
      await panel.getByRole('button').filter({ has: window.getByText(name, { exact: true }) }).click()
      await expect(panel).toHaveCount(0)
      await expect(rail.getByRole('button', { pressed: true })).toHaveAccessibleName(new RegExp(`^${name}( · |$)`))
    }
    await pick('Investigator')
    const composer = room.getByPlaceholder('Message Investigator…', { exact: true })
    const draft = 'Unsent investigation follow-up'
    await expect(room.getByText('temporary evidence for Product research.', { exact: true })).toBeVisible()
    await expect(composer).toBeEditable()
    await composer.fill(draft)
    await expect(room.getByRole('textbox', { name: 'Approve this investigation?', exact: true })).toBeVisible()
    await expect(room.getByRole('button', { name: 'Approve investigation', exact: true })).toBeVisible()
    const before = await electronApp.evaluate(() => ({ ...(globalThis as any).workbenchReads }))
    await electronApp.evaluate(({ BrowserWindow }) => {
      for (let i = 0; i < 12; i++) BrowserWindow.getAllWindows()[0].webContents.send('team:updated', { teamId: 'render-team', epochId: 'epoch-0', changed: ['members'] })
    })
    await expect.poll(() => electronApp.evaluate(() => (globalThis as any).workbenchReads.roster)).toBeGreaterThan(before.roster)
    expect(await electronApp.evaluate(() => (globalThis as any).workbenchReads.board), 'Status refreshes must not reload activity history').toBe(before.board)
    await window.getByRole('button', { name: 'Release notes', exact: true }).click()
    await rail.getByRole('button', { name: /^All 3 members/ }).click()
    await expect(panel.getByText('Research', { exact: true }).first()).toBeVisible()
    await expect(panel.getByText(/Investigator|Remote Collaborator/)).toHaveCount(0)
    await expect(room.getByText(/evidence for Product research|Approve this investigation/)).toHaveCount(0)
    await window.keyboard.press('Escape')
    await window.getByRole('button', { name: 'Product research', exact: true }).click()
    await expect(composer).toHaveValue(draft)
    await pick('Remote Collaborator')
    await expect(room.getByText('temporary-remote evidence for Product research.', { exact: true })).toBeVisible()
    await expect(rail.getByRole('button', { pressed: true })).toHaveAccessibleName(/Taylor’s digital human · Read-only$/)
    await expect(room.getByRole('textbox')).toHaveCount(0)
    await window.setViewportSize({ width: 375, height: 812 })
    for (const theme of ['light', 'dark'] as const) {
      await setTheme(window, theme)
      await pick('Investigator')
      await expect(composer).toHaveValue(draft)
      await expect(composer).toBeInViewport()
      expect(await window.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true)
      await window.screenshot({ path: info.outputPath(`temporary-participants-${theme}.png`), animations: 'disabled' })
      await pick('Remote Collaborator')
      await expect(room.getByRole('textbox')).toHaveCount(0)
    }
    await window.setViewportSize({ width: 1440, height: 1000 })
    await openDrawerTask(electronApp, window, { temporaryParticipants: true })
    await expect(window.getByTitle('View team goal', { exact: true })).toHaveCount(0)
    await window.getByRole('button', { name: 'View Remote Collaborator’s member details', exact: true }).click()
    const execution = window.getByRole('dialog', { name: 'Task execution', exact: true })
    await expect(execution.getByText('temporary-remote evidence for Product research.', { exact: true })).toBeVisible()
    await expect(window.getByRole('dialog', { name: 'Member details', exact: true })).toHaveCount(0)
    await window.keyboard.press('Escape')
    await window.getByRole('button', { name: 'Team settings', exact: true }).click()
    const settings = window.getByRole('dialog', { name: 'Team settings', exact: true })
    await expect(settings.getByText('Research', { exact: true }).first()).toBeVisible()
    await expect(settings.getByText(/Investigator|Remote Collaborator/)).toHaveCount(0)
    await window.keyboard.press('Escape')
    await window.setViewportSize({ width: 375, height: 812 })
    for (const theme of ['light', 'dark'] as const) {
      await setTheme(window, theme)
      await window.getByRole('button', { name: 'Members', exact: true }).click()
      const members = window.getByRole('dialog', { name: 'Members', exact: true })
      await members.getByRole('button', { name: 'View Investigator’s work in this task', exact: true }).click()
      await expect(members).toHaveCount(0)
      await expect(window.getByRole('dialog', { name: 'Investigator member summary', exact: true })).toHaveCount(0)
      await expect(window.getByRole('region', { name: 'Task room' }).getByText('temporary evidence for Product research.', { exact: true })).toBeVisible()
      expect(await window.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true)
    }
  })

  test('avatar selection matches the composer and preserves per-member drafts', async ({ electronApp, window }) => {
    await openTeamWorkbench(electronApp, window)
    const room = await openTaskConversation(window)
        await room.locator('textarea').fill('Keep this Lead draft')
    await taskMemberRail(window).getByRole('button', { name: /^Research( · |$)/ }).click()
    await expect(taskMemberRail(window).locator('[aria-pressed="true"]')).toHaveAccessibleName(/^Research( · |$)/)
    await expect(room.getByText('Please research this product.', { exact: true })).toHaveCount(0)
    await expect(room.locator('textarea')).toHaveValue('')
    await room.locator('textarea').fill('Research draft')
    await selectTaskMember(window, 'Lead')
    await expect(room.locator('textarea')).toHaveValue('Keep this Lead draft')
    await expect(room.getByText('Please research this product.', { exact: true })).toBeVisible()
  })

  test('a teammate digital human opens the full task view read-only and keeps member details separate', { annotation: { type: 'acceptance', description: "{\"caseId\":\"teams.tasks.readonly\",\"evidence\":\"ui\",\"mode\":\"none\",\"variant\":{}}" } }, async ({ electronApp, window }) => {
    await openTeamWorkbench(electronApp, window)
    const room = await openTaskConversation(window)
    await selectTaskMember(window, 'Remote Analyst')
    // A teammate's digital human is read in place, and its card says whose it is.
    await expect(room.getByRole('textbox')).toHaveCount(0)
    await expect(taskMemberRail(window).getByRole('button', { name: /^Remote Analyst · .*Taylor’s digital human · Read-only$/ })).toHaveAttribute('aria-pressed', 'true')
    await expect(room.getByText('Remote Analyst is Taylor’s digital human. To ask it something, tell Lead.', { exact: true })).toBeVisible()
    await room.getByRole('button', { name: 'Sent a message to Research', exact: true }).click()
    await expect(room.getByText('This must stay out of the Lead conversation.', { exact: true })).toBeVisible()
    await expect(room.getByRole('textbox')).toHaveCount(0)
  })

  test('a Web withdrawal with an expired receipt offers manual recovery only', ui('teams.tasks.queue-expired'), async ({ electronApp, window }) => {
    await openTeamWorkbench(electronApp, window)
    const room = await openTaskConversation(window)
    const turn = { conversationId: buildTeamSessionKey('lead', 'render-team', 'epoch-0'), spaceId: 'halo-temp' }
    await electronApp.evaluate(({ ipcMain, BrowserWindow }, turn) => {
      for (const channel of ['app:chat-status', 'app:chat-send', 'app:chat-inject', 'app:chat-withdraw']) ipcMain.removeHandler(channel)
      const counts = (globalThis as any).queuedInputCounts = { inject: 0, send: 0 }
      ipcMain.handle('app:chat-status', () => ({ success: true, data: { isGenerating: true, servesOther: 'colleague' } }))
      ipcMain.handle('app:chat-inject', () => {
        counts.inject++
        return { success: true, data: { delivered: false, afterTurn: true, servesOther: 'colleague' } }
      })
      ipcMain.handle('app:chat-send', (_event, input) => {
        counts.send++
        return { success: input.trackInput && input.images?.length === 1, data: { conversationId: turn.conversationId, correlationId: 'expired' } }
      })
      ipcMain.handle('app:chat-withdraw', (_event, input) => ({ success: input.correlationId === 'expired', data: { withdrawn: false, status: 'unconfirmed' } }))
      for (const view of BrowserWindow.getAllWindows()) view.webContents.send('agent:turn-start', turn)
    }, turn)
    const input = room.locator('textarea')
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l1sAAAAASUVORK5CYII=', 'base64')
    await room.locator('input[type="file"]').setInputFiles({ name: 'dates.png', mimeType: 'image/png', buffer: png })
    const image = room.getByTitle('Remove image', { exact: true })
    await expect(image).toBeVisible()
    await input.fill('Check the dates in this image')
    await input.press('Enter')
    await expect(image).toHaveCount(0)
    await input.fill('A newer draft')
    await room.getByRole('button', { name: 'Withdraw', exact: true }).click()
    await expect(room.getByText('Delivery unconfirmed.', { exact: false })).toBeVisible()
    await expect(room.getByText(/Already being handled|Not sent|After this turn/)).toHaveCount(0)
    const restore = room.getByRole('button', { name: 'Restore', exact: true })
    await restore.click()
    await expect(input).toHaveValue('A newer draft')
    await expect(image).toHaveCount(0)
    await expect(room.getByText('Finish your current draft before restoring this message.')).toBeVisible()
    await captureTeamView(window, 'queue-expired', restore)
    await input.fill('')
    await restore.click()
    await expect(input).toHaveValue('Check the dates in this image')
    await expect(image).toBeVisible()
    await expect(restore).toHaveCount(0)
    expect(await electronApp.evaluate(() => (globalThis as any).queuedInputCounts)).toEqual({ inject: 1, send: 1 })
  })

  test('a failed queued input survives switching and does not replace a later draft', ui('teams.tasks.queue-recovery'), async ({ electronApp, window }) => {
    await openTeamWorkbench(electronApp, window)
    const room = await openTaskConversation(window)
    const turn = { conversationId: buildTeamSessionKey('lead', 'render-team', 'epoch-0'), spaceId: 'halo-temp' }
    // The host is already busy, but the composer still sees an ordinary send.
    await electronApp.evaluate(({ ipcMain }, turn) => {
      for (const channel of ['app:chat-status', 'app:chat-send', 'app:chat-withdraw']) ipcMain.removeHandler(channel)
      const calls: string[] = (globalThis as any).ordinaryQueueCalls = []
      ipcMain.handle('app:chat-status', () => ({ success: true, data: { isGenerating: true, servesOther: 'colleague' } }))
      ipcMain.handle('app:chat-send', (_event, input) => {
        calls.push('send')
        return { success: input.trackInput && input.conversationId === turn.conversationId, data: { ...turn, correlationId: 'ordinary' } }
      })
      ipcMain.handle('app:chat-withdraw', (_event, input) => {
        calls.push(input.correlationId)
        return { success: input.conversationId === turn.conversationId, data: { withdrawn: true } }
      })
    }, turn)
    const ordinary = 'Confirm the launch date'
    const sent = room.getByText(ordinary, { exact: true })
    const withdraw = room.getByRole('button', { name: 'Withdraw', exact: true })
    await room.locator('textarea').fill(ordinary)
    await room.locator('textarea').press('Enter')
    await expect(sent).toBeVisible()
    await electronApp.evaluate(({ BrowserWindow }, turn) => {
      for (const view of BrowserWindow.getAllWindows()) view.webContents.send('agent:turn-start', turn)
    }, turn)
    await expect(withdraw).toBeVisible()
    await expect(sent).toHaveCount(1)
    await selectTaskMember(window, 'Research')
    await expect(withdraw).toHaveCount(0)
    await expect(sent).toHaveCount(0)
    await selectTaskMember(window, 'Lead')
    await expect(withdraw).toBeVisible()
    await expect(sent).toHaveCount(1)
    await withdraw.click()
    await expect(withdraw).toHaveCount(0)
    await expect(sent).toHaveCount(0)
    expect(await electronApp.evaluate(() => (globalThis as any).ordinaryQueueCalls)).toEqual(['send', 'ordinary'])
    await electronApp.evaluate(({ ipcMain, BrowserWindow }, turn) => {
      for (const channel of ['app:chat-status', 'app:chat-send', 'app:chat-inject']) ipcMain.removeHandler(channel)
      ipcMain.handle('app:chat-status', () => ({ success: true, data: { isGenerating: true, servesOther: 'colleague' } }))
      ipcMain.handle('app:chat-inject', () => ({ success: true, data: { delivered: false, afterTurn: true, servesOther: 'colleague' } }))
      ipcMain.handle('app:chat-send', (_event, input) => ({ success: input.trackInput === true, data: { conversationId: input.conversationId, correlationId: 'queued' } }))
      for (const view of BrowserWindow.getAllWindows()) view.webContents.send('agent:turn-start', turn)
    }, turn)
    const input = room.locator('textarea')
    const message = 'Check the final dates'
    await input.fill(message)
    await input.press('Enter')
    await expect(room.getByText('After this turn', { exact: true })).toBeVisible()
    await input.fill('A different draft')
    await selectTaskMember(window, 'Research')
    await electronApp.evaluate(({ BrowserWindow }, turn) => {
      for (const view of BrowserWindow.getAllWindows()) view.webContents.send('app:chat-receipt', { ...turn, correlationId: 'queued', status: 'failed' })
    }, turn)
    await expect(room.getByText('Not sent', { exact: false })).toHaveCount(0)
    await selectTaskMember(window, 'Lead')
    const restore = room.getByRole('button', { name: 'Restore', exact: true })
    await expect(room.getByText('After this turn', { exact: true })).toHaveCount(0)
    await restore.click()
    await expect(input).toHaveValue('A different draft')
    await expect(room.getByText('Finish your current draft before restoring this message.')).toBeVisible()
    await captureTeamView(window, 'queue-recovery', restore)
    await expect(room.getByRole('group', { name: 'Team members', exact: true }).getByRole('button', { name: /^Research ·/ })).toBeVisible()
    await expect(input).toHaveValue('A different draft')
    await input.fill('')
    await expect(input).toHaveValue('')
    await restore.click()
    await expect(input).toHaveValue(message)
    await expect(restore).toHaveCount(0)
    await electronApp.evaluate(({ ipcMain, BrowserWindow }, turn) => {
      ipcMain.removeHandler('app:chat-send')
      ipcMain.handle('app:chat-send', () => ({ success: false, code: 'RESPONSE_UNCONFIRMED' }))
      for (const view of BrowserWindow.getAllWindows()) view.webContents.send('agent:turn-start', turn)
    }, turn)
    await input.fill('Please check the budget')
    await input.press('Enter')
    await expect(room.getByText('Delivery unconfirmed.', { exact: false })).toBeVisible()
    await expect(room.getByText('Not sent', { exact: false })).toHaveCount(0)
    await expect(input).toHaveValue('')
    await captureTeamView(window, 'queue-unconfirmed', restore)
    await restore.click()
    await expect(input).toHaveValue('Please check the budget')
    await electronApp.evaluate(({ ipcMain, BrowserWindow }, turn) => {
      ipcMain.removeHandler('app:chat-inject')
      ipcMain.handle('app:chat-inject', () => ({ success: true, data: { delivered: false } }))
      for (const view of BrowserWindow.getAllWindows()) view.webContents.send('agent:turn-start', turn)
    }, turn)
    await input.fill('One last addition')
    await input.press('Enter')
    await expect(room.getByText('Delivery unconfirmed.', { exact: false })).toBeVisible()
    await expect(room.getByText('Not sent', { exact: false })).toHaveCount(0)
    await expect(input).toHaveValue('')
    await restore.click()
    await expect(input).toHaveValue('One last addition')
    await electronApp.evaluate(({ ipcMain, BrowserWindow }, turn) => {
      ipcMain.removeHandler('app:chat-inject')
      ipcMain.removeHandler('app:chat-send')
      const calls = (globalThis as any).unconfirmedAdditionCalls = { inject: 0, send: 0 }
      ipcMain.handle('app:chat-inject', () => {
        calls.inject++
        return { success: false, code: 'RESPONSE_UNCONFIRMED' }
      })
      ipcMain.handle('app:chat-send', () => { calls.send++; return { success: true } })
      for (const view of BrowserWindow.getAllWindows()) view.webContents.send('agent:turn-start', turn)
    }, turn)
    await input.fill('Check the plan')
    await input.press('Enter')
    await expect(room.getByText('Delivery unconfirmed.', { exact: false })).toBeVisible()
    await expect(room.getByText('Not sent', { exact: false })).toHaveCount(0)
    await expect(input).toHaveValue('')
    await restore.click()
    await expect(input).toHaveValue('Check the plan')
    expect(await electronApp.evaluate(() => (globalThis as any).unconfirmedAdditionCalls)).toEqual({ inject: 1, send: 0 })
  })

  test('a rejected send restores the draft after switching members', { annotation: ['teams.tasks.send-rejected', 'teams.tasks.member-draft'].map(caseId => ({ type: 'acceptance', description: JSON.stringify({ caseId, evidence: 'ui', mode: 'none', variant: {} }) })) }, async ({ electronApp, window }) => {
    await openTeamWorkbench(electronApp, window, { sendFailure: true })
    const room = await openTaskConversation(window)
    const message = 'Keep this message if delivery fails'
    const input = room.locator('textarea')
    await selectTaskMember(window, 'Research')
    await input.fill('Independent Research draft')
    await selectTaskMember(window, 'Lead')
    await input.fill(message)
    await input.press('Enter')
    await expect(input).toHaveValue('')
    await selectTaskMember(window, 'Research')
    await expect(input).toHaveValue('Independent Research draft')
    await rejectLeadSend(electronApp, message)
    await expect(input).toHaveValue('Independent Research draft')
    await selectTaskMember(window, 'Lead')
    await expect(input).toHaveValue(message)
    await selectTaskMember(window, 'Research')
    await expect(input).toHaveValue('Independent Research draft')
  })

  test('a rejection refreshes the composer when returning before the send settles', { annotation: { type: 'acceptance', description: "{\"caseId\":\"teams.tasks.pending-rejection\",\"evidence\":\"ui\",\"mode\":\"none\",\"variant\":{}}" } }, async ({ electronApp, window }) => {
    await openTeamWorkbench(electronApp, window, { sendFailure: true })
    const room = await openTaskConversation(window)
    const message = 'Restore this after a quick round trip'
    const input = room.locator('textarea')
    await input.fill(message)
    await input.press('Enter')
    await selectTaskMember(window, 'Research')
    await selectTaskMember(window, 'Lead')
    await expect(input).toHaveValue('')
    await rejectLeadSend(electronApp, message)
    await expect(input).toHaveValue(message)
  })

  for (const kind of ['im', 'run'] as const) {
    test(`${kind} history is inspectable and only a selected run can be continued`, { annotation: { type: 'acceptance', description: JSON.stringify({ caseId: 'teams.tasks.readonly-kind', evidence: 'ui', mode: 'none', variant: { kind } }) } }, async ({ electronApp, window }) => {
      await openTeamWorkbench(electronApp, window, { readonlyKind: kind, allowCreate: true, withDecision: kind === 'im' })
      const taskPanel = window.getByRole('region', { name: 'Task details', exact: true })
      await expect(taskPanel.locator('textarea')).toHaveCount(0)
      await taskPanel.getByRole('button', { name: /^Collaboration record/ }).click()
      await expect(taskPanel.getByRole('article').filter({ hasText: 'Evidence from source' }).first()).toBeVisible()
      await expect(taskPanel.locator('textarea')).toHaveCount(0)
      await taskPanel.getByRole('button', { name: 'Product research', exact: true }).click()
      const target = { teamId: 'render-team', epochId: 'epoch-0', appId: 'research' }
      if (kind === 'im') {
        await expect(taskPanel.getByRole('button', { name: 'Open conversation', exact: true })).toHaveCount(0)
        await expect(taskPanel.getByRole('button', { name: 'End task', exact: true })).toHaveCount(0)
        const conversationId = buildTeamSessionKey(target.appId, target.teamId, target.epochId)
        await electronApp.evaluate(({ ipcMain, BrowserWindow }, id) => {
          const stops: unknown[] = []
          ;(globalThis as any).imMemberStops = stops
          ipcMain.removeHandler('team:stop-member')
          ipcMain.handle('team:stop-member', (_event, input) => {
            stops.push(input)
            return stops.length === 1 ? { success: true, data: { ok: false, stopped: false } }
              : { success: true, data: { ok: true, stopped: true } }
          })
          ipcMain.removeHandler('app:chat-session-state')
          ipcMain.handle('app:chat-session-state', (_event, _appId, key) => ({
            success: true, data: { isActive: key === id && stops.length < 2, thoughts: [] },
          }))
          for (const view of BrowserWindow.getAllWindows()) view.webContents.send('agent:turn-start', { spaceId: 'halo-temp', conversationId: id })
        }, conversationId)
        await taskPanel.getByRole('region', { name: 'Team scene' }).getByRole('button', { name: /^Research · / }).click()
        await taskPanel.getByRole('button', { name: 'Execution record', exact: true }).click()
        await expect(taskPanel.locator('textarea')).toHaveCount(0)
        await expect(taskPanel.getByRole('button', { name: 'End task', exact: true })).toHaveCount(0)
        const stop = taskPanel.getByRole('button', { name: 'Stop generation', exact: true })
        await stop.click()
        await expect(taskPanel.getByRole('alert').filter({ hasText: 'Could not stop this execution. Please try again.' })).toBeVisible()
        await expect(taskPanel.getByRole('heading', { name: 'Current execution' })).toBeVisible()
        await stop.click()
        await expect(stop).toHaveCount(0)
        await expect(taskPanel.getByRole('heading', { name: 'Current execution' })).toHaveCount(0)
        expect(await electronApp.evaluate(() => (globalThis as any).imMemberStops)).toEqual([target, target])
        await taskPanel.getByRole('button', { name: 'Collaboration record', exact: true }).click()
        await taskPanel.getByRole('button', { name: 'Product research', exact: true }).click()
      }
      await taskPanel.getByRole('button', { name: kind === 'im' ? 'View conversation' : 'Open conversation', exact: true }).click()
      await openHomepageTeamGroup(window)
      const group = window.getByRole('button', { name: kind === 'im' ? /^IM tasks 1\b/ : /^Scheduled tasks 2\b/ })
      await expect(group).toHaveAttribute('aria-expanded', 'false')
      if (kind === 'im') await expect(group.locator('.pulse-dot-waiting')).toHaveCount(1)
      await group.click()
      await expect(group).toHaveAttribute('aria-expanded', 'true')
      await expect(group.locator('.pulse-dot')).toHaveCount(0)
      if (kind === 'run') await expect(window.getByRole('button', { name: /^Work toward the team goal · .*\d+:\d{2}/ })).toBeVisible()
      const task = window.getByRole('button', { name: 'Product research', exact: true })
      await expect(task).toBeVisible()
      await group.click()
      await expect(task).toHaveCount(0)
      await window.keyboard.press(process.platform === 'darwin' ? 'Meta+k' : 'Control+k')
      const search = window.getByPlaceholder(/^Search conversations, files, tasks/)
      await search.fill('Product research')
      // The full-text search action already contains the query before team results arrive.
      await search.locator('../..').getByRole('button').filter({
        has: window.getByText('Product research', { exact: true }), hasText: 'Workbench review',
      }).click()
      await expect(search).toHaveCount(0)
      await expect(group).toHaveAttribute('aria-expanded', 'true')
      await expect(task).toBeInViewport()
      for (const theme of ['dark', 'light'] as const) {
        await setTheme(window, theme)
        await window.screenshot({ path: test.info().outputPath(`team-jump-${kind}-${theme}.png`), animations: 'disabled' })
      }
      await group.click()
      await expect(task).toHaveCount(0)
      await group.click()
      await task.click()
      if (kind === 'im') {
        const room = window.getByRole('region', { name: 'Conversation', exact: true })
        await expect(room.getByText('Please research this product.', { exact: true })).toBeVisible()
        const notice = room.getByText('This conversation is view-only. Please reply in IM.', { exact: true })
        await expect(room.getByText('Approve the research scope?', { exact: true }).first()).toBeVisible()
        await expect(room.getByText('Approve scope', { exact: true })).toHaveCount(0)
        await captureTeamView(window, 'im-history', notice)
        for (const name of ['Lead', 'Research', 'Remote Analyst']) {
          await selectTaskMember(window, name)
          await expect(notice).toBeVisible()
          await expect(room.getByRole('textbox')).toHaveCount(0)
          await expect(room.getByRole('button', { name: 'Stop generation', exact: true })).toHaveCount(0)
        }
        const remote = { ...target, appId: 'remote' }
        await electronApp.evaluate(({ BrowserWindow }, conversationId) => {
          for (const view of BrowserWindow.getAllWindows()) view.webContents.send('agent:turn-start', { spaceId: 'halo-temp', conversationId })
        }, buildTeamSessionKey(remote.appId, remote.teamId, remote.epochId))
        const stop = room.getByRole('button', { name: 'Stop generation', exact: true })
        await expect(stop).toBeVisible()
        await selectTaskMember(window, 'Research')
        await expect(stop).toHaveCount(0)
        await selectTaskMember(window, 'Remote Analyst')
        await expect(room.getByRole('textbox')).toHaveCount(0)
        await stop.click()
        await expect(stop).toHaveCount(0)
        await expect(notice).toBeVisible()
        expect(await electronApp.evaluate(() => (globalThis as any).imMemberStops)).toEqual([target, target, remote])
        expect(await electronApp.evaluate(() => (globalThis as any).workbenchSubmission)).toEqual({ opened: [], sent: [] })
      } else {
        const room = window.getByRole('region', { name: 'Conversation', exact: true })
        await expect(room.getByText('Yesterday’s research report.', { exact: true })).toBeVisible()
        await expect(room.getByText('Today’s release report.', { exact: true })).toHaveCount(0)
        const message = 'Explain yesterday’s figures without publishing again.'
        const input = room.locator('textarea')
        await input.fill(message)
        await input.press('Enter')
        await expect.poll(() => electronApp.evaluate(() => (globalThis as any).workbenchSubmission))
          .toEqual({ opened: [], sent: [{ appId: 'lead', epochId: 'epoch-0', message }] })
      }
    })
  }

  test('a viewer without owned members can inspect teammate work but cannot send', { annotation: { type: 'acceptance', description: "{\"caseId\":\"teams.tasks.observer-only\",\"evidence\":\"ui\",\"mode\":\"none\",\"variant\":{}}" } }, async ({ electronApp, window }) => {
    await openTeamWorkbench(electronApp, window, { ownCount: 0 })
    const room = await openTaskConversation(window)
    for (const name of ['Lead', 'Research', 'Remote Analyst']) {
      await selectTaskMember(window, name)
      await expect(taskMemberRail(window).getByRole('button', { pressed: true })).toHaveAccessibleName(/Read-only$/)
      await expect(room.getByText(/Only (Teammate|Taylor) can send messages\./)).toBeVisible()
      await expect(room.getByRole('textbox')).toHaveCount(0)
    }
    await taskMemberRail(window).getByRole('button', { name: /View team progress$/ }).click()
    await expect(window.getByRole('heading', { name: 'Product research' }).first()).toBeVisible()
  })

  test('a manually assembled standing team needs no standing goal', { annotation: { type: 'acceptance', description: JSON.stringify({ caseId: 'teams.tasks.optional-goal', evidence: 'ui', mode: 'none', variant: {} }) } }, async ({ electronApp, window }) => {
    await openTeamWorkbench(electronApp, window, { goalFreeCreation: true })
    // The task panel opens beside the list; close it, then leave the team.
    await window.getByRole('button', { name: 'Close details', exact: true }).click()
    await window.getByRole('button', { name: 'Back to teams', exact: true }).click()
    await window.getByRole('button', { name: 'New team', exact: true }).click()
    const dialog = window.getByRole('dialog', { name: 'New team', exact: true })
    await dialog.getByPlaceholder('e.g. Competitor Analysis Team').fill('Flexible team')
    await expect(dialog.getByText('Goal (optional)', { exact: true })).toBeVisible()
    await dialog.getByRole('button', { name: 'Add a digital human', exact: true }).click()
    await window.getByRole('button', { name: /^Research/ }).click()
    const submit = dialog.getByRole('button', { name: 'Create', exact: true }).and(dialog.locator(':scope > div > button'))
    await expect(submit).toHaveCount(1)
    await submit.click()
    await expect(dialog).toHaveCount(0)
    const inputs = await electronApp.evaluate(() => (globalThis as any).goalFreeTeamCreationInputs)
    expect(inputs).toEqual([expect.objectContaining({ name: 'Flexible team', goal: '', memberSourcing: 'manual', members: [{ appId: 'research' }] })])
    await expect(window.getByTitle('View team goal', { exact: true })).toHaveCount(0)
  })

  test('a joined member cannot end work remotely even when they started it', ui('teams.tasks.end-unfinished'), async ({ electronApp, window }) => {
    await window.evaluate(() => localStorage.setItem('halo-team-chat-seen', JSON.stringify({ state: { since: Date.now() - 7_200_000, seen: {} } })))
    await openTeamWorkbench(electronApp, window, { endable: 'joined', remoteLead: true })
    const panel = window.getByRole('region', { name: 'Task details', exact: true })
    const endTask = panel.getByRole('button', { name: 'End task', exact: true })
    await window.getByRole('button', { name: /Survey partner pricing/ }).click()
    await expect(panel.getByRole('heading', { name: 'Survey partner pricing' })).toBeVisible()
    await expect(endTask).toHaveCount(0)
    await window.getByRole('button', { name: /Stalled draft 7/ }).click()
    await expect(panel.getByRole('heading', { name: 'Stalled draft 7' })).toBeVisible()
    await expect(endTask).toHaveCount(0)
    await window.getByRole('button', { name: 'Tasks', exact: true }).first().click()
    const notice = window.getByText('Workbench review · Ended by Taylor', { exact: true })
    for (const theme of ['dark', 'light'] as const) {
      await setTheme(window, theme)
      await expect(notice).toBeVisible()
      await window.screenshot({ path: test.info().outputPath(`team-end-notice-${theme}.png`), animations: 'disabled' })
    }
  })

  test('the host can check cleanup without ending the task twice', ui('teams.tasks.end-unfinished'), async ({ electronApp, window }) => {
    await openTeamWorkbench(electronApp, window, { endable: 'lost-receipt' })
    const panel = window.getByRole('region', { name: 'Task details', exact: true })
    const endTask = panel.getByRole('button', { name: 'End task', exact: true })
    await window.getByRole('button', { name: /Stalled draft 7/ }).click()
    await endTask.click()
    await window.getByRole('alertdialog').getByRole('button', { name: 'End task', exact: true }).click()
    await expect(panel).toContainText('Ended by me')
    await expect(endTask).toHaveCount(0)
    await electronApp.evaluate(() => (globalThis as any).loseEndReceipt())
    const check = panel.getByRole('button', { name: 'Check again', exact: true })
    await expect(panel.getByRole('alert')).toContainText("The task ended, but we haven't received confirmation from the team host.")
    await expect(panel).not.toContainText('Could not end this task')
    await captureTeamView(window, 'joined-end-check', check)
    await check.click()
    await expect(panel.getByRole('alert')).toHaveCount(0)
    await expect(panel).toContainText('Ended by me')
    await expect(endTask).toHaveCount(0)
  })

  test('idle work opens a step at a time and can be ended, naming who started it', { annotation: { type: 'acceptance', description: JSON.stringify({ caseId: 'teams.tasks.end-unfinished', evidence: 'ui', mode: 'none', variant: {} }) } }, async ({ electronApp, window }) => {
    await openTeamWorkbench(electronApp, window, { endable: true })
    const stopped = window.locator('section').filter({ has: window.getByRole('button', { name: /^Idle/ }) })
    await expect(stopped.getByRole('button', { name: /Stalled draft 7/ })).toBeVisible()
    await expect(stopped.getByRole('button', { name: /Stalled draft 11/ })).toHaveCount(0)
    await stopped.getByRole('button', { name: /^View \d+ more$/ }).click()
    await expect(stopped.getByRole('button', { name: /Stalled draft 11/ })).toBeVisible()
    await stopped.getByRole('button', { name: 'Show less', exact: true }).click()
    await expect(stopped.getByRole('button', { name: /Stalled draft 11/ })).toHaveCount(0)
    const ended = window.getByRole('button', { name: /Archive the old wiki/ })
    await expect(ended).toContainText('Ended by Taylor')

    await stopped.getByRole('button', { name: /Survey partner pricing/ }).click()
    const panel = window.getByRole('region', { name: 'Task details', exact: true })
    const endTask = panel.getByRole('button', { name: 'End task', exact: true })
    await expect(panel.getByRole('heading', { name: 'Survey partner pricing', exact: true })).toBeVisible()
    await expect(panel).toContainText('Idle')
    await expect(panel).not.toContainText('Stopped partway')
    await expect(panel).not.toContainText('Needs you to continue')
    await expect(panel).not.toContainText('Did their part')
    await expect(endTask).toHaveCount(1)
    await captureTeamView(window, 'end-task', endTask)
    await endTask.click()
    const confirm = window.getByRole('alertdialog')
    await expect(confirm).toContainText('Taylor started this task')
    await window.screenshot({ path: test.info().outputPath('team-end-task-confirm.png') })
    await confirm.getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect(confirm).toHaveCount(0)
    await expect(stopped.getByRole('button', { name: /Survey partner pricing/ })).toBeVisible()
    await endTask.click()
    await confirm.getByRole('button', { name: 'End task', exact: true }).click()
    await expect(confirm).toHaveCount(0)
    const completed = window.locator('section').filter({ has: window.getByRole('button', { name: /^Completed/ }) })
    await expect(completed.getByRole('button', { name: /Survey partner pricing/ })).toContainText('Ended by me')
    await expect(endTask).toHaveCount(0)
    await expect(window.getByText(/’s summary$/)).toHaveCount(0)
    await window.screenshot({ path: test.info().outputPath('team-end-task-ended.png') })
    await openHomepageTeam(window)
    await window.getByRole('button', { name: /^\d+ more$/ }).click()
    await window.getByRole('button', { name: 'Archive the old wiki', exact: true }).click()
    const status = taskMemberRail(window).locator('.member-rail-status')
    await expect(status).toContainText('Ended manually')
    await captureTeamView(window, 'ended-rail', status)
    await window.getByRole('button', { name: 'Publish pricing', exact: true }).click()
    await expect(status).toContainText('Completed')
    await expect(status).toContainText('1/1')
    await captureTeamView(window, 'completed-rail', status)
  })
})
