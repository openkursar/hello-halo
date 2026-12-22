import { test, expect } from '../fixtures/people'
import { waitForHomePage } from '../fixtures/helpers'

test.setTimeout(60000)
const taskTitle = 'Confirm launch date'
test.use({ peopleCount: 2, waitingTeamTask: taskTitle })

test('Tasks opens the team conversation at the member’s pending decision', { annotation: { type: 'acceptance', description: '{"caseId":"notifications.attention.team","evidence":"app-e2e","mode":"none","variant":{}}' } }, async ({ window }) => {
  await waitForHomePage(window)
  const homeEntry = () => window.evaluate(async () => {
    const result = await globalThis.window.halo.teamListNativeTasks({ spaceId: 'halo-temp', epochIds: ['launch-decision'] })
    return result.data?.items
  })
  expect(await homeEntry()).toEqual([])
  await window.getByRole('button', { name: /^Tasks/ }).click()

  const panel = window.getByRole('button', { name: 'Close', exact: true }).locator('../..').filter({ has: window.getByText('Tasks', { exact: true }) })
  const title = panel.getByRole('paragraph').and(window.getByText(taskTitle, { exact: true }))
  await expect(title).toBeVisible()
  await expect(title.locator('../..').getByText('Decision team · Needs your reply', { exact: true })).toBeVisible()

  await title.click()
  await expect(window.getByRole('banner').getByText(taskTitle, { exact: true })).toBeVisible()
  const conversation = window.getByRole('region', { name: 'Conversation', exact: true })
  const members = conversation.getByRole('group', { name: 'Team members', exact: true })
  await expect(members.getByRole('button', { pressed: true })).toHaveAccessibleName(/^person-000 · .*Waiting for you/)
  const answer = conversation.getByRole('textbox', { name: 'Approve the launch date?', exact: true })
  await expect(answer).toBeEditable()
  await expect(answer).toBeFocused()
  await answer.fill('Yes, please proceed.')
  await conversation.getByRole('button', { name: 'Submit and continue this work', exact: true }).click()
  await expect(conversation.getByText('Your response: Yes, please proceed.', { exact: true })).toBeVisible()
  await expect(answer).toHaveCount(0)
  if (!await panel.isVisible()) await window.getByRole('button', { name: /^Tasks/ }).click()
  await expect(panel).toBeVisible()
  await expect(title).toHaveCount(0, { timeout: 10000 })
  expect(await homeEntry()).toEqual([])
})
