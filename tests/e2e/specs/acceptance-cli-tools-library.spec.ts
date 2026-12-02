/**
 * Command-line tools in the capability library, as a person meets them: a
 * bundled tool reads like a skill or an MCP server, opens to its commands and
 * guide with no versions to pick, turns off from its detail and back on from
 * its card, and its skill is not listed again among the skills.
 */

import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Locator, Page, TestInfo } from '@playwright/test'
import { writePackage } from '../../unit/services/cli-tools/helpers'
import { acceptance, expect, test } from '../fixtures/acceptance-app'
import { navigateToApps, setTheme } from '../fixtures/helpers'

const product = fileURLToPath(new URL('../../../product.example.json', import.meta.url))
const TOOL_ID = 'com.example.reports'
const TOOL_NAME = 'Example Reports'
const SKILL_NAME = 'halo-reports-com-example-reports'
const PURPOSE = 'Use when someone asks for a weekly report.'

function createPresets(profile: string): string {
  const dir = join(profile, 'cli-presets')
  mkdirSync(dir, { recursive: true })
  writePackage(dir, {
    id: TOOL_ID, version: '2.1.0', commands: [{ name: 'reports', entry: 'bin/tool.js' }],
    payload: { 'bin/tool.js': 'console.log(\'report ready\')\n' },
    manifest: { name: TOOL_NAME, description: 'Reads the weekly reports.', guide: 'guide/README.md', sideEffects: 'read-only' },
    extra: { 'guide/README.md': `---\ndescription: ${PURPOSE}\n---\n# Weekly reports\n\nRun \`reports latest\` to print the newest report.\n` },
  })
  return dir
}

/** Dark and light, desktop and phone width: the target stays inside the window with nothing overflowing sideways. */
async function screenshots(page: Page, name: string, target: Locator, info: TestInfo) {
  const directory = process.env.HALO_CLI_TOOLS_SCREENSHOTS
  if (directory) mkdirSync(directory, { recursive: true })
  for (const theme of ['dark', 'light'] as const) {
    await page.emulateMedia({ colorScheme: theme })
    await setTheme(page, theme)
    for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(viewport)
      await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(viewport.width)
      await target.scrollIntoViewIfNeeded()
      const file = `${name}-${theme}-${viewport.width}.png`
      const path = directory ? join(directory, file) : info.outputPath(file)
      await page.screenshot({ path, animations: 'disabled' })
      await info.attach(file, { path, contentType: 'image/png' })
      const fits = await target.evaluate(element => {
        const { left, right } = element.getBoundingClientRect()
        return left >= 0 && right <= window.innerWidth + 1 && element.scrollWidth <= element.clientWidth + 1
      })
      expect.soft(fits, `${name} should fit the width at ${viewport.width}px in ${theme} mode`).toBe(true)
    }
  }
  await page.setViewportSize({ width: 1280, height: 900 })
}

test.use({ productConfigPath: product, cliPresetDirectory: { forProfile: createPresets }, isolatedPath: true })

test('a bundled tool reads like a skill, opens to its commands and guide, and turns off and on', acceptance('capabilities.command-line-tools.library'), async ({ acceptanceApp, window }, info) => {
  test.setTimeout(180000)
  await navigateToApps(window)
  await window.getByRole('button', { name: 'Capability library', exact: true }).click()

  // The tool's skill is installed for the AI, yet the Skills wall does not list it.
  await expect.poll(() => existsSync(join(acceptanceApp.profile, '.agents', 'skills', SKILL_NAME, 'SKILL.md')), { timeout: 60000 }).toBe(true)
  await window.getByRole('button', { name: 'Skills', exact: true }).click()
  await window.getByRole('button', { name: 'Refresh skills', exact: true }).first().click()
  await expect(window.getByText('Loading skills…', { exact: true })).toHaveCount(0)
  await expect(window.getByText(TOOL_NAME, { exact: true })).toHaveCount(0)
  await expect(window.getByText(`/${SKILL_NAME}`, { exact: true })).toHaveCount(0)
  const search = window.getByRole('textbox', { name: 'Search skills', exact: true })
  if (await search.isVisible()) {
    await search.fill('reports')
    await expect(window.getByText('No matching Skills', { exact: true })).toBeVisible()
    await search.fill('')
  }

  await window.getByRole('button', { name: 'Command-line tools', exact: true }).click()
  const card = window.getByTestId(`cli-tool-${TOOL_ID}`)
  await expect(card).toBeVisible({ timeout: 30000 })
  await expect(card.getByRole('heading', { name: TOOL_NAME, exact: true })).toBeVisible()
  await expect(card).toContainText('reports')
  await expect(card).toContainText(PURPOSE)
  await expect(card).toContainText('Built-in')
  await expect(card).toContainText('v2.1.0')
  for (const noise of ['Available', 'Delivered by your administrator', 'Can be disabled, not removed.', 'Installed versions']) {
    await expect(card).not.toContainText(noise)
  }
  await expect(window.getByText('A change applies to the next command', { exact: false })).toHaveCount(0)
  await expect(card.getByRole('button', { name: 'More', exact: true })).toHaveCount(0)
  const toolSearch = window.getByRole('textbox', { name: 'Search command-line tools', exact: true })
  await toolSearch.fill('weekly report')
  await expect(card).toBeVisible()
  await toolSearch.fill('nothing like it')
  await expect(card).toHaveCount(0)
  await window.getByRole('button', { name: 'Clear search', exact: true }).click()
  await expect(card).toBeVisible()
  await screenshots(window, 'cli-tools-wall', card, info)

  await card.click()
  const detail = window.getByTestId(`cli-tool-detail-${TOOL_ID}`)
  await expect(detail).toBeVisible()
  await expect(detail.getByRole('heading', { name: 'Commands', exact: true })).toBeVisible()
  await expect(detail.getByRole('heading', { name: 'Usage guide', exact: true })).toBeVisible()
  await expect(detail).toContainText('to print the newest report.')
  await expect(detail.getByRole('heading', { name: 'Versions', exact: true })).toHaveCount(0)
  await expect(detail.getByRole('button', { name: 'Set as current', exact: true })).toHaveCount(0)
  await expect(detail.getByRole('button', { name: 'Delete', exact: true })).toHaveCount(0)
  await screenshots(window, 'cli-tools-detail', detail, info)

  await detail.getByRole('button', { name: 'Disable', exact: true }).click()
  await expect(detail.getByText('Disabled', { exact: true })).toBeVisible()
  await expect.poll(() => existsSync(join(acceptanceApp.profile, '.agents', 'skills', SKILL_NAME, 'SKILL.md')), { timeout: 30000 }).toBe(false)
  await window.getByRole('button', { name: 'Back to capability library', exact: true }).click()
  await expect(card).toContainText('Disabled')

  await card.hover()
  await card.getByRole('button', { name: 'Enable', exact: true }).click()
  await expect(card).not.toContainText('Disabled')
  await expect.poll(() => existsSync(join(acceptanceApp.profile, '.agents', 'skills', SKILL_NAME, 'SKILL.md')), { timeout: 30000 }).toBe(true)
})
