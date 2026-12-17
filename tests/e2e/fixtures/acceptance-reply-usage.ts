import { expect, type Locator, type Page } from '@playwright/test'

export function replyUsageDetails(page: Page) {
  return page.getByRole('tooltip').filter({ has: page.getByRole('heading', { name: 'Usage this turn', exact: true }) })
}

export function usageFigure(details: Locator, label: string) {
  return details.getByText(label, { exact: true }).and(details.locator('dt')).locator('..').locator('dd')
}

export async function expectUsageTotal(details: Locator, value: number) {
  await expect(usageFigure(details, 'Total')).toHaveText(`${value.toLocaleString('en-US')} tokens`)
}
