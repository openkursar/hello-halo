import { existsSync, mkdirSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ElectronApplication, Page } from '@playwright/test'
import { test, expect, sendAcceptanceMessage, waitForAcceptanceIdle } from '../fixtures/acceptance-app'
import { modelTool } from '../fixtures/acceptance-model'
import { navigateToChat } from '../fixtures/helpers'
import { openWorkspaceRail } from '../../perf/lib/open-artifact'

function binding(caseId: string, mode: 'none' | 'scripted', variant: Record<string, string> = {}) {
  return { annotation: { type: 'acceptance', description: JSON.stringify({ caseId, evidence: 'app-e2e', mode, variant }) } }
}

/** The folder of the space every acceptance profile opens in (the default workspace). */
const spaceFolder = (profile: string) => join(profile, '.halo', 'temp', 'artifacts')
const sorted = (names: string[]) => [...names].sort()

interface Row { level: number; name: string; expanded: boolean | null }

/** The Files panel's rows in order, as a person reads them: indentation, name, open or closed. */
async function panelRows(window: Page): Promise<Row[]> {
  return window.locator('[role="tree"] [role="treeitem"]').evaluateAll(rows => rows.map(row => {
    const expanded = row.getAttribute('aria-expanded')
    return {
      level: Number(row.getAttribute('aria-level')),
      name: row.querySelector('input')?.value ?? row.querySelector('span.truncate')?.textContent ?? '',
      expanded: expanded === null ? null : expanded === 'true',
    }
  }))
}

/** What the panel shows inside `folder`: its own rows, or 'closed' / 'missing'. */
async function shownIn(window: Page, folder: string): Promise<string[] | 'closed' | 'missing'> {
  const rows = await panelRows(window)
  const at = rows.findIndex(row => row.name === folder)
  if (at === -1) return 'missing'
  if (!rows[at].expanded) return 'closed'
  const inside: string[] = []
  for (const row of rows.slice(at + 1)) {
    if (row.level <= rows[at].level) break
    if (row.level === rows[at].level + 1) inside.push(row.name)
  }
  return sorted(inside)
}

const row = (window: Page, name: string) =>
  window.locator('[role="tree"] [role="treeitem"]').filter({ has: window.locator('span.truncate', { hasText: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) }) })

const nameBox = (window: Page) => window.locator('[role="tree"] [role="treeitem"] input')

async function openFilesPanel(window: Page) {
  await navigateToChat(window)
  await openWorkspaceRail(window)
  await expect(window.getByTitle('Refresh file tree', { exact: true })).toBeVisible()
}

/**
 * Waits until a top-level item made by the test shows in the panel. The panel
 * lists the space a moment before watching starts, so an item made in that
 * moment is touched again until watching reports it.
 */
async function untilShown(window: Page, path: string, name: string) {
  await expect.poll(async () => {
    utimesSync(path, new Date(), new Date())
    return row(window, name).count()
  }, { intervals: [1000], timeout: 20000 }).toBe(1)
}

/** A file at the top of the space, so the panel lists something and offers New File and New Folder. */
async function seedTopLevelFile(window: Page, root: string) {
  writeFileSync(join(root, 'readme.md'), '# readme\n')
  await untilShown(window, join(root, 'readme.md'), 'readme.md')
}

/** Right-click a row and choose an entry of its menu. */
async function fromMenu(window: Page, name: string, entry: string) {
  await row(window, name).click({ button: 'right' })
  await window.getByText(entry, { exact: true }).last().click()
}

/** Type a name into the panel's name box and press Enter. */
async function submitName(window: Page, name: string) {
  await expect(nameBox(window)).toBeFocused()
  await window.keyboard.press('ControlOrMeta+A')
  await window.keyboard.type(name)
  await window.keyboard.press('Enter')
  await expect(nameBox(window)).toHaveCount(0)
}

/**
 * Sends the application's own system-Trash call into `into` instead, so a run
 * never puts files in the person's real Trash, and records what was trashed.
 */
async function redirectTrash(app: ElectronApplication, into: string) {
  const installed = await app.evaluate(({ shell }, into) => {
    const fs = process.getBuiltinModule('node:fs') as typeof import('node:fs')
    const path = process.getBuiltinModule('node:path') as typeof import('node:path')
    const state = globalThis as unknown as { acceptanceTrashed?: string[] }
    state.acceptanceTrashed = []
    fs.mkdirSync(into, { recursive: true })
    const standIn = async (target: string) => {
      state.acceptanceTrashed!.push(target)
      fs.renameSync(target, path.join(into, path.basename(target)))
    }
    shell.trashItem = standIn
    return shell.trashItem === standIn
  }, into)
  expect(installed, 'The system Trash must be redirected before anything is deleted').toBe(true)
  return () => app.evaluate(() => (globalThis as unknown as { acceptanceTrashed: string[] }).acceptanceTrashed)
}

/**
 * Coming back to the window. Playwright keeps the page focused whatever the
 * operating system does, so the window's focus event is raised in the page.
 */
async function comeBackToWindow(window: Page) {
  await window.evaluate(() => globalThis.dispatchEvent(new Event('focus')))
}

test('a folder I made in the panel shows the files the AI writes into it', binding('files.tree.created-folder-filled', 'scripted'), async ({ acceptanceApp, model, window }) => {
  const root = spaceFolder(acceptanceApp.profile)
  const folder = '协同管理台 3.0 增加搜索产品功能配置'
  const written = [
    { name: 'spec.md', content: '# Search product configuration\n', id: 'write-spec' },
    { name: 'review.md', content: '# Review\n', id: 'write-review' },
    { name: 'page-blueprint.json', content: '{"pages":[]}\n', id: 'write-blueprint' },
    { name: join('prototype', 'index.html'), content: '<!doctype html><title>Prototype</title>\n', id: 'write-prototype' },
  ]
  const requestText = 'Write the search product configuration draft into the folder I just made.'
  let receipts: Array<{ id: string; error: boolean }> = []
  model.respond(request => {
    if (!request.text.includes(requestText)) throw new Error(`Unexpected request ${request.sequence}`)
    const results = request.toolResults.filter(result => written.some(file => file.id === result.id))
    if (!results.length) return { tools: written.map(file => modelTool(request, 'Write', { file_path: join(root, folder, file.name), content: file.content }, file.id)) }
    receipts = results
    return { text: 'The draft is in the folder.' }
  })

  await openFilesPanel(window)
  await seedTopLevelFile(window, root)
  await window.getByTitle('New Folder', { exact: true }).click()
  await submitName(window, folder)
  await expect.poll(() => existsSync(join(root, folder))).toBe(true)
  await expect(row(window, folder)).toHaveAttribute('aria-expanded', 'false')

  const turn = await sendAcceptanceMessage(window, requestText)
  await expect(window.locator('.message-assistant').last()).toContainText('The draft is in the folder.')
  await waitForAcceptanceIdle(window, turn.conversationId)
  expect(receipts.map(receipt => receipt.id).sort()).toEqual(written.map(file => file.id).sort())
  expect(receipts.every(receipt => !receipt.error)).toBe(true)
  expect(sorted(readdirSync(join(root, folder)))).toEqual(['page-blueprint.json', 'prototype', 'review.md', 'spec.md'])

  await row(window, folder).click()
  await expect.poll(() => shownIn(window, folder)).toEqual(['page-blueprint.json', 'prototype', 'review.md', 'spec.md'])
  expect(readdirSync(root).filter(name => name === folder)).toHaveLength(1)
})

test('what I made in the panel renames in place and deletes to the Trash after asking', binding('files.tree.created-item-actions', 'none'), async ({ acceptanceApp, window }) => {
  const root = spaceFolder(acceptanceApp.profile)
  const trashed = await redirectTrash(acceptanceApp.app, join(acceptanceApp.profile, 'acceptance-trash'))
  await openFilesPanel(window)
  await seedTopLevelFile(window, root)

  await window.getByTitle('New Folder', { exact: true }).click()
  await submitName(window, 'draft')
  await expect.poll(() => existsSync(join(root, 'draft'))).toBe(true)
  await fromMenu(window, 'draft', 'Rename')
  await submitName(window, 'final')
  await expect.poll(() => readdirSync(root).filter(name => ['draft', 'final'].includes(name))).toEqual(['final'])
  await expect(row(window, 'final')).toHaveCount(1)
  await expect(row(window, 'draft')).toHaveCount(0)

  await fromMenu(window, 'final', 'New File')
  await submitName(window, 'note.md')
  await expect.poll(() => readdirSync(join(root, 'final'))).toEqual(['note.md'])
  await expect.poll(() => shownIn(window, 'final')).toEqual(['note.md'])

  await fromMenu(window, 'note.md', 'Delete')
  const question = window.getByRole('alertdialog')
  await expect(question).toContainText("Are you sure you want to delete 'note.md'?")
  expect(await trashed()).toEqual([])
  await question.getByRole('button', { name: 'Move to Trash', exact: true }).click()
  await expect.poll(trashed).toEqual([join(root, 'final', 'note.md')])
  expect(readdirSync(join(root, 'final'))).toEqual([])
  expect(existsSync(join(acceptanceApp.profile, 'acceptance-trash', 'note.md'))).toBe(true)
  await expect(window.getByText("'note.md' moved to Trash", { exact: true }).first()).toBeVisible()
  await expect.poll(() => shownIn(window, 'final')).toEqual([])
})

test('a file made in a closed folder joins what it holds, while another program writes beside it', binding('files.tree.create-in-closed-folder', 'none'), async ({ acceptanceApp, window }) => {
  const docs = join(spaceFolder(acceptanceApp.profile), 'docs')
  await openFilesPanel(window)
  mkdirSync(docs, { recursive: true })
  writeFileSync(join(docs, 'spec.md'), '# spec\n')
  await untilShown(window, docs, 'docs')
  await expect(row(window, 'docs')).toHaveAttribute('aria-expanded', 'false')

  await fromMenu(window, 'docs', 'New File')
  await expect(nameBox(window)).toBeFocused()
  await expect.poll(() => shownIn(window, 'docs')).toEqual(['', 'spec.md'])
  writeFileSync(join(docs, 'ai-notes.md'), '# notes\n')
  await expect(row(window, 'ai-notes.md')).toHaveCount(1)
  await expect(nameBox(window)).toBeFocused()
  await submitName(window, 'new.md')

  await expect.poll(() => sorted(readdirSync(docs))).toEqual(['ai-notes.md', 'new.md', 'spec.md'])
  await expect.poll(() => shownIn(window, 'docs')).toEqual(['ai-notes.md', 'new.md', 'spec.md'])
})

test('an open folder deleted and made again lists only the new files', binding('files.tree.folder-remade', 'none'), async ({ acceptanceApp, window }) => {
  // Not a build-output name such as out or dist: watching skips those on purpose.
  const report = join(spaceFolder(acceptanceApp.profile), 'report')
  await openFilesPanel(window)
  mkdirSync(report, { recursive: true })
  writeFileSync(join(report, 'old.md'), 'old\n')
  await untilShown(window, report, 'report')
  await row(window, 'report').click()
  await expect.poll(() => shownIn(window, 'report')).toEqual(['old.md'])

  rmSync(report, { recursive: true })
  await new Promise(resolve => setTimeout(resolve, 400))
  mkdirSync(report)
  writeFileSync(join(report, 'a.md'), 'a\n')
  writeFileSync(join(report, 'b.md'), 'b\n')

  // The OS may report the replacement as a new folder, which reappears closed.
  await expect.poll(async () => {
    const shown = await shownIn(window, 'report')
    if (shown === 'closed') await row(window, 'report').click()
    return shown
  }, { timeout: 15000 }).toEqual(['a.md', 'b.md'])
})

for (const trigger of ['refresh-button', 'window-focus'] as const) {
  test(`the panel shows what is on disk again after ${trigger === 'refresh-button' ? 'pressing refresh' : 'coming back to the window'}`, binding('files.tree.recover', 'none', { trigger }), async ({ acceptanceApp, window }) => {
    const project = join(spaceFolder(acceptanceApp.profile), 'project')
    const dependencies = join(project, 'node_modules')
    await openFilesPanel(window)
    mkdirSync(join(dependencies, 'pkg'), { recursive: true })
    writeFileSync(join(dependencies, 'pkg', 'index.js'), 'module.exports = 1\n')
    await untilShown(window, project, 'project')
    await row(window, 'project').click()
    await expect.poll(() => shownIn(window, 'project')).toEqual(['node_modules'])
    await row(window, 'node_modules').click()
    await expect.poll(() => shownIn(window, 'node_modules')).toEqual(['pkg'])

    writeFileSync(join(dependencies, 'added.js'), 'module.exports = 2\n')
    // Longer than watching takes to deliver a change even under steady activity (about 3.5 s).
    await new Promise(resolve => setTimeout(resolve, 4000))
    expect(await shownIn(window, 'node_modules'), 'The panel must not show the new file before the trigger').toEqual(['pkg'])

    if (trigger === 'refresh-button') await window.getByTitle('Refresh file tree', { exact: true }).click()
    else await comeBackToWindow(window)

    await expect.poll(() => shownIn(window, 'node_modules')).toEqual(['added.js', 'pkg'])
  })
}
