import { test, expect } from '../fixtures/electron'
import { test as liveTest, hasApiKey } from '../fixtures/electron-with-app'
import { navigateToApps } from '../fixtures/helpers'
import {
  test as automationTest, openAutomation, openAutomationProcess, readAutomationTranscript,
  startAutomation, waitForAutomationResult,
} from '../fixtures/acceptance-automation'
import { modelTool } from '../fixtures/acceptance-model'

test.describe('Automation Run — entry points (UI only)', () => {
  test('digital-humans view is reachable from the Studio/Apps card', async ({ window }) => {
    await navigateToApps(window)
    await expect(window.getByRole('heading', { name: /^My Digital Humans/ })).toBeVisible()
    await window.screenshot({ path: 'tests/e2e/results/automation-digital-humans.png' })
  })

  test('digital-humans view shows either an empty state or a run surface', async ({ window }) => {
    await navigateToApps(window)
    await expect(window.getByRole('textbox', { name: 'Search digital humans' })).toBeVisible()
    const empty = window.getByRole('heading', { name: 'No digital humans yet', exact: true })
    await expect(empty.or(window.locator('article')).first()).toBeVisible()
    await window.screenshot({ path: 'tests/e2e/results/automation-run-surface.png' })
  })
})

automationTest('run-detail (View process) opens when a finished run exists', async ({ window, model, automation }) => {
  automationTest.setTimeout(90000)
  const summary = 'Completed date format review.'
  model.respond(request => request.toolResults.some(result => result.id === 'date-review' && !result.error)
    ? { text: summary }
    : { tools: [modelTool(request, 'report_to_user', { type: 'run_complete', message: summary }, 'date-review')] })
  await openAutomation(window, automation)
  const run = await startAutomation(window, automation.appId)
  await waitForAutomationResult(window, automation.appId, run.runId, 'ok')
  await openAutomationProcess(window, automation.appId, run.runId)
  await expect(window.getByText(`Run ${run.runId.slice(0, 8)}`, { exact: true })).toBeVisible()
  await expect(window.locator('.message-assistant [data-message-content]').last()).toContainText(summary)
  await expect(window.getByPlaceholder('Reply to continue this run...', { exact: true })).toBeEditable()
  await window.screenshot({ path: 'tests/e2e/results/automation-run-detail.png' })
})

liveTest.describe('Automation Run — live trigger + mid-run injection', () => {
  liveTest.setTimeout(120000)
  liveTest.skip(!hasApiKey() && !process.env.HALO_TEST_OAUTH_SOURCE, 'Requires a live automation model')

  liveTest('user can trigger a run, watch it live, and inject a supplement', async ({ window, seededApp }) => {
    await navigateToApps(window)
    await window.getByText(seededApp.name, { exact: true }).click()
    await window.getByRole('button', { name: 'Work activity', exact: true }).click()
    const run = await startAutomation(window, seededApp.appId)
    await openAutomationProcess(window, seededApp.appId, run.runId)
    await expect(window.getByText('Running — live', { exact: true })).toBeVisible()
    const input = window.getByPlaceholder('Add a message to guide this run...', { exact: true })
    const supplement = 'Please double-check the date format before finishing.'
    await input.fill(supplement)
    await input.press('Enter')
    await expect(input).toHaveValue('')
    await expect.poll(async () => (await readAutomationTranscript(window, seededApp.appId, run.runId))
      .filter(message => message.role === 'user' && message.content.includes(supplement))).toHaveLength(1)
    await expect(window.getByRole('alert').filter({ hasText: 'Your message was not sent' })).toHaveCount(0)
    await window.screenshot({ path: 'tests/e2e/results/automation-run-inject.png' })
  })
})
