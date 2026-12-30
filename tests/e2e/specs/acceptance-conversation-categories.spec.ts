import { fileURLToPath } from 'node:url'
import type { Page } from '@playwright/test'
import { test, expect } from '../fixtures/acceptance-remote'
import {
  managementAcceptance, openManagedConversation, readManagedConversation, seedManagedConversation,
} from '../fixtures/acceptance-management'
import { navigateToChat, waitForHomePage } from '../fixtures/helpers'

// Match the profile that wrote the old local category below.
test.use({ firstLaunch: 'without-model' })
if (!process.env.HALO_E2E_PACKAGED_APP) test.use({ productConfigPath: fileURLToPath(new URL('../../../product.example.json', import.meta.url)) })

test('a folded category survives restart and pinning without owning the conversation history', managementAcceptance('conversations.organize.category'), async ({ acceptanceApp, window }) => {
  test.setTimeout(90000)
  await window.getByRole('button', { name: 'Continue', exact: true }).click()
  await waitForHomePage(window)
  const filed = await seedManagedConversation(window, 'halo-temp', 'Release checklist', [
    { role: 'user', content: 'Which checks remain?' }, { role: 'assistant', content: 'Verify the release notes.' },
  ])
  const other = await seedManagedConversation(window, 'halo-temp', 'Unrelated meeting', [
    { role: 'user', content: 'Keep this separate.' }, { role: 'assistant', content: 'Independent notes.' },
  ])
  const row = (page: Page) => page.locator(`[data-row-key="${filed.id}"]`)
  const heading = (page: Page) => page.getByTitle('January release', { exact: true })
  const section = (page: Page) => page.getByRole('button', { name: 'Categories', exact: true })
  const manage = (page: Page) => page.getByTitle('Manage categories', { exact: true })
  await window.evaluate(() => {
    const scope = JSON.stringify(['local', false, 'profile'])
    localStorage.setItem(`halo-conversation-categories:${JSON.stringify([scope, 'halo-temp'])}`, JSON.stringify({
      version: 1, groups: [{ id: 'legacy', name: 'Old local category' }], byRow: {},
    }))
  })
  await window.reload()
  await openManagedConversation(window, other.title)
  await expect(section(window)).toHaveCount(0)
  await window.getByRole('button', { name: 'Conversations', exact: true }).hover()
  await expect(manage(window)).toHaveCount(0)
  await row(window).hover()
  await row(window).getByTitle('More', { exact: true }).click()
  const move = window.getByRole('menuitem', { name: 'Move to category', exact: true })
  const choices = window.getByRole('menu', { name: 'Move to category', exact: true })
  await move.hover()
  await expect(choices).toHaveText('New category')
  await expect(move).toBeVisible()
  const name = window.getByPlaceholder('Category name')
  await expect(name).not.toBeVisible()
  await choices.getByRole('menuitem', { name: 'New category', exact: true }).click()
  await name.fill('January release')
  await name.press('Enter')
  await expect(section(window)).toBeVisible()
  await expect(manage(window)).toHaveCount(1)
  await section(window).click()
  await expect(heading(window)).toHaveCount(0)
  await expect(row(window)).toHaveCount(0)
  await section(window).click()
  await expect(row(window)).toBeVisible()
  const arrow = heading(window).locator('svg.lucide-chevron-right')
  const title = heading(window).getByText('January release', { exact: true })
  await expect(arrow).toHaveCSS('opacity', '0')
  const before = await title.boundingBox()
  await heading(window).hover()
  await expect(arrow).toHaveCSS('opacity', '1')
  expect((await title.boundingBox())?.x).toBe(before?.x)
  await heading(window).click()
  await expect(row(window)).toHaveCount(0)
  await section(window).hover()
  await expect(arrow).toHaveCSS('opacity', '1')
  expect((await title.boundingBox())?.x).toBe(before?.x)

  const page = await acceptanceApp.restart()
  await navigateToChat(page)
  await expect(heading(page)).toHaveAttribute('aria-expanded', 'false')
  await expect(row(page)).toHaveCount(0)
  await section(page).hover()
  const restoredArrow = heading(page).locator('svg.lucide-chevron-right')
  await expect(restoredArrow).toHaveCSS('opacity', '1')
  await heading(page).click()
  await row(page).hover()
  await expect(restoredArrow).toHaveCSS('opacity', '0')
  await row(page).getByTitle('Pin', { exact: true }).click()
  await expect(row(page).getByTitle('Unpin', { exact: true })).toHaveAttribute('aria-pressed', 'true')
  await heading(page).click()
  await expect(row(page)).toHaveCount(1)
  await row(page).hover()
  await row(page).getByTitle('Unpin', { exact: true }).click()
  await expect(heading(page)).toHaveAttribute('aria-expanded', 'true')
  await heading(page).click()
  await expect(row(page)).toHaveCount(0)
  await section(page).hover()
  await expect(manage(page)).toHaveCount(1)
  await manage(page).click()
  const dialog = page.getByRole('dialog', { name: 'Manage categories' })
  const create = dialog.getByRole('button', { name: 'New category', exact: true })
  const input = dialog.getByRole('textbox', { name: 'Category name' })
  const remove = dialog.getByTitle('Delete category: January release')
  await create.click()
  await expect(input).toBeFocused()
  await expect(remove).toBeVisible()
  await input.fill('Draft')
  await input.press('Escape')
  await expect(input).toHaveCount(0)
  await expect(create).toBeFocused()
  await create.click()
  await input.fill('January release')
  await input.press('Enter')
  await expect(dialog.getByRole('alert')).toBeVisible()
  await input.fill('February release')
  await dialog.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(dialog.locator('[data-category-id]')).toHaveText(['January release', 'February release'])
  const confirmation = page.getByRole('alertdialog')
  await dialog.getByTitle('Delete category: February release').click()
  await expect(confirmation.getByRole('button', { name: 'Cancel' })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(confirmation).toHaveCount(0)
  await dialog.getByTitle('Delete category: February release').click()
  await confirmation.getByRole('button', { name: 'Delete category', exact: true }).click()
  await remove.click()
  await expect(dialog.getByRole('heading', { name: 'Manage categories' })).toBeVisible()
  await expect(confirmation).toContainText('Only the category will be deleted. 1 linked conversation will be kept.')
  await confirmation.getByRole('button', { name: 'Delete category', exact: true }).click()
  await expect(confirmation).toHaveCount(0)
  await expect(dialog).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(heading(page)).toHaveCount(0)
  await expect(section(page)).toHaveCount(0)
  await page.getByRole('button', { name: 'Conversations', exact: true }).hover()
  await expect(manage(page)).toHaveCount(0)
  await expect(row(page)).toHaveCount(1)
  await row(page).click()
  await expect(page.locator('.message-assistant')).toContainText(filed.messages[1].content)
  for (const item of [filed, other]) expect((await readManagedConversation(page, 'halo-temp', item.id)).messages).toEqual(item.messages)
})

test('expand a large category and move older conversations across searches', managementAcceptance('conversations.organize.category-window'), async ({ window }) => {
  test.setTimeout(120000)
  await window.getByRole('button', { name: 'Continue', exact: true }).click()
  await waitForHomePage(window)
  const ids = await window.evaluate(async () => {
    const api = (window as unknown as { halo: import('../../../src/preload').HaloAPI }).halo
    const space = 'halo-temp'
    const ids: string[] = []
    for (let i = 0; i < 210; i++) {
      const created = await api.createConversation(space, `Archive ${String(i).padStart(3, '0')}`)
      if (!created.success || !created.data) throw new Error('Missing conversation')
      ids.push((created.data as { id: string }).id)
    }
    const snapshot = await api.getConversationCategories(space)
    if (!snapshot.data || !('context' in snapshot.data)) throw new Error('Missing category context')
    const saved = await api.saveConversationCategories(space, snapshot.data.context, snapshot.data.revision, {
      edit: { type: 'create', group: { id: 'archive', name: 'All notes' } },
      moves: ids.map(conversationId => ({ ref: { kind: 'chat', conversationId }, expected: null, categoryId: 'archive' })),
    })
    if (!saved.success) throw new Error(saved.error)
    return ids.slice(0, 2)
  })
  const control = await seedManagedConversation(window, 'halo-temp', 'Current notes', [{ role: 'user', content: 'Keep open' }])
  await window.reload()
  await openManagedConversation(window, control.title)
  const row = (id: string) => window.locator(`[data-row-key="${id}"]`)
  await window.getByRole('button', { name: '200 more', exact: true }).click()
  await expect(window.getByRole('button', { name: '190 more', exact: true })).toBeVisible()
  for (const id of ids) await expect(row(id)).toHaveCount(0)
  await window.getByRole('button', { name: 'Categories', exact: true }).hover()
  await window.getByTitle('Manage categories', { exact: true }).click()
  await window.getByRole('button', { name: 'Organize conversations in bulk' }).click()
  for (const title of ['Archive 000', 'Archive 001']) {
    await window.getByPlaceholder('Search by title, source or category').fill(title)
    await window.getByRole('checkbox', { name: `Select: ${title}` }).check()
  }
  await window.getByRole('button', { name: 'Move to category', exact: true }).click()
  await window.getByRole('menuitem', { name: 'New category', exact: true }).click()
  await window.getByPlaceholder('Category name').fill('Selected notes')
  await window.getByRole('button', { name: 'Create and move' }).click()
  for (const id of ids) await expect(row(id)).toHaveCount(1)
  await window.getByTitle('Selected notes', { exact: true }).click()
  for (const id of ids) await expect(row(id)).toHaveCount(0)
})

test.describe('desktop and web', () => {
  test.use({ firstLaunch: false })

  test('a web rename preserves the desktop fold and conversation assignment', managementAcceptance('conversations.organize.category-shared'), async ({ window, remote }) => {
    test.setTimeout(90000)
    const filed = await seedManagedConversation(window, 'halo-temp', 'Release checklist', [
      { role: 'user', content: 'Which checks remain?' }, { role: 'assistant', content: 'Verify the release notes.' },
    ])
    const other = await seedManagedConversation(window, 'halo-temp', 'Unrelated meeting', [
      { role: 'user', content: 'Keep this separate.' }, { role: 'assistant', content: 'Independent notes.' },
    ])
    const row = (page: Page) => page.locator(`[data-row-key="${filed.id}"]`)
    const heading = (page: Page) => page.getByTitle('January release', { exact: true })
    await window.reload()
    await openManagedConversation(window, other.title)
    const web = remote.page
    const endpoint = '/api/spaces/halo-temp/conversation-categories'
    let reads = 0
    const writes: unknown[] = []
    web.on('request', request => {
      const path = new URL(request.url()).pathname
      if (path === `${endpoint}/read`) reads++
      if (path === endpoint && request.method() === 'PATCH') writes.push(request.postDataJSON())
    })
    await remote.login()
    await navigateToChat(web)
    const control = web.locator(`[data-row-key="${other.id}"]`)
    await control.click()
    await expect(row(web)).toBeVisible()
    await expect(heading(web)).toHaveCount(0)
    await expect.poll(() => reads).toBeGreaterThan(0)
    const initialReads = reads

    await row(window).hover()
    await row(window).getByTitle('More', { exact: true }).click()
    await window.getByRole('menuitem', { name: 'Move to category', exact: true }).hover()
    await window.getByRole('menuitem', { name: 'New category', exact: true }).click()
    const name = window.getByPlaceholder('Category name')
    await name.fill('January release')
    await name.press('Enter')
    await heading(window).click()
    await expect(row(window)).toHaveCount(0)

    await expect(heading(web)).toHaveAttribute('aria-expanded', 'true')
    await expect(row(web)).toBeVisible()
    await heading(web).click()
    await expect(row(web)).toHaveCount(0)
    await expect(control).toBeVisible()
    await heading(web).click()
    await expect(row(web)).toBeVisible()
    await web.getByRole('button', { name: 'Categories', exact: true }).hover()
    await web.getByTitle('Manage categories', { exact: true }).click()
    const dialog = web.getByRole('dialog', { name: 'Manage categories' })
    const id = await dialog.locator('[data-category-id]').getAttribute('data-category-id')
    await dialog.getByTitle('Rename: January release', { exact: true }).click()
    const input = dialog.getByRole('textbox', { name: 'Category name' })
    await input.fill('February release')
    await input.press('Enter')
    await expect(dialog.locator('[data-category-id]')).toHaveText(['February release'])
    await web.keyboard.press('Escape')
    await expect(web.getByTitle('February release', { exact: true })).toHaveAttribute('aria-expanded', 'true')

    const renamed = window.getByTitle('February release', { exact: true })
    await expect(renamed).toHaveAttribute('aria-expanded', 'false')
    await expect(heading(window)).toHaveCount(0)
    await expect(row(window)).toHaveCount(0)
    await renamed.click()
    await expect(row(window)).toBeVisible()
    expect(writes).toEqual([{
      context: expect.any(String), revision: expect.any(String),
      patch: { edit: { type: 'rename', id, expectedName: 'January release', name: 'February release' } },
    }])

    const remove = async (page: Page) => {
      await row(page).hover()
      await row(page).getByTitle('More', { exact: true }).click()
      await page.getByRole('menuitem', { name: 'Remove from current category', exact: true }).click()
    }
    const webHeading = web.getByTitle('February release', { exact: true })
    await webHeading.click()
    await expect(row(web)).toHaveCount(0)
    await remove(window)
    await expect(row(web)).toBeVisible()
    await row(web).hover()
    await row(web).getByTitle('More', { exact: true }).click()
    await web.getByRole('menuitem', { name: 'Move to category', exact: true }).hover()
    await web.getByRole('menuitem', { name: 'New category', exact: true }).click()
    const webName = web.getByPlaceholder('Category name')
    await webName.fill('March release')
    await webName.press('Enter')
    const march = window.getByTitle('March release', { exact: true })
    await expect(march).toBeVisible()
    await window.getByRole('button', { name: 'Undo', exact: true }).click()
    await expect(window.getByRole('heading', { name: 'Undo skipped 1 conversation that changed elsewhere.', exact: true })).toBeVisible()
    await march.click()
    await expect(row(window)).toHaveCount(0)
    await expect(renamed).toHaveAttribute('aria-expanded', 'true')
    expect(reads).toBe(initialReads)

    const webMarch = web.getByTitle('March release', { exact: true })
    await webMarch.click()
    await expect(row(web)).toHaveCount(0)
    remote.disconnect()
    const reconnecting = web.getByText('Reconnecting...', { exact: true })
    await expect(reconnecting).toBeVisible()
    await march.click()
    await remove(window)
    await expect(window.getByRole('heading', { name: 'Removed from category', exact: true })).toBeVisible()
    await march.click()
    await expect(row(window)).toBeVisible()
    const offlineReads = reads
    remote.reconnect()
    await expect(reconnecting).toHaveCount(0, { timeout: 30000 })
    await expect(row(web)).toBeVisible({ timeout: 15000 })
    await expect(webMarch).toHaveAttribute('aria-expanded', 'false')
    await expect(webHeading).toHaveAttribute('aria-expanded', 'false')
    expect(reads).toBeGreaterThan(offlineReads)
  })
})
