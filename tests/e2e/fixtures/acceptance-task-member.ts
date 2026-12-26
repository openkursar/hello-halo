import { expect, type Page } from '@playwright/test'

export async function selectTaskMember(page: Page, appId: string, name: string) {
  const members = page.getByRole('group', { name: 'Team members', exact: true })
  await members.getByRole('button', { name: /^All \d+ members/ }).click()
  const panel = page.getByRole('dialog', { name: 'All members', exact: true })
  await panel.getByRole('button').filter({ has: page.getByText(name, { exact: true }) }).click()
  const room = page.getByRole('region', { name: 'Conversation', exact: true })
  await expect(room.locator(`[data-app-id="${appId}"][aria-pressed="true"]`)).toBeVisible()
  return room
}
