/**
 * Command-line tools in the capability library, as a person meets them: a
 * bundled tool reads like a skill or an MCP server, opens to its commands and
 * guide with no versions to pick, turns off from its detail and back on from
 * its card, and its skill is not listed again among the skills.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { screenshots } from '../fixtures/cli-tools-screenshots'
import { writePackage } from '../../unit/services/cli-tools/helpers'
import { acceptance, expect, test } from '../fixtures/acceptance-app'
import { navigateToApps } from '../fixtures/helpers'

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

test.use({ productConfigPath: product, cliPresetDirectory: { forProfile: createPresets }, isolatedPath: true })

test.describe('legacy personal import', () => {
  test.use({ cliPresetDirectory: { forProfile(profile) {
    const dir = join(profile, 'cli-presets')
    if (existsSync(dir)) return dir
    createPresets(profile)
    const original = writePackage(dir, { id: TOOL_ID, version: '3.0.0', manifest: { name: TOOL_NAME } })
    writeFileSync(join(profile, 'personal-package-path'), original)
    return dir
  } } })

  test('restore the built-in copy only after confirmation', acceptance('capabilities.command-line-tools.restore-preset'), async ({ acceptanceApp }, info) => {
    test.setTimeout(180000)
    const root = await acceptanceApp.app.evaluate(({ app }) => app.getPath('userData'))
    const file = join(root, 'cli', 'state.json')
    const installed = () => JSON.parse(readFileSync(file, 'utf8')).tools[TOOL_ID]
    await expect.poll(() => existsSync(file) && installed(), { timeout: 60000 }).toMatchObject({
      current: '3.0.0', versions: { '2.1.0': { source: 'preset' }, '3.0.0': { source: 'preset' } },
    })
    for (const version of ['2.1.0', '3.0.0']) {
      expect(existsSync(join(root, 'cli', installed().versions[version].dir, 'payload', 'bin', 'tool.js'))).toBe(true)
    }
    const original = join(acceptanceApp.profile, 'personal.hcli')
    const page = await acceptanceApp.restart(profile => {
      renameSync(readFileSync(join(profile, 'personal-package-path'), 'utf8'), original)
      const state = JSON.parse(readFileSync(file, 'utf8'))
      const tool = state.tools[TOOL_ID]
      tool.versions['3.0.0'].source = 'user-import'
      tool.disabled = true
      writeFileSync(file, JSON.stringify(state))
    })
    await navigateToApps(page)
    await page.getByRole('button', { name: 'Capability library', exact: true }).click()
    await page.getByRole('button', { name: 'Command-line tools', exact: true }).click()
    const card = page.getByTestId(`cli-tool-${TOOL_ID}`)
    await expect(card).toContainText('Imported by you')
    await card.click()
    const detail = page.getByTestId(`cli-tool-detail-${TOOL_ID}`)
    const restore = detail.getByRole('button', { name: 'Restore built-in version', exact: true })
    await screenshots(page, 'cli-restore-detail', restore, info)
    await restore.click()
    const dialog = page.getByRole('alertdialog')
    await expect(dialog).toContainText(TOOL_NAME)
    await expect(dialog).toContainText('v3.0.0')
    await expect(dialog).toContainText('v2.1.0')
    await screenshots(page, 'cli-restore-confirm', dialog, info)
    await dialog.getByRole('button', { name: 'Cancel' }).click()
    expect(installed().current).toBe('3.0.0')
    await restore.click()
    await dialog.getByRole('button', { name: 'Remove and restore' }).click()
    await expect(detail).toContainText('Built-in')
    await expect(detail).toContainText('v2.1.0')
    await expect(detail.getByText('Disabled', { exact: true })).toBeVisible()
    await expect(restore).toHaveCount(0)
    const reopened = await acceptanceApp.restart()
    await expect.poll(async () => (await reopened.evaluate(async () => (await window.halo.cliToolsOverview()).data))?.tools.find(tool => tool.id === TOOL_ID)?.current).toBe('2.1.0')
    expect(installed().disabled).toBe(true)
    expect(Object.keys(installed().versions)).toEqual(['2.1.0'])
    expect(existsSync(original)).toBe(true)
  })
})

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
  await expect(detail.getByRole('button', { name: /Update/ })).toHaveCount(0)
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
