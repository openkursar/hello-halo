import { expect, type Locator, type Page } from '@playwright/test'

export function replyUsageDetails(page: Page) {
  return page.getByRole('tooltip').filter({ has: page.getByRole('heading', { name: 'Usage this turn', exact: true }) })
}

export async function expectSpaceUsageCalls(page: Page, question: string, count: number, tokens: number) {
  const dialog = page.getByRole('dialog', { name: question.slice(0, 32) })
  await expect(dialog).toContainText('Space chat')
  await expect(dialog.getByRole('heading', { name: `${count} model calls`, exact: true })).toBeVisible()
  const calls = dialog.getByRole('button', { name: /^Request \d+ ·/ })
  await expect(calls).toHaveCount(count)
  for (let i = 0; i < count; i++) {
    await expect(calls.nth(i)).toHaveAccessibleName(new RegExp(`^Request ${i + 1} · .* · Succeeded · .* · ${tokens} tokens(?: · |$)`))
    await expect(calls.nth(i)).toContainText(`${tokens} tokens`)
    await expect(calls.nth(i)).toContainText('Succeeded')
  }
  return dialog
}

export function usageFigure(details: Locator, label: string) {
  return details.getByText(label, { exact: true }).and(details.locator('dt')).locator('..').locator('dd')
}

export async function expectUsageTotal(details: Locator, value: number) {
  await expect(usageFigure(details, 'Total')).toHaveText(`${value.toLocaleString('en-US')} tokens`)
}
