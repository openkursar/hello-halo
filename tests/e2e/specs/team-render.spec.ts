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
import { navigateToApps, setTheme } from '../fixtures/helpers'
import type { Page } from '@playwright/test'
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

  async function openHomepageTeam(window: Page) {
    await window.getByRole('button', { name: 'Conversation', exact: true }).first().click()
    await openHomepageTeamGroup(window)
  }

  test('homepage task identity, drafts and old-entry navigation stay together', { annotation: { type: 'acceptance', description: JSON.stringify({ caseId: 'teams.tasks.homepage', evidence: 'ui', mode: 'none', variant: { entry: 'desktop', width: 'wide' } }) } }, async ({ electronApp, window }) => {
    await openTeamWorkbench(electronApp, window, { remoteLead: true })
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
    const labels = () => rail.getByRole('button').evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-label')).filter(Boolean))
    const order = await labels()
    await selectTaskMember(window, 'Research')
    expect(await labels()).toEqual(order)
    const input = room.locator('textarea')
    const selectorBounds = await rail.boundingBox()
    const inputBounds = await input.boundingBox()
    expect(selectorBounds!.y).toBeLessThan(inputBounds!.y)
    expect(inputBounds!.y - selectorBounds!.y).toBeLessThan(200)
    await input.fill('Product task draft')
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
  })

  test('a new team conversation opens without task onboarding', { annotation: { type: 'acceptance', description: JSON.stringify({ caseId: 'teams.tasks.conversation-entry', evidence: 'ui', mode: 'none', variant: { entry: 'desktop', width: 'wide' } }) } }, async ({ electronApp, window }) => {
    await openTeamWorkbench(electronApp, window, { allowCreate: true })
    await openHomepageTeam(window)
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
    await taskMemberRail(window).getByRole('button', { name: /^Remote\ Analyst( · |$)/ }).click()
    // A teammate's digital human is read in place, and its card says whose it is.
    await expect(room.getByRole('textbox')).toHaveCount(0)
    await expect(taskMemberRail(window).getByRole('button', { name: /^Remote Analyst · .*Taylor’s digital human · Read-only$/ })).toHaveAttribute('aria-pressed', 'true')
    await expect(room.getByRole('button', { name: 'Sent a message to Research', exact: true })).toBeVisible()
  })

  test('a rejected send restores the draft after switching members', { annotation: { type: 'acceptance', description: "{\"caseId\":\"teams.tasks.send-rejected\",\"evidence\":\"ui\",\"mode\":\"none\",\"variant\":{}}" } }, async ({ electronApp, window }) => {
    await openTeamWorkbench(electronApp, window, { sendFailure: true })
    const room = await openTaskConversation(window)
        await room.locator('textarea').fill('Keep this message if delivery fails')
    await room.locator('textarea').press('Enter')
    await selectTaskMember(window, 'Research')
    await expect(room.locator('textarea')).toHaveValue('')
    await window.waitForTimeout(750)
    await selectTaskMember(window, 'Lead')
    await expect(room.locator('textarea')).toHaveValue('Keep this message if delivery fails')
  })

  test('a rejection refreshes the composer when returning before the send settles', { annotation: { type: 'acceptance', description: "{\"caseId\":\"teams.tasks.pending-rejection\",\"evidence\":\"ui\",\"mode\":\"none\",\"variant\":{}}" } }, async ({ electronApp, window }) => {
    await openTeamWorkbench(electronApp, window, { sendFailure: true, sendFailureDelay: 1500 })
    const room = await openTaskConversation(window)
        await room.locator('textarea').fill('Restore this after a quick round trip')
    await room.locator('textarea').press('Enter')
    await selectTaskMember(window, 'Research')
    await selectTaskMember(window, 'Lead')
    await expect(room.locator('textarea')).toHaveValue('')
    await expect(room.locator('textarea')).toHaveValue('Restore this after a quick round trip')
  })

  // The team page only watches: an IM chat is answered in its IM app, while a run is
  // continued in place, so only the run offers its conversation.
  for (const kind of ['im', 'run'] as const) {
    test(`${kind} history stays out of editable conversations`, { annotation: { type: 'acceptance', description: JSON.stringify({ caseId: "teams.tasks.readonly-kind", evidence: "ui", mode: "none", variant: { kind } }) } }, async ({ electronApp, window }) => {
      await openTeamWorkbench(electronApp, window, { readonlyKind: kind })
      const taskPanel = window.getByRole('region', { name: 'Task details', exact: true })
      await expect(taskPanel.locator('textarea')).toHaveCount(0)
      if (kind === 'im') {
        await expect(taskPanel.getByRole('button', { name: 'Open conversation', exact: true })).toHaveCount(0)
        await expect(taskPanel.getByText('Reply in IM', { exact: true }).filter({ visible: true })).toHaveCount(1)
      } else {
        await expect(taskPanel.getByRole('button', { name: 'Open conversation', exact: true })).toBeVisible()
      }
      await expect(taskPanel.getByRole('button', { name: /^Collaboration record/ })).toBeVisible()
    })
  }

  test('a viewer without owned members can inspect teammate work but cannot send', { annotation: { type: 'acceptance', description: "{\"caseId\":\"teams.tasks.observer-only\",\"evidence\":\"ui\",\"mode\":\"none\",\"variant\":{}}" } }, async ({ electronApp, window }) => {
    await openTeamWorkbench(electronApp, window, { ownCount: 0 })
    const room = await openTaskConversation(window)
    await expect(room.getByRole('textbox')).toHaveCount(0)
    await expect(taskMemberRail(window).getByRole('button', { name: /Read-only$/ }).first()).toBeVisible()
    await taskMemberRail(window).getByRole('button', { name: /^Team progress/ }).click()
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

  test('stopped work opens a step at a time and can be ended, naming who started it', { annotation: { type: 'acceptance', description: JSON.stringify({ caseId: 'teams.tasks.end-unfinished', evidence: 'ui', mode: 'none', variant: {} }) } }, async ({ electronApp, window }) => {
    await openTeamWorkbench(electronApp, window, { endable: true })
    const stopped = window.locator('section').filter({ has: window.getByRole('button', { name: /^Not in progress/ }) })
    await expect(stopped.getByRole('button', { name: /Stalled draft 7/ })).toBeVisible()
    await expect(stopped.getByRole('button', { name: /Stalled draft 11/ })).toHaveCount(0)
    await stopped.getByRole('button', { name: /^View \d+ more$/ }).click()
    await expect(stopped.getByRole('button', { name: /Stalled draft 11/ })).toBeVisible()
    await stopped.getByRole('button', { name: 'Show less', exact: true }).click()
    await expect(stopped.getByRole('button', { name: /Stalled draft 11/ })).toHaveCount(0)
    const ended = window.getByRole('button', { name: /Archive the old wiki/ })
    await expect(ended).toContainText('Ended by Taylor')

    await stopped.getByRole('button', { name: /Survey partner pricing/ }).click()
    const endTask = window.getByRole('button', { name: 'End task', exact: true })
    const onStatusLine = () => endTask.evaluate(button => button.parentElement?.textContent?.includes('Stopped partway') ?? false)
    await expect(endTask).toBeVisible()
    expect(await onStatusLine()).toBe(true)
    await expect(window.locator('section[data-tone]').first().getByRole('button', { name: 'End task' })).toHaveCount(0)
    await expect(window.getByRole('button', { name: 'More actions' })).toHaveCount(0)
    for (const theme of ['light', 'dark'] as const) {
      await setTheme(window, theme)
      await window.setViewportSize({ width: 1440, height: 1000 })
      await window.waitForTimeout(400)
      await window.screenshot({ path: `tests/e2e/results/team-end-task-${theme}.png` })
      await window.setViewportSize({ width: 390, height: 844 })
      await expect(endTask).toBeVisible()
      expect(await onStatusLine()).toBe(true)
      expect(await window.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true)
      await window.screenshot({ path: `tests/e2e/results/team-end-task-${theme}-mobile.png` })
    }
    await window.setViewportSize({ width: 1440, height: 1000 })
    await endTask.click()
    const confirm = window.getByRole('alertdialog')
    await expect(confirm).toContainText('Taylor started this task')
    await window.screenshot({ path: 'tests/e2e/results/team-end-task-confirm.png' })
    await confirm.getByRole('button', { name: 'End task', exact: true }).click()
    await expect(confirm).toHaveCount(0)
    const completed = window.locator('section').filter({ has: window.getByRole('button', { name: /^Completed/ }) })
    await expect(completed.getByRole('button', { name: /Survey partner pricing/ })).toContainText('Ended by me')
    await expect(endTask).toHaveCount(0)
    await expect(window.getByText(/’s summary$/)).toHaveCount(0)
    await window.screenshot({ path: 'tests/e2e/results/team-end-task-ended.png' })
  })
})
