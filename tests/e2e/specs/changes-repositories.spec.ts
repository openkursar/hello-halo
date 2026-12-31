import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import type { ElectronApplication, Page } from '@playwright/test'
import type { RpcClient } from '../../../src/shared/rpc/define'
import type { gitRpc } from '../../../src/shared/rpc/contracts/git.contract'
import { test as base, expect, WINDOW_SIZE } from '../fixtures/electron-with-git-workspace'
import { getAppEntryPath, launchElectronApp } from '../fixtures/electron'
import { CONVERSATION_TITLE, SPACE_NAME, createGitWorkspace, type GitWorkspace } from '../fixtures/git-workspace'
import { navigateToWorkspaces, setTheme } from '../fixtures/helpers'
import { diffCard, diffCardPaths, openChangesWithShortcut, showFileDiff } from '../fixtures/changes-helpers'

const DEEP_PATH = 'packages/sdk/deep-repo'
const SHALLOW_PATH = 'auto-repo'
const UNOPENED_PATH = 'packages/other/unopened-repo'
const DEEP_CONTENT = 'export const deepRepositoryMarker = "deep-only"\n'
const acceptance = (caseId: string, variant: Record<string, string> = {}) => ({
  annotation: {
    type: 'acceptance',
    description: JSON.stringify({ caseId, evidence: 'app-e2e', mode: 'none', variant }),
  },
})

interface RepositoryApplication {
  app: ElectronApplication
  restart(afterClose?: () => void): Promise<Page>
}

async function enterWorkspace(app: ElectronApplication): Promise<Page> {
  const window = await app.firstWindow()
  await window.waitForLoadState('domcontentloaded')
  await app.evaluate(({ BrowserWindow }, size) => {
    const win = BrowserWindow.getAllWindows()[0]
    if (win.isMaximized()) win.unmaximize()
    win.setSize(size.width, size.height)
  }, WINDOW_SIZE)
  await navigateToWorkspaces(window)
  await window.locator('[role="button"]:not([aria-roledescription="sortable"])').filter({
    has: window.getByRole('heading', { name: SPACE_NAME, exact: true, level: 3 }),
  }).click()
  await expect(window.locator('textarea')).toBeVisible()
  await expect(window.getByRole('banner').getByText(CONVERSATION_TITLE, { exact: true })).toBeVisible()
  return window
}

const test = base.extend<{ repositoryApp: RepositoryApplication; discoveryPath: string }>({
  discoveryPath: [DEEP_PATH, { option: true }],
  workspace: async ({ discoveryPath }, use) => {
    const workspace = createGitWorkspace(1, () => `[Deep source](${discoveryPath}/deep.ts)`)
    try {
      fs.appendFileSync(path.join(workspace.repoRoot, '.gitignore'), '\npackages/\nauto-repo/\n')
      for (const relative of new Set([DEEP_PATH, UNOPENED_PATH, discoveryPath])) {
        const root = path.join(workspace.repoRoot, relative)
        fs.mkdirSync(root, { recursive: true })
        workspace.git('-C', root, 'init', '-q')
        fs.writeFileSync(path.join(root, 'deep.ts'), DEEP_CONTENT)
      }
      const outside = path.join(path.dirname(workspace.repoRoot), 'outside-repo')
      fs.mkdirSync(outside)
      workspace.git('-C', outside, 'init', '-q')
      fs.writeFileSync(path.join(outside, 'outside.ts'), 'export const outside = true\n')
      await use(workspace)
    } finally {
      workspace.cleanup()
    }
  },
  // Keep the seeded workspace and profile, but replace both Electron processes on restart.
  repositoryApp: async ({ workspace }, use, testInfo) => {
    const application: RepositoryApplication = {
      app: await launchElectronApp(getAppEntryPath(), workspace.testConfigDir),
      async restart(afterClose) {
        await this.app.close()
        afterClose?.()
        this.app = await launchElectronApp(getAppEntryPath(), workspace.testConfigDir)
        return enterWorkspace(this.app)
      },
    }
    try {
      await use(application)
    } finally {
      try {
        if (testInfo.status !== testInfo.expectedStatus) {
          const log = path.join(workspace.testConfigDir, '.halo/logs/main.log')
          if (fs.existsSync(log)) {
            await testInfo.attach('electron-main-log', { body: fs.readFileSync(log).subarray(-500000), contentType: 'text/plain' })
          }
        }
      } finally {
        await application.app.close()
      }
    }
  },
  electronApp: async ({ repositoryApp }, use) => {
    await use(repositoryApp.app)
  },
})

test.describe.configure({ timeout: 120000, retries: 0 })
test.use({ actionTimeout: 15000 })

const picker = (window: Page) => window.getByRole('button', { name: /^Repository: / })
const repositoryMenu = (window: Page) => window.getByRole('menu', { name: 'Repositories in this space', exact: true })
const repositoryGroup = (window: Page, root: string) => repositoryMenu(window).getByRole('group', { name: root, exact: true })

async function openPicker(window: Page): Promise<void> {
  await picker(window).click()
  await expect(repositoryMenu(window)).toBeVisible()
}

async function pickFolder(app: ElectronApplication, window: Page, root: string | null): Promise<void> {
  await openPicker(window)
  // Only the OS dialog result is substituted; preload, IPC, validation and persistence stay real.
  const observation = await app.evaluateHandle(({ dialog }, selected) => {
    const original = dialog.showOpenDialog
    const state = { calls: 0, properties: [] as string[], restore: () => { dialog.showOpenDialog = original } }
    dialog.showOpenDialog = async (...args: [Electron.OpenDialogOptions] | [Electron.BaseWindow, Electron.OpenDialogOptions]) => {
      const options = args.length === 2 ? args[1] : args[0]
      state.calls++
      state.properties = options.properties ?? []
      return { canceled: selected === null, filePaths: selected === null ? [] : [selected] }
    }
    return state
  }, root)
  try {
    await repositoryMenu(window).getByRole('menuitem', { name: 'Open repository…', exact: true }).click()
    await expect.poll(() => observation.evaluate(state => state.calls)).toBe(1)
    await expect(picker(window)).toBeEnabled()
    expect(await observation.evaluate(state => state.properties)).toContain('openDirectory')
    expect(await observation.evaluate(state => state.calls)).toBe(1)
  } finally {
    await observation.evaluate(state => state.restore())
    await observation.dispose()
  }
}

async function listRepositories(window: Page, workspace: GitWorkspace) {
  return window.evaluate((spaceId) => {
    const { halo } = globalThis as unknown as { halo: RpcClient<typeof gitRpc> }
    return halo.gitListRepositories(spaceId)
  }, workspace.spaceId)
}

async function repositories(window: Page, workspace: GitWorkspace) {
  const response = await listRepositories(window, workspace)
  expect(response.success, JSON.stringify(response)).toBe(true)
  expect(response.data?.git.available).toBe(true)
  expect(response.data).toBeDefined()
  expect(response.data?.recordError).toBeUndefined()
  return response.data!
}

async function expectRemembered(window: Page, workspace: GitWorkspace, root: string): Promise<void> {
  await expect.poll(async () => {
    const response = await listRepositories(window, workspace)
    return {
      success: response.success,
      gitAvailable: response.data?.git.available,
      recordError: response.data?.recordError,
      entries: response.data?.repositories.filter(repo => repo.root === root),
    }
  }).toEqual({
    success: true,
    gitAvailable: true,
    recordError: undefined,
    entries: [expect.objectContaining({
      root,
      name: path.basename(root),
      relativePath: path.relative(workspace.repoRoot, root).split(path.sep).join('/'),
      remembered: true,
    })],
  })
}

function repositoryRecordsFile(workspace: GitWorkspace): string {
  return path.join(workspace.testConfigDir, '.halo', 'spaces', workspace.spaceId, '.halo', 'git', 'repositories.json')
}

const removeItem = (window: Page, root: string) => repositoryGroup(window, root)
  .getByRole('menuitem', { name: `Remove ${path.basename(root)} from list`, exact: true })

async function expectRepositoryActions(window: Page, roots: string[], removable?: string): Promise<void> {
  await expect(repositoryMenu(window)).toBeVisible()
  await expect(repositoryMenu(window).getByRole('menuitem')).toHaveCount(removable ? 2 : 1)
  if (removable) await expect(removeItem(window, removable)).toBeEnabled()
  await expect(repositoryMenu(window).getByRole('menuitem', { name: 'Open repository…', exact: true })).toBeVisible()
  for (const root of roots) {
    const group = repositoryGroup(window, root)
    await expect(group).toHaveCount(1)
    await expect(group.getByRole('menuitemradio')).toBeEnabled()
  }
}

async function openDeepFile(window: Page): Promise<void> {
  await window.locator('.markdown-content').getByText('Deep source', { exact: true }).click()
  await expect(window.locator('.canvas-tab.active [title="deep.ts"]')).toBeVisible()
  await expect(window.locator('.cm-content').filter({ hasText: 'deepRepositoryMarker' })).toBeVisible()
}

async function expectRepositoryDiff(window: Page, root: string): Promise<void> {
  await expect(picker(window)).toHaveAttribute('title', root)
  await expect.poll(() => diffCardPaths(window)).toEqual(['deep.ts'])
  await expect(diffCard(window, 'deep.ts').locator('.cm-content').filter({ hasText: 'deepRepositoryMarker' })).toBeVisible()
  await expect(window.locator('[data-file-key="src/app.ts"]')).toHaveCount(0)
}

/** The outer repository's seeded edit, which large diffs show only after selecting the file. */
async function expectOuterRepositoryDiff(window: Page): Promise<void> {
  await showFileDiff(window, 'src/app.ts')
  await expect(diffCard(window, 'src/app.ts')).toContainText('hello, world')
}

async function openDeepRepository(app: ElectronApplication, window: Page, workspace: GitWorkspace): Promise<void> {
  await openChangesWithShortcut(window)
  await expect(picker(window)).toHaveAttribute('title', workspace.repoRoot)
  await pickFolder(app, window, path.join(workspace.repoRoot, DEEP_PATH))
  await expect(repositoryMenu(window)).toHaveCount(0)
  await expectRepositoryDiff(window, path.join(workspace.repoRoot, DEEP_PATH))
}

// Includes ignored files, untracked files and Git metadata, not just porcelain status.
function treeSnapshot(root: string): Record<string, { hash: string; mode: number; mtimeMs: number } | 'directory'> {
  const result: ReturnType<typeof treeSnapshot> = {}
  const visit = (relative: string) => {
    const absolute = path.join(root, relative)
    const stat = fs.lstatSync(absolute)
    if (stat.isDirectory()) {
      result[relative] = 'directory'
      for (const name of fs.readdirSync(absolute).sort()) visit(path.join(relative, name))
    } else {
      const content = stat.isSymbolicLink() ? fs.readlinkSync(absolute) : fs.readFileSync(absolute)
      result[relative] = { hash: createHash('sha256').update(content).digest('hex'), mode: stat.mode, mtimeMs: stat.mtimeMs }
    }
  }
  visit('')
  return result
}

test('discovers the nearest ignored repository from an opened file without mixing outer changes', acceptance('changes.inspect.opened-file-repository'), async ({ window, workspace }) => {
  const before = treeSnapshot(workspace.repoRoot)
  await openChangesWithShortcut(window)
  await expect(picker(window)).toHaveAttribute('title', workspace.repoRoot)
  await expectOuterRepositoryDiff(window)
  const deepRoot = path.join(workspace.repoRoot, DEEP_PATH)
  expect((await repositories(window, workspace)).repositories.map(repo => repo.root)).not.toContain(deepRoot)

  await openDeepFile(window)
  await openChangesWithShortcut(window)
  await openPicker(window)
  await repositoryGroup(window, deepRoot).getByRole('menuitemradio').click()
  await expectRepositoryDiff(window, deepRoot)
  await expectRemembered(window, workspace, deepRoot)
  expect(treeSnapshot(workspace.repoRoot)).toEqual(before)
})

test('retains an explicitly opened deep repository and its removal action across switching and restarts', acceptance('changes.inspect.deep-repositories'), async ({ window, workspace, repositoryApp }) => {
  const before = treeSnapshot(workspace.repoRoot)
  const deepRoot = path.join(workspace.repoRoot, DEEP_PATH)
  await openDeepRepository(repositoryApp.app, window, workspace)
  await expectRemembered(window, workspace, deepRoot)

  const reopened = await repositoryApp.restart()
  await expect(reopened.locator('[title="deep.ts"]')).toHaveCount(0)
  await expectRemembered(reopened, workspace, deepRoot)
  await openChangesWithShortcut(reopened)
  await openPicker(reopened)
  await expect(repositoryGroup(reopened, deepRoot)).toHaveCount(1)
  await expect(repositoryGroup(reopened, path.join(workspace.repoRoot, UNOPENED_PATH))).toHaveCount(0)
  await repositoryGroup(reopened, deepRoot).getByRole('menuitemradio').click()
  await expectRepositoryDiff(reopened, deepRoot)

  await openPicker(reopened)
  await expectRepositoryActions(reopened, [workspace.repoRoot, deepRoot], deepRoot)
  await repositoryGroup(reopened, workspace.repoRoot).getByRole('menuitemradio').click()
  await expect(picker(reopened)).toHaveAttribute('title', workspace.repoRoot)
  await expect(repositoryMenu(reopened)).toHaveCount(0)
  await expectOuterRepositoryDiff(reopened)
  await expectRemembered(reopened, workspace, deepRoot)
  expect(treeSnapshot(workspace.repoRoot)).toEqual(before)

  const afterSwitch = await repositoryApp.restart()
  await expect(afterSwitch.locator('[title="deep.ts"]')).toHaveCount(0)
  await expectRemembered(afterSwitch, workspace, deepRoot)
  await openChangesWithShortcut(afterSwitch)
  await openPicker(afterSwitch)
  await expectRepositoryActions(afterSwitch, [workspace.repoRoot, deepRoot], deepRoot)
  await expect(repositoryGroup(afterSwitch, path.join(workspace.repoRoot, UNOPENED_PATH))).toHaveCount(0)
  await repositoryGroup(afterSwitch, deepRoot).getByRole('menuitemradio').click()
  await expectRepositoryDiff(afterSwitch, deepRoot)
  expect(treeSnapshot(workspace.repoRoot)).toEqual(before)
})

async function expectAbsent(window: Page, workspace: GitWorkspace, root: string): Promise<void> {
  expect((await repositories(window, workspace)).repositories.map(repo => repo.root)).not.toContain(root)
  await openPicker(window)
  await expect(repositoryGroup(window, workspace.nestedRepoRoot)).toBeVisible()
  await expect(repositoryGroup(window, root)).toHaveCount(0)
  await window.keyboard.press('Escape')
  await expect(repositoryMenu(window)).toHaveCount(0)
}

for (const location of ['deep', 'direct-child'] as const) {
  test.describe(`repository removal: ${location}`, () => {
    test.use({ discoveryPath: location === 'deep' ? DEEP_PATH : SHALLOW_PATH })

    test('removes only the list entry and permits later rediscovery', acceptance('changes.inspect.repository-removal', { location }), async ({ window, workspace, repositoryApp, discoveryPath }, info) => {
      const root = path.join(workspace.repoRoot, discoveryPath)
      const before = treeSnapshot(workspace.repoRoot)
      await openChangesWithShortcut(window)
      await expect(picker(window)).toHaveAttribute('title', workspace.repoRoot)
      await pickFolder(repositoryApp.app, window, root)
      await expectRepositoryDiff(window, root)
      await expectRemembered(window, workspace, root)

      if (location === 'deep') {
        for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 844 }]) {
          await window.setViewportSize(viewport)
          await openPicker(window)
          await expectRepositoryActions(window, [workspace.repoRoot, root], root)
          await repositoryGroup(window, root).getByRole('menuitemradio').hover()
          await expect(removeItem(window, root)).toBeInViewport({ ratio: 1 })
          for (const theme of ['dark', 'light'] as const) {
            await setTheme(window, theme)
            const name = `repository-picker-${viewport.width}-${theme}.png`
            await window.screenshot({ path: info.outputPath(name), animations: 'disabled', scale: 'css' })
            await info.attach(name, { path: info.outputPath(name), contentType: 'image/png' })
          }
          if (viewport.width === 1280) await window.keyboard.press('Escape')
        }
      } else {
        await openPicker(window)
        await expectRepositoryActions(window, [workspace.repoRoot, root], root)
      }
      await removeItem(window, root).click()
      await expect(repositoryMenu(window)).toHaveCount(0)
      await expect(picker(window)).toHaveAttribute('title', workspace.repoRoot)
      if (location === 'deep') await window.setViewportSize(WINDOW_SIZE)
      await expectOuterRepositoryDiff(window)
      await expectAbsent(window, workspace, root)
      expect(treeSnapshot(workspace.repoRoot)).toEqual(before)

      const reopened = await repositoryApp.restart()
      await openChangesWithShortcut(reopened)
      await expectOuterRepositoryDiff(reopened)
      await expectAbsent(reopened, workspace, root)
      if (location === 'deep') {
        await pickFolder(repositoryApp.app, reopened, root)
        await expectRepositoryDiff(reopened, root)
        await openPicker(reopened)
        await expectRepositoryActions(reopened, [workspace.repoRoot, root], root)
      } else {
        await openDeepFile(reopened)
        await openChangesWithShortcut(reopened)
        await openPicker(reopened)
        await expectRepositoryActions(reopened, [workspace.repoRoot, root])
        await repositoryGroup(reopened, root).getByRole('menuitemradio').click()
        await expectRepositoryDiff(reopened, root)
      }
      await expectRemembered(reopened, workspace, root)
      expect(treeSnapshot(workspace.repoRoot)).toEqual(before)
    })
  })
}

for (const origin of ['opened-file', 'legacy'] as const) {
  test(`clears a missing ${origin} entry only when its parent is accessible`, acceptance('changes.inspect.missing-repository', { origin }), async ({ window, workspace, repositoryApp }) => {
    const root = path.join(workspace.repoRoot, DEEP_PATH)
    const parent = path.dirname(root)
    const holder = path.dirname(workspace.repoRoot)
    const movedParent = path.join(holder, 'moved-parent')
    const movedRoot = path.join(holder, 'moved-repo')
    const before = treeSnapshot(workspace.repoRoot)
    if (origin === 'opened-file') {
      await openDeepFile(window)
      await expectRemembered(window, workspace, root)
      await window.getByRole('button', { name: 'Close canvas (clears all tabs)', exact: true }).click()
      await expect(window.locator('.canvas-tab')).toHaveCount(0)
    }
    const reopened = await repositoryApp.restart(() => {
      if (origin === 'legacy') {
        const file = repositoryRecordsFile(workspace)
        fs.mkdirSync(path.dirname(file), { recursive: true })
        fs.writeFileSync(file, JSON.stringify({ version: 3, workingDir: workspace.repoRoot, roots: [root] }))
      }
      fs.renameSync(parent, movedParent)
    })
    await openChangesWithShortcut(reopened)
    await expectOuterRepositoryDiff(reopened)
    await openPicker(reopened)
    await expectRepositoryActions(reopened, [workspace.repoRoot, root])
    const group = repositoryGroup(reopened, root)
    await group.getByRole('menuitemradio').click()
    await expect(reopened.getByText("Couldn't read this repository", { exact: true })).toBeVisible()
    await openPicker(reopened)
    await expect(group.getByText('Unavailable', { exact: true })).toBeVisible()
    await repositoryGroup(reopened, workspace.repoRoot).getByRole('menuitemradio').click()
    await expectOuterRepositoryDiff(reopened)
    fs.renameSync(path.join(movedParent, path.basename(root)), movedRoot)
    fs.renameSync(movedParent, parent)
    await openPicker(reopened)
    await expectRemembered(reopened, workspace, root)
    await group.getByRole('menuitemradio').click()
    await expect.poll(async () => (await repositories(reopened, workspace)).repositories.map(repo => repo.root)).not.toContain(root)
    await expect(picker(reopened)).toHaveAttribute('title', workspace.repoRoot)
    await expectOuterRepositoryDiff(reopened)
    await expectAbsent(reopened, workspace, root)
    const afterCleanup = await repositoryApp.restart()
    await openChangesWithShortcut(afterCleanup)
    await expectOuterRepositoryDiff(afterCleanup)
    await expectAbsent(afterCleanup, workspace, root)
    fs.renameSync(movedRoot, root)
    expect(treeSnapshot(workspace.repoRoot)).toEqual(before)
  })
}

for (const discovery of ['opened-file', 'shallow-child'] as const) {
  test.describe(`automatic repository records: ${discovery}`, () => {
    test.use({ discoveryPath: discovery === 'opened-file' ? DEEP_PATH : SHALLOW_PATH })

    test('retains automatic discovery across switching and restarts without explicit reopening', acceptance('changes.inspect.automatic-repository-records', { discovery }), async ({ window, workspace, repositoryApp, discoveryPath }) => {
      const before = treeSnapshot(workspace.repoRoot)
      const root = path.join(workspace.repoRoot, discoveryPath)
      expect((await repositories(window, workspace)).repositories.map(repo => repo.root)).not.toContain(root)
      await openChangesWithShortcut(window)
      await expect(picker(window)).toHaveAttribute('title', workspace.repoRoot)
      if (discovery === 'opened-file') await openDeepFile(window)
      await openChangesWithShortcut(window)
      await openPicker(window)
      if (discovery === 'shallow-child') {
        expect((await repositories(window, workspace)).repositories.map(repo => repo.root)).not.toContain(root)
      }
      await repositoryGroup(window, root).getByRole('menuitemradio').click()
      await expectRepositoryDiff(window, root)
      await expectRemembered(window, workspace, root)
      expect(treeSnapshot(workspace.repoRoot)).toEqual(before)

      // No restored file tab may rediscover the path on the next process's behalf.
      await window.getByRole('button', { name: 'Close canvas (clears all tabs)', exact: true }).click()
      await expect(window.locator('.canvas-tab')).toHaveCount(0)
      const reopened = await repositoryApp.restart()
      await expect(reopened.locator('[title="deep.ts"]')).toHaveCount(0)
      await expectRemembered(reopened, workspace, root)
      await openChangesWithShortcut(reopened)
      await openPicker(reopened)
      await expect(repositoryGroup(reopened, root)).toHaveCount(1)
      await expect(repositoryGroup(reopened, path.join(workspace.repoRoot, UNOPENED_PATH))).toHaveCount(0)
      await repositoryGroup(reopened, root).getByRole('menuitemradio').click()
      await expectRepositoryDiff(reopened, root)

      await openPicker(reopened)
      await expectRepositoryActions(reopened, [workspace.repoRoot, root])
      await repositoryGroup(reopened, workspace.repoRoot).getByRole('menuitemradio').click()
      await expect(repositoryMenu(reopened)).toHaveCount(0)
      await expect(picker(reopened)).toHaveAttribute('title', workspace.repoRoot)
      await expectOuterRepositoryDiff(reopened)
      await expectRemembered(reopened, workspace, root)

      await openDeepFile(reopened)
      await openChangesWithShortcut(reopened)
      await reopened.locator('.canvas-tab [title="deep.ts"]').click()
      await expect(reopened.locator('.canvas-tab.active [title="deep.ts"]')).toBeVisible()
      await openChangesWithShortcut(reopened)
      await expectRemembered(reopened, workspace, root)
      await openPicker(reopened)
      await expectRepositoryActions(reopened, [workspace.repoRoot, root])
      await expect(repositoryGroup(reopened, path.join(workspace.repoRoot, UNOPENED_PATH))).toHaveCount(0)
      await reopened.keyboard.press('Escape')
      expect(treeSnapshot(workspace.repoRoot)).toEqual(before)

      await reopened.getByRole('button', { name: 'Close canvas (clears all tabs)', exact: true }).click()
      await expect(reopened.locator('.canvas-tab')).toHaveCount(0)
      const afterSwitch = await repositoryApp.restart()
      await expect(afterSwitch.locator('[title="deep.ts"]')).toHaveCount(0)
      await expectRemembered(afterSwitch, workspace, root)
      await openChangesWithShortcut(afterSwitch)
      await openPicker(afterSwitch)
      await expectRepositoryActions(afterSwitch, [workspace.repoRoot, root])
      await expect(repositoryGroup(afterSwitch, path.join(workspace.repoRoot, UNOPENED_PATH))).toHaveCount(0)
      await repositoryGroup(afterSwitch, root).getByRole('menuitemradio').click()
      await expectRepositoryDiff(afterSwitch, root)
      await expectRemembered(afterSwitch, workspace, root)
      expect(treeSnapshot(workspace.repoRoot)).toEqual(before)
    })
  })
}

test('restores legacy hidden paths as selectable known repositories and preserves them in new records', acceptance('changes.inspect.legacy-repository-records'), async ({ window, workspace, repositoryApp }) => {
  const deepRoot = path.join(workspace.repoRoot, DEEP_PATH)
  const rememberedRoot = path.join(workspace.repoRoot, UNOPENED_PATH)
  fs.writeFileSync(path.join(rememberedRoot, 'deep.ts'), 'export const deepRepositoryMarker = "remembered-only"\n')
  const before = treeSnapshot(workspace.repoRoot)
  const recordsFile = repositoryRecordsFile(workspace)
  const legacyText = `${JSON.stringify({
    version: 2,
    workingDir: workspace.repoRoot,
    roots: [rememberedRoot],
    dismissedRoots: [deepRoot, workspace.repoRoot],
  }, null, 2)}\n`
  await expect(window.locator('.canvas-tab')).toHaveCount(0)
  const reopened = await repositoryApp.restart(() => {
    fs.mkdirSync(path.dirname(recordsFile), { recursive: true })
    fs.writeFileSync(recordsFile, legacyText)
  })

  await expect(reopened.locator('.canvas-tab')).toHaveCount(0)
  for (const root of [workspace.repoRoot, rememberedRoot, deepRoot]) await expectRemembered(reopened, workspace, root)
  expect((await repositories(reopened, workspace)).repositories.map(repo => repo.root).sort()).toEqual([workspace.repoRoot, rememberedRoot, deepRoot].sort())
  expect(fs.readFileSync(recordsFile, 'utf8')).toBe(legacyText)

  await openChangesWithShortcut(reopened)
  await expect(picker(reopened)).toHaveAttribute('title', workspace.repoRoot)
  await expectOuterRepositoryDiff(reopened)
  for (const [root, marker] of [[rememberedRoot, 'remembered-only'], [deepRoot, 'deep-only']]) {
    await openPicker(reopened)
    await expectRepositoryActions(reopened, [workspace.repoRoot, rememberedRoot, deepRoot])
    await repositoryGroup(reopened, root).getByRole('menuitemradio').click()
    await expectRepositoryDiff(reopened, root)
    await expect(diffCard(reopened, 'deep.ts')).toContainText(marker)
  }

  await pickFolder(repositoryApp.app, reopened, workspace.nestedRepoRoot)
  await expect(picker(reopened)).toHaveAttribute('title', workspace.nestedRepoRoot)
  await expect.poll(() => diffCardPaths(reopened)).toEqual(['README.md'])
  const expectedRoots = [workspace.repoRoot, rememberedRoot, deepRoot, workspace.nestedRepoRoot]
  const stored = JSON.parse(fs.readFileSync(recordsFile, 'utf8'))
  expect(stored).toEqual({ version: 4, workingDir: workspace.repoRoot, roots: expect.any(Array), manualRoots: [workspace.nestedRepoRoot] })
  expect(stored.roots.slice().sort()).toEqual(expectedRoots.slice().sort())
  for (const root of expectedRoots) await expectRemembered(reopened, workspace, root)
  expect(treeSnapshot(workspace.repoRoot)).toEqual(before)

  await reopened.getByRole('button', { name: 'Close canvas (clears all tabs)', exact: true }).click()
  await expect(reopened.locator('.canvas-tab')).toHaveCount(0)
  const afterSave = await repositoryApp.restart()
  await expect(afterSave.locator('.canvas-tab')).toHaveCount(0)
  for (const root of expectedRoots) await expectRemembered(afterSave, workspace, root)
  expect((await repositories(afterSave, workspace)).repositories.map(repo => repo.root).sort()).toEqual(expectedRoots.slice().sort())
  expect(JSON.parse(fs.readFileSync(recordsFile, 'utf8'))).toEqual(stored)
  await openChangesWithShortcut(afterSave)
  await openPicker(afterSave)
  await expectRepositoryActions(afterSave, expectedRoots, workspace.nestedRepoRoot)
  await repositoryGroup(afterSave, deepRoot).getByRole('menuitemradio').click()
  await expectRepositoryDiff(afterSave, deepRoot)
  await expect(diffCard(afterSave, 'deep.ts')).toContainText('deep-only')
  expect(treeSnapshot(workspace.repoRoot)).toEqual(before)
})

for (const selection of ['ordinary parent folder', 'outside repository'] as const) {
  test(`rejects an ${selection} without changing the selected repository`, acceptance('changes.inspect.repository-boundary', { selection: selection === 'ordinary parent folder' ? 'parent-folder' : 'outside-repository' }), async ({ window, workspace, electronApp }) => {
    await openDeepRepository(electronApp, window, workspace)
    const selected = selection === 'ordinary parent folder'
      ? path.join(workspace.repoRoot, 'packages/sdk')
      : path.join(path.dirname(workspace.repoRoot), 'outside-repo')
    const before = treeSnapshot(workspace.repoRoot)
    const rejectedBefore = treeSnapshot(selected)
    const listedBefore = await repositories(window, workspace)

    await pickFolder(electronApp, window, selected)
    await expect(repositoryMenu(window).getByRole('alert')).toHaveText('Could not verify this folder as a Git worktree in this space. Choose the root folder of a Git repository in this space.')
    await expect(picker(window)).toHaveAttribute('title', path.join(workspace.repoRoot, DEEP_PATH))
    await expect(repositoryGroup(window, path.join(workspace.repoRoot, DEEP_PATH)).getByRole('menuitemradio')).toHaveAttribute('aria-checked', 'true')
    await window.keyboard.press('Escape')
    await expect(repositoryMenu(window)).toHaveCount(0)
    await expectRepositoryDiff(window, path.join(workspace.repoRoot, DEEP_PATH))
    expect(await repositories(window, workspace)).toEqual(listedBefore)
    expect(treeSnapshot(selected)).toEqual(rejectedBefore)
    expect(treeSnapshot(workspace.repoRoot)).toEqual(before)
  })
}

test('retains unavailable paths through retry, repository switching and restart', acceptance('changes.inspect.repository-unavailable'), async ({ window, workspace, repositoryApp }) => {
  const before = treeSnapshot(workspace.repoRoot)
  await openDeepRepository(repositoryApp.app, window, workspace)
  const deepRoot = path.join(workspace.repoRoot, DEEP_PATH)
  const movedRoot = path.join(path.dirname(workspace.repoRoot), 'moved-deep-repo')
  const deepBefore = treeSnapshot(deepRoot)
  const reopened = await repositoryApp.restart(() => fs.renameSync(deepRoot, movedRoot))
  const whileMissing = treeSnapshot(workspace.repoRoot)
  await openChangesWithShortcut(reopened)
  await expect(picker(reopened)).toHaveAttribute('title', workspace.repoRoot)
  await expectOuterRepositoryDiff(reopened)
  await expectRemembered(reopened, workspace, deepRoot)
  await openPicker(reopened)
  const group = repositoryGroup(reopened, deepRoot)
  await expect(group.getByText(deepRoot, { exact: true })).toBeVisible()
  await expect(group.getByText('Unavailable', { exact: true })).toHaveCount(0)
  await expect(group.getByRole('menuitemradio')).toBeEnabled()
  await group.getByRole('menuitemradio').click()
  await expect(reopened.getByText("Couldn't read this repository", { exact: true })).toBeVisible()
  await expect(picker(reopened)).toHaveAttribute('title', deepRoot)
  await expect.poll(() => diffCardPaths(reopened)).toEqual([])
  await openPicker(reopened)
  await expect(group.getByText('Unavailable', { exact: true })).toBeVisible()
  await expect(group.getByRole('menuitemradio')).toHaveAttribute('aria-checked', 'true')
  await expect(group.getByRole('menuitemradio')).toBeEnabled()
  await expectRepositoryActions(reopened, [workspace.repoRoot, deepRoot], deepRoot)
  await repositoryGroup(reopened, workspace.repoRoot).getByRole('menuitemradio').click()
  await expect(picker(reopened)).toHaveAttribute('title', workspace.repoRoot)
  await expectOuterRepositoryDiff(reopened)
  await expectRemembered(reopened, workspace, deepRoot)
  expect(treeSnapshot(workspace.repoRoot)).toEqual(whileMissing)
  expect(treeSnapshot(movedRoot)).toEqual(deepBefore)

  await openPicker(reopened)
  await group.getByRole('menuitemradio').click()
  await expect(reopened.getByRole('button', { name: 'Try again', exact: true })).toBeVisible()
  fs.renameSync(movedRoot, deepRoot)
  await reopened.getByRole('button', { name: 'Try again', exact: true }).click()
  await expectRepositoryDiff(reopened, deepRoot)
  await expectRemembered(reopened, workspace, deepRoot)
  await openPicker(reopened)
  await expect(group.getByText('Unavailable', { exact: true })).toHaveCount(0)
  await repositoryGroup(reopened, workspace.repoRoot).getByRole('menuitemradio').click()
  await expectOuterRepositoryDiff(reopened)
  expect(treeSnapshot(workspace.repoRoot)).toEqual(before)

  fs.renameSync(deepRoot, movedRoot)
  await openPicker(reopened)
  await group.getByRole('menuitemradio').click()
  await expect(reopened.getByText("Couldn't read this repository", { exact: true })).toBeVisible()
  await expect(picker(reopened)).toHaveAttribute('title', deepRoot)
  await expect.poll(() => diffCardPaths(reopened)).toEqual([])
  await openPicker(reopened)
  await expect(group.getByText('Unavailable', { exact: true })).toBeVisible()
  await expectRepositoryActions(reopened, [workspace.repoRoot, deepRoot], deepRoot)
  await repositoryGroup(reopened, workspace.repoRoot).getByRole('menuitemradio').click()
  await expect(picker(reopened)).toHaveAttribute('title', workspace.repoRoot)
  await expect(repositoryMenu(reopened)).toHaveCount(0)
  await expectOuterRepositoryDiff(reopened)
  await expectRemembered(reopened, workspace, deepRoot)
  expect(treeSnapshot(workspace.repoRoot)).toEqual(whileMissing)
  expect(treeSnapshot(movedRoot)).toEqual(deepBefore)
  expect(fs.existsSync(deepRoot)).toBe(false)

  await reopened.getByRole('button', { name: 'Close canvas (clears all tabs)', exact: true }).click()
  await expect(reopened.locator('.canvas-tab')).toHaveCount(0)
  const afterFailure = await repositoryApp.restart()
  await expectRemembered(afterFailure, workspace, deepRoot)
  expect(fs.existsSync(deepRoot)).toBe(false)
  await openChangesWithShortcut(afterFailure)
  await expect(picker(afterFailure)).toHaveAttribute('title', workspace.repoRoot)
  await expectOuterRepositoryDiff(afterFailure)
  await openPicker(afterFailure)
  const retained = repositoryGroup(afterFailure, deepRoot)
  await expectRepositoryActions(afterFailure, [workspace.repoRoot, deepRoot], deepRoot)
  await expect(retained.getByText('Unavailable', { exact: true })).toHaveCount(0)
  await retained.getByRole('menuitemradio').click()
  await expect(afterFailure.getByText("Couldn't read this repository", { exact: true })).toBeVisible()
  await expect(picker(afterFailure)).toHaveAttribute('title', deepRoot)
  await expect.poll(() => diffCardPaths(afterFailure)).toEqual([])
  expect(treeSnapshot(workspace.repoRoot)).toEqual(whileMissing)
  expect(treeSnapshot(movedRoot)).toEqual(deepBefore)

  fs.renameSync(movedRoot, deepRoot)
  await afterFailure.getByRole('button', { name: 'Try again', exact: true }).click()
  await expectRepositoryDiff(afterFailure, deepRoot)
  await expectRemembered(afterFailure, workspace, deepRoot)
  await openPicker(afterFailure)
  await expect(retained.getByText('Unavailable', { exact: true })).toHaveCount(0)
  await expectRepositoryActions(afterFailure, [workspace.repoRoot, deepRoot], deepRoot)
  await afterFailure.keyboard.press('Escape')
  expect(treeSnapshot(workspace.repoRoot)).toEqual(before)
})

test('opening and canceling repository pickers preserves selection, records and project files', acceptance('changes.inspect.repository-picker-cancel'), async ({ window, workspace, electronApp }) => {
  await openDeepRepository(electronApp, window, workspace)
  const before = treeSnapshot(workspace.repoRoot)
  const listedBefore = await repositories(window, workspace)
  const unopenedRoot = path.join(workspace.repoRoot, UNOPENED_PATH)
  // An undiscovered root checks results, not whether filesystem traversal occurred.
  expect(listedBefore.repositories.map(repo => repo.root)).not.toContain(unopenedRoot)

  await openPicker(window)
  await expect(repositoryGroup(window, unopenedRoot)).toHaveCount(0)
  await window.keyboard.press('Escape')
  await expect(repositoryMenu(window)).toHaveCount(0)
  await expect(picker(window)).toBeFocused()
  await expectRepositoryDiff(window, path.join(workspace.repoRoot, DEEP_PATH))

  await pickFolder(electronApp, window, null)
  await expect(repositoryMenu(window)).toBeVisible()
  await expect(repositoryMenu(window).getByRole('alert')).toHaveCount(0)
  await expect(repositoryGroup(window, unopenedRoot)).toHaveCount(0)
  await expect(repositoryGroup(window, path.join(workspace.repoRoot, DEEP_PATH)).getByRole('menuitemradio')).toHaveAttribute('aria-checked', 'true')
  await window.keyboard.press('Escape')
  await expectRepositoryDiff(window, path.join(workspace.repoRoot, DEEP_PATH))
  expect(await repositories(window, workspace)).toEqual(listedBefore)
  expect(treeSnapshot(workspace.repoRoot)).toEqual(before)
})
