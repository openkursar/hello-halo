import { test, expect } from '../fixtures/people'
import { waitForHomePage } from '../fixtures/helpers'

test.setTimeout(60000)
const taskTitle = 'Confirm launch date'
test.use({ peopleCount: 2, waitingTeamTask: taskTitle })

test('Tasks opens the team conversation at the member’s pending decision', { annotation: { type: 'acceptance', description: '{"caseId":"notifications.attention.team","evidence":"app-e2e","mode":"none","variant":{}}' } }, async ({ window }) => {
  await waitForHomePage(window)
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
})
