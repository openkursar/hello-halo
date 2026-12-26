import type { Page } from '@playwright/test'
import type { HaloAPI } from '../../../src/preload'
import type { RegistrySource } from '../../../src/shared/store/store-types'
import { test, expect } from '../fixtures/electron'
import { navigateToSettings } from '../fixtures/helpers'
import { openRegistry, openRegistryInstall } from '../fixtures/acceptance-registry'

// This suite uses the live registry; a card from another source cannot prove SkillHub worked.
async function openSkillHub(window: Page) {
  await openRegistry(window, 'Skill')
  const sources = await window.evaluate(() => (window as unknown as { halo: HaloAPI }).halo.storeGetRegistries())
  expect(sources.success).toBe(true)
  expect((sources.data as RegistrySource[]).filter(source => source.enabled).map(source => source.id)).toEqual(['skillhub'])
  const cards = window.locator('div[role="button"]').filter({ has: window.getByText('Skill', { exact: true }) })
  await expect(cards.first()).toBeVisible({ timeout: 25000 })
  return cards
}

test.describe('SkillHub Registry', () => {
  test.setTimeout(60000)
  test('appears as an enabled registry in Settings', async ({ window }) => {
    await navigateToSettings(window)
    const registry = window.locator('#app-store').getByText('https://api.skillhub.cn', { exact: true }).locator('../..')
    await expect(registry.getByText(/^SkillHub \(/)).toBeVisible()
    await expect(registry.getByRole('switch')).toHaveAttribute('aria-checked', 'true')
    await window.screenshot({ path: 'tests/e2e/results/skillhub-registry-settings.png' })
  })
})

test.describe('SkillHub App Store Integration', () => {
  test.setTimeout(60000)
  test.use({ appStoreRegistries: ['official', 'mcp-official', 'smithery', 'claude-skills'].map(id => ({
    id, name: id, url: `https://disabled.invalid/${id}`, enabled: false, sourceType: 'halo' as const,
  })) })

  test('App Store opens and loads content', async ({ window }) => {
    const cards = await openSkillHub(window)
    await expect(cards.first()).toContainText(/v\S+/)
    await window.screenshot({ path: 'tests/e2e/results/skillhub-store-loaded.png' })
  })

  test('Skills type filter shows items from SkillHub', async ({ window }) => {
    const cards = await openSkillHub(window)
    const all = window.locator('div[role="button"]').filter({ has: window.getByText(/^(Skill|MCP|Digital Human)$/) })
    await expect(all).toHaveCount(await cards.count())
    await window.screenshot({ path: 'tests/e2e/results/skillhub-skills-filter.png' })
  })

  test('install flow: clicking a store item shows detail or dialog', async ({ window }) => {
    const cards = await openSkillHub(window)
    const name = (await cards.first().getByText('Skill', { exact: true }).locator('..').locator('span').first().innerText()).trim()
    expect(name).not.toBe('')
    const dialog = await openRegistryInstall(window, name, 'skill')
    await expect(dialog.getByText('Install to', { exact: true })).toBeVisible()
    await expect(dialog.getByRole('button', { name: 'Select a workspace', exact: true })).toBeVisible()
    await window.screenshot({ path: 'tests/e2e/results/skillhub-install-dialog.png' })
  })
})

test.describe('SkillHub API reachability', () => {
  test.setTimeout(30000)
  test('SkillHub API is reachable from the app process', async ({ window }) => {
    const result = await window.evaluate(async () => {
      const res = await fetch('https://api.skillhub.cn/api/skills?page=1&pageSize=5', {
        headers: { Accept: 'application/json', 'User-Agent': 'Halo-E2E-Test/1.0' },
      })
      if (!res.ok) throw new Error(`SkillHub returned HTTP ${res.status}`)
      const { code, data } = await res.json()
      return { code, count: Array.isArray(data?.skills) ? data.skills.length : 0, total: data?.total }
    })
    expect(result.code).toBe(0)
    expect(result.count).toBeGreaterThan(0)
    expect(result.total).toBeGreaterThanOrEqual(result.count)
  })
})
