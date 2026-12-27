import { test, expect } from '../fixtures/people'
import { navigateToApps, setTheme } from '../fixtures/helpers'

test.setTimeout(60000)

test('directory search, bounded pages, return state and dedicated coordinator settings use real persisted data', { annotation: { type: 'acceptance', description: '{"caseId":"people.directory.browse","evidence":"app-e2e","mode":"none","variant":{}}' } }, async ({ window }) => {
  await navigateToApps(window)
  const search = window.getByRole('textbox', { name: 'Search digital humans' })
  await expect(search).toBeVisible()
  await expect(window.locator('article')).toHaveCount(24)
  const coordinator = window.getByRole('button', { name: 'System coordinator', exact: true })
  await expect(coordinator).toBeVisible()
  await coordinator.click()
  await window.getByRole('button', { name: 'Capabilities and settings', exact: true }).click()
  await expect(window.locator('#settings-group-identity input[type="text"]').first()).toHaveValue('System coordinator')
  await window.getByRole('button', { name: 'All digital humans', exact: true }).click()
  await search.fill('Evidence team')
  await expect(window.locator('article')).toHaveCount(2)
  await expect(window.getByRole('button', { name: 'System coordinator', exact: true })).toBeVisible()
  await window.getByRole('button', { name: 'Analyst 000', exact: true }).click()
  await expect(window.getByRole('button', { name: 'Run now', exact: true })).toBeEnabled()
  await window.getByRole('button', { name: 'All digital humans', exact: true }).click()
  await expect(search).toHaveValue('Evidence team')
  await search.fill('')
  await expect(window.getByText('Page 1 of 3', { exact: true })).toBeVisible()
  await expect(window.locator('article')).toHaveCount(24)
  const firstPage = await window.locator('article').getByRole('heading', { level: 2 }).allTextContents()
  await window.getByRole('button', { name: 'Next page', exact: true }).click()
  await expect(window.getByText('Page 2 of 3', { exact: true })).toBeVisible()
  await expect(window.locator('article')).toHaveCount(24)
  await expect.poll(async () => {
    const names = await window.locator('article').getByRole('heading', { level: 2 }).allTextContents()
    return names.length === 24 && names.every(name => !firstPage.includes(name))
  }).toBe(true)
  await window.screenshot({ path: 'tests/e2e/results/people-directory-list.png' })
})

test('inbox includes dedicated coordinators, pages requests, and retains unsent decision drafts', { annotation: { type: 'acceptance', description: '{"caseId":"people.decisions.draft","evidence":"app-e2e","mode":"none","variant":{}}' } }, async ({ window }) => {
  await navigateToApps(window)
  await window.getByRole('button', { name: /^Handle all/ }).click()
  await expect(window.locator('article')).toHaveCount(30)
  await window.getByRole('button', { name: 'Load more requests', exact: true }).click()
  await expect(window.locator('article')).toHaveCount(34)
  await expect(window.getByRole('button', { name: 'System coordinator', exact: true })).toBeVisible()
  const first = window.locator('article').first()
  const draft = first.getByRole('textbox')
  await draft.fill('Preserve this decision draft')
  await first.getByRole('button', { name: 'Analyst 000', exact: true }).click()
  await expect(window.getByRole('textbox').filter({ hasText: 'Preserve this decision draft' })).toHaveCount(1)
  await window.getByRole('button', { name: 'Return to requests', exact: true }).click()
  await expect(window.locator('article').first().getByRole('textbox')).toHaveValue('Preserve this decision draft')
})

test('the saved answer warns in the selected language before a manual retry', {
  annotation: { type: 'acceptance', description: JSON.stringify({ caseId: 'people.decisions.retry-warning', evidence: 'app-e2e', mode: 'none', variant: {} }) },
}, async ({ window }, info) => {
  await window.evaluate(() => localStorage.setItem('halo-locale', 'zh-CN'))
  await window.reload()
  const skip = window.getByRole('button', { name: '暂时跳过', exact: true })
  const people = window.getByRole('button', { name: '数字人', exact: true }).first()
  await expect(skip.or(people).first()).toBeVisible()
  if (await skip.isVisible()) await skip.click()
  await people.click()
  await window.getByRole('textbox', { name: '搜索数字人' }).fill('Analyst 001')
  await window.getByRole('button', { name: 'Analyst 001', exact: true }).click()
  await window.getByRole('button', { name: '工作动态', exact: true }).click()
  const card = window.locator('#activity-unconfirmed-delivery')
  await expect(card.getByRole('button', { name: '重试继续', exact: true })).toBeEnabled()
  await expect(card).toContainText('无法确认你的回答是否已被处理。重试前请先检查任务进展。')
  await expect(card).not.toContainText('Could not confirm whether')
  for (const theme of ['dark', 'light'] as const) {
    await setTheme(window, theme)
    await card.scrollIntoViewIfNeeded()
    await info.attach(`retry-${theme}`, { body: await card.screenshot({ animations: 'disabled' }), contentType: 'image/png' })
  }
})

test.describe('large directory and responsive detail', () => {
  test.use({ peopleCount: 200 })
  test('200 people and 34 requests remain bounded across themes and 320/375px', { annotation: { type: 'acceptance', description: "{\"caseId\":\"people.directory.scale\",\"evidence\":\"app-e2e\",\"mode\":\"none\",\"variant\":{}}" } }, async ({ window }) => {
    const errors: string[] = []
    window.on('pageerror', error => errors.push(error.message))
    await navigateToApps(window)
    for (const width of [1440, 375, 320]) {
      await window.setViewportSize({ width, height: width < 640 ? 812 : 1000 })
      for (const theme of ['light', 'dark'] as const) {
        await setTheme(window, theme)
        await expect(window.locator('article')).toHaveCount(24)
        const size = await window.evaluate(() => ({ content: document.documentElement.scrollWidth, viewport: document.documentElement.clientWidth }))
        expect(size.content).toBeLessThanOrEqual(size.viewport + 1)
        await window.screenshot({ path: `tests/e2e/results/people-directory-${width}-${theme}.png` })
      }
    }
    await window.getByRole('textbox', { name: 'Search digital humans' }).fill('Analyst 000')
    await window.getByRole('button', { name: 'Analyst 000', exact: true }).click()
    await expect(window.getByRole('button', { name: 'Run now', exact: true })).toBeEnabled()
    const size = await window.evaluate(() => ({ content: document.documentElement.scrollWidth, viewport: document.documentElement.clientWidth }))
    expect(size.content).toBeLessThanOrEqual(size.viewport + 1)
    await window.screenshot({ path: 'tests/e2e/results/people-detail-320-dark.png' })
    expect(errors).toEqual([])
  })
})
