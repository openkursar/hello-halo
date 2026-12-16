/**
 * Electron App Fixture
 *
 * Provides a reusable fixture for launching and interacting with
 * the Halo Electron application in E2E tests.
 *
 * Environment Variables:
 *   HALO_TEST_API_KEY   - API key for testing (required for chat tests)
 *   HALO_TEST_API_URL   - API URL (default: https://api.anthropic.com)
 *   HALO_TEST_MODEL     - Model to use (default: claude-haiku-4-5-20251001)
 *   HALO_TEST_PROVIDER  - Provider ID (default: anthropic)
 *   HALO_TEST_SDK_ENGINE - SDK engine selected in the isolated profile
 */

import { test as base, ElectronApplication, Page } from '@playwright/test'
import { _electron as electron } from 'playwright'
import path from 'path'
import { tmpdir } from 'node:os'
import fs from 'fs'
import crypto from 'crypto'
import { fileURLToPath, pathToFileURL } from 'url'
import type { RegistrySource } from '../../../src/shared/store/store-types'
import { packagedCommandEnvironment, type HostCommandPolicy } from './packaged-command-environment'

// ESM compatibility: __dirname is not available in ES modules
const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

// Test configuration from environment variables
const TEST_API_KEY = process.env.HALO_TEST_API_KEY || ''
const TEST_API_URL = process.env.HALO_TEST_API_URL || ''
const TEST_MODEL = process.env.HALO_TEST_MODEL || ''
const TEST_PROVIDER = process.env.HALO_TEST_PROVIDER || ''
const TEST_OAUTH_SOURCE = process.env.HALO_TEST_OAUTH_SOURCE || ''
const TEST_SDK_ENGINE = process.env.HALO_TEST_SDK_ENGINE || ''
const ACCEPTANCE_MODE = process.env.HALO_ACCEPTANCE_MODE || ''

if (ACCEPTANCE_MODE && TEST_OAUTH_SOURCE) throw new Error('Acceptance profiles cannot borrow a signed-in account')
if (ACCEPTANCE_MODE === 'brokered-live') {
  const endpoint = new URL(TEST_API_URL)
  if (endpoint.protocol !== 'http:' || !['127.0.0.1', '[::1]', 'localhost'].includes(endpoint.hostname) || !TEST_API_KEY.startsWith('acceptance-')) {
    throw new Error('Live acceptance profiles must use the temporary local budget broker')
  }
}

if (TEST_SDK_ENGINE && !['anthropic', 'halo', 'codex', 'dsh'].includes(TEST_SDK_ENGINE)) {
  throw new Error('HALO_TEST_SDK_ENGINE must name a supported SDK engine')
}

// Validate: if API key is set, the other three must also be set
if (TEST_API_KEY && (!TEST_API_URL || !TEST_MODEL || !TEST_PROVIDER)) {
  const missing = [
    !TEST_API_URL && 'HALO_TEST_API_URL',
    !TEST_MODEL && 'HALO_TEST_MODEL',
    !TEST_PROVIDER && 'HALO_TEST_PROVIDER'
  ].filter(Boolean)
  throw new Error(
    `HALO_TEST_API_KEY is set but missing: ${missing.join(', ')}. ` +
    'All four env vars must be configured together in .env.local'
  )
}

// Types for the fixture
type TestSdkEngine = 'anthropic' | 'halo' | 'codex' | 'dsh'

interface ElectronFixtures {
  appStoreRegistries: RegistrySource[] | undefined
  sdkEngine: TestSdkEngine | undefined
  electronApp: ElectronApplication
  window: Page
}

/**
 * Get the app entry point path.
 *
 * Read from package.json's `main` rather than hard-coded: the bundle's module
 * format is a build setting (electron.vite.config.ts) and the app's own entry
 * field is the only thing that must agree with the launcher.
 */
export function getAppEntryPath({ copyProductConfig = true } = {}): string {
  if (process.env.HALO_E2E_PACKAGED_APP) {
    if (process.env.PERF_CONTENT_IDENTITY_RUN) throw new Error('Frozen performance runtime identity requires the declared production output entry')
    const executable = path.resolve(process.env.HALO_E2E_PACKAGED_APP)
    if (!fs.existsSync(executable)) throw new Error(`Packaged app missing: ${executable}`)
    return executable
  }
  const projectRoot = path.resolve(__dirname, '../../..')
  const main = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf-8')).main as string
  // Another build's main entry (for instance one built into a separate folder
  // while `out` is in use) can be tested without touching `out`.
  const appEntryPath = process.env.HALO_E2E_APP_ENTRY ? path.resolve(process.env.HALO_E2E_APP_ENTRY) : path.resolve(projectRoot, main)

  if (!fs.existsSync(appEntryPath)) {
    throw new Error(`Built app not found at ${appEntryPath}. Run "npm run build" first.`)
  }

  // Ensure product.json exists in out/main/ so auth-loader can find providers.
  // In E2E, app.getAppPath() returns out/main/, not project root.
  // A build named by HALO_E2E_APP_ENTRY gets its own copy; `out` is never written for it.
  if (copyProductConfig) ensureProductJson(projectRoot, process.env.HALO_E2E_APP_ENTRY ? path.dirname(appEntryPath) : undefined)

  return appEntryPath
}

/**
 * Copy product.json to out/main/ with provider paths rebased to their original targets.
 * This is needed because app.getAppPath() returns out/main/ in E2E,
 * and auth-loader resolves provider paths relative to product.json location.
 */
function writeProductConfig(source: string, destination: string): void {
  const product = JSON.parse(fs.readFileSync(source, 'utf8'))
  const rebase = (provider: string) => path.relative(path.dirname(destination), path.resolve(path.dirname(source), provider))

  for (const provider of product.authProviders ?? []) {
    if (provider.path?.startsWith('./')) provider.path = rebase(provider.path)
  }
  if (product.enterpriseIdentity?.provider) {
    product.enterpriseIdentity.provider = rebase(product.enterpriseIdentity.provider)
  }

  fs.writeFileSync(destination, JSON.stringify(product, null, 2))
}

function ensureProductJson(projectRoot: string, destDir = path.join(projectRoot, 'out/main')): void {
  const srcProductJson = path.join(projectRoot, 'product.json')
  const destProductJson = path.join(destDir, 'product.json')

  if (!fs.existsSync(srcProductJson)) return

  try {
    writeProductConfig(srcProductJson, destProductJson)
    console.log(`[E2E] Wrote product.json to ${destDir} with adjusted provider paths`)
  } catch (err) {
    console.warn('[E2E] Failed to copy product.json:', err)
  }
}

/**
 * Create a fresh test config directory with pre-configured API settings
 * This ensures tests don't interfere with each other or user data
 *
 * IMPORTANT: Also creates the headless-electron symlink required by Claude Agent SDK.
 * Without this symlink, SDK child processes fail with EPIPE error.
 *
 * Exported so other fixtures (e.g. electron-with-app.ts) can seed data into
 * `{testConfigDir}/.halo/` between this call and launchElectronApp() —
 * anything written to the SQLite/config files before the app opens them is
 * picked up on boot exactly like a real prior install.
 */
export function createTestConfigDir(appPath: string, registries?: RegistrySource[], options: { sdkEngine?: TestSdkEngine } = {}): string {
  const sdkEngine = options.sdkEngine ?? TEST_SDK_ENGINE
  const testDir = fs.mkdtempSync(path.join(tmpdir(), 'halo-e2e-test-'))

  // Create directory structure
  const haloDir = path.join(testDir, '.halo')
  const tempDir = path.join(haloDir, 'temp')
  const spacesDir = path.join(haloDir, 'spaces')

  fs.mkdirSync(haloDir, { recursive: true })
  fs.mkdirSync(tempDir, { recursive: true })
  fs.mkdirSync(spacesDir, { recursive: true })
  fs.mkdirSync(path.join(tempDir, 'artifacts'), { recursive: true })
  fs.mkdirSync(path.join(tempDir, 'conversations'), { recursive: true })

  // Build v2 aiSources config directly (skip legacy migration at startup)
  const sourceId = crypto.randomUUID()
  const now = new Date().toISOString()

  // Build sources array from environment variables
  const sources = []

  // Add API key source if configured
  if (TEST_API_KEY) {
    sources.push({
      id: sourceId,
      name: 'E2E Test Source',
      provider: TEST_PROVIDER,
      authType: 'api-key',
      apiUrl: TEST_API_URL,
      apiKey: TEST_API_KEY,
      model: TEST_MODEL,
      availableModels: [{ id: TEST_MODEL, name: TEST_MODEL }],
      createdAt: now,
      updatedAt: now
    })
  }

  // Add OAuth source if configured
  if (TEST_OAUTH_SOURCE) {
    try {
      const oauthSource = JSON.parse(TEST_OAUTH_SOURCE)
      sources.push(oauthSource)
      console.log(`[E2E] Loaded OAuth source: ${oauthSource.provider}`)
    } catch (err) {
      console.warn('[E2E] Failed to parse HALO_TEST_OAUTH_SOURCE:', err instanceof Error ? err.message : String(err))
    }
  }

  // Create config.json with both legacy api field and v2 aiSources format
  const config = {
    // Legacy api field (still required by HaloConfig for backward compatibility)
    api: {
      provider: TEST_PROVIDER || 'anthropic',
      apiKey: TEST_API_KEY,
      apiUrl: TEST_API_URL || 'https://api.anthropic.com',
      model: TEST_MODEL || 'claude-haiku-4-5-20251001'
    },
    // v2 aiSources format (used by actual app logic)
    aiSources: {
      version: 2,
      currentId: sources.length > 0 ? sources[0].id : null,
      sources
    },
    permissions: {
      fileAccess: 'allow',
      commandExecution: 'allow',
      networkAccess: 'allow',
      trustMode: true
    },
    appearance: {
      theme: 'dark'
    },
    system: {
      autoLaunch: false
    },
    remoteAccess: {
      enabled: false,
      port: 3456
    },
    onboarding: {
      completed: true  // Skip onboarding in tests
    },
    mcpServers: {},
    ...(sdkEngine || ACCEPTANCE_MODE ? { agent: {
      ...(sdkEngine ? { sdkEngine } : {}),
      ...(ACCEPTANCE_MODE ? { configDirMode: 'custom', customConfigDir: path.join(testDir, 'engine-state') } : {})
    } } : {}),
    ...(ACCEPTANCE_MODE ? { imChannels: [], notificationChannels: [] } : {}),
    ...(registries ? { appStore: { registries, cacheTtlMs: 3600000, autoCheckUpdates: true } } : {}),
    isFirstLaunch: false  // Skip first launch flow
  }

  fs.writeFileSync(
    path.join(haloDir, 'config.json'),
    JSON.stringify(config, null, 2)
  )
  if (ACCEPTANCE_MODE) {
    base.info().annotations.push({ type: 'acceptance-isolation', description: ACCEPTANCE_MODE === 'brokered-live' ? 'brokered-fresh-profile' : 'fresh-profile' })
  }

  // Create headless-electron symlink for Claude Agent SDK
  // SDK uses this to spawn child processes without Dock icon on macOS
  // Path: ~/Library/Application Support/Halo/headless-electron/electron-node
  if (process.platform === 'darwin') {
    const userDataDir = path.join(testDir, 'Library', 'Application Support', 'Halo')
    const headlessDir = path.join(userDataDir, 'headless-electron')

    fs.mkdirSync(headlessDir, { recursive: true })

    const symlinkPath = path.join(headlessDir, 'electron-node')
    try {
      fs.symlinkSync(appPath, symlinkPath)
      console.log(`[E2E] Created SDK symlink: ${symlinkPath} -> ${appPath}`)
    } catch (error) {
      console.warn('[E2E] Failed to create SDK symlink:', error)
    }
  }

  return testDir
}

/**
 * Clean up test config directory
 */
export function cleanupTestConfigDir(testDir: string): void {
  try {
    if (fs.existsSync(testDir)) {
      fs.rmSync(testDir, { recursive: true, force: true })
    }
  } catch (error) {
    console.warn('Failed to cleanup test directory:', error)
  }
}

/**
 * Launch the built app against an already-prepared test config directory.
 *
 * Split out from the `electronApp` fixture so other fixtures (e.g.
 * electron-with-app.ts) can seed data into `{testConfigDir}/.halo/` between
 * `createTestConfigDir()` and this call, then reuse the exact same launch
 * behavior (env vars, GPU/accel flags) instead of duplicating it.
 */
export async function launchElectronApp(appEntryPath: string, testConfigDir: string, options: { bootstrapDirectory?: string; env?: Record<string, string>; bootstrapObserver?: string; productConfigPath?: string; cliPresetDirectory?: string; packagedCommandPolicy?: HostCommandPolicy } = {}): Promise<ElectronApplication> {
  console.log(`[E2E] App entry: ${appEntryPath}`)
  console.log(`[E2E] Test config dir: ${testConfigDir}`)

  // Build a clean env without ELECTRON_RUN_AS_NODE.
  // Halo sets ELECTRON_RUN_AS_NODE=1 for its child processes (Claude Agent SDK),
  // which forces Electron into plain Node.js mode. E2E tests inherit this env var,
  // but Playwright needs Electron in full app mode to connect via CDP.
  const { ELECTRON_RUN_AS_NODE: _, ...cleanEnv } = process.env

  const hiddenWindows = process.env.HALO_E2E_HIDDEN_WINDOWS === '1'
  if (process.env.HALO_E2E_PACKAGED_APP) {
    if (options.productConfigPath) throw new Error('A private product configuration requires the source bootstrap')
    if (hiddenWindows) throw new Error('Hidden-window testing requires the controlled source bootstrap')
    if (options.bootstrapObserver) throw new Error('Startup observation requires the source application bootstrap')
    return electron.launch({
      executablePath: appEntryPath,
      args: ['--lang=en-US', ...(process.env.HALO_E2E_NO_SANDBOX === '1' ? ['--no-sandbox'] : [])],
      env: { ...packagedCommandEnvironment(cleanEnv, options.packagedCommandPolicy ?? 'inherit'), ...options.env, HOME: testConfigDir, USERPROFILE: testConfigDir, HALO_DATA_DIR: path.join(testConfigDir, '.halo'), HALO_E2E_TEST: '1', ELECTRON_DISABLE_GPU: '1' },
    })
  }

  if (options.cliPresetDirectory && !options.productConfigPath) throw new Error('Fixture CLI presets require an isolated product configuration')
  const productDirectory = options.productConfigPath ? path.join(fs.realpathSync(testConfigDir), 'app') : undefined
  const cleanupProduct = () => { if (productDirectory) fs.rmSync(productDirectory, { recursive: true, force: true }) }
  const bootstrap = path.join(productDirectory ?? options.bootstrapDirectory ?? path.dirname(appEntryPath), `.e2e-bootstrap-${crypto.randomUUID()}.cjs`)
  const cleanupBootstrap = () => {
    fs.rmSync(bootstrap, { force: true })
    cleanupProduct()
  }
  const appData = path.join(testConfigDir, 'electron-data')
  const userData = path.join(appData, 'user')
  // macOS resolves appData independently of HOME. Isolate browser storage before main imports.
  // Selectors are English UI labels, so the renderer must not follow the OS language.
  try {
    fs.mkdirSync(userData, { recursive: true })
    if (productDirectory && options.productConfigPath) {
      const projectRoot = path.resolve(__dirname, '../../..')
      fs.mkdirSync(productDirectory)
      writeProductConfig(options.productConfigPath, path.join(productDirectory, 'product.json'))
      // Electron resolves bundled runtime assets from the bootstrap's app path.
      for (const relative of ['node_modules', 'out']) {
        fs.symlinkSync(path.join(projectRoot, relative), path.join(productDirectory, relative), 'junction')
      }
      const resources = path.join(projectRoot, 'resources')
      const target = path.join(productDirectory, 'resources')
      if (!options.cliPresetDirectory) {
        fs.symlinkSync(resources, target, 'junction')
      } else {
        fs.mkdirSync(target)
        for (const item of fs.readdirSync(resources)) {
          if (item === 'cli-preset') continue
          const source = path.join(resources, item)
          fs.symlinkSync(source, path.join(target, item), fs.statSync(source).isDirectory() ? 'junction' : 'file')
        }
        fs.symlinkSync(options.cliPresetDirectory, path.join(target, 'cli-preset'), 'junction')
      }
    }
    fs.writeFileSync(bootstrap, `const { app } = require('electron');\napp.commandLine.appendSwitch('lang', 'en-US');\napp.setPath('appData',${JSON.stringify(appData)});\napp.setPath('userData', ${JSON.stringify(userData)});\n${hiddenWindows ? `require(${JSON.stringify(path.join(__dirname, 'hidden-windows.cjs'))});\n` : ''}${options.bootstrapObserver ? `require(${JSON.stringify(options.bootstrapObserver)});\n` : ''}import(${JSON.stringify(pathToFileURL(appEntryPath).href)});\n`)
  } catch (error) { cleanupBootstrap(); throw error }
  const identityModule = process.env.PERF_CONTENT_IDENTITY_RUN ? await import('../../perf/build-identity/index.mjs') : undefined
  // Pixel assertions compare CSS sRGB values, not the host monitor's color profile.
  const launchArgs = ['--force-color-profile=srgb', ...(process.env.HALO_E2E_NO_SANDBOX === '1' ? ['--no-sandbox'] : []), bootstrap]
  let identityFile: string | undefined
  if (identityModule) {
    try {
      const projectRoot = path.resolve(__dirname, '../../..')
      const productionMain = path.resolve(projectRoot, JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8')).main)
      identityFile = await identityModule.prepareLaunch(process.env.PERF_CONTENT_IDENTITY_RUN!, { productionMain, entryPath: appEntryPath, bootstrap, launchArgs })
    } catch (error) { cleanupBootstrap(); throw error }
  }
  const instance = await electron.launch({
    args: launchArgs,
    env: {
      ...cleanEnv,
      ...options.env,
      // Use test-specific config directory
      HOME: testConfigDir,
      USERPROFILE: testConfigDir,
      // Point app config to the test .halo dir directly.
      // config.service.ts checks HALO_DATA_DIR first (highest priority),
      // bypassing the .halo vs .halo-dev dev-mode logic.
      HALO_DATA_DIR: path.join(testConfigDir, '.halo'),
      // Disable hardware acceleration for CI
      ELECTRON_DISABLE_GPU: '1',
      // Mark as E2E test
      HALO_E2E_TEST: '1'
    }
  }).catch(error => {
    if (identityModule && identityFile) identityModule.failLaunch(identityFile, error)
    cleanupBootstrap(); throw error
  })
  instance.once('close', cleanupBootstrap)
  if (hiddenWindows) {
    await instance.evaluate(({ BrowserWindow }) => {
      if (BrowserWindow.getAllWindows().some(window => window.isVisible())) throw new Error('An isolated test window became visible')
    })
  }
  if (identityModule && identityFile) {
    try {
      const observed = await instance.evaluate(({ app }) => ({
        electron: process.versions.electron, chromium: process.versions.chrome, node: process.versions.node,
        execPath: process.execPath, pid: process.pid, appPath: app.getAppPath(), appVersion: app.getVersion(),
        appData: app.getPath('appData'), userData: app.getPath('userData'),
      }))
      const processInfo = instance.process()
      identityModule.observeLaunch(identityFile, observed, processInfo.spawnfile, processInfo.spawnargs)
      instance.once('close', () => {
        try { identityModule.closeLaunch(identityFile!) }
        catch (error) { console.error(`[PerfIdentity] Owned runtime close could not be authenticated: ${identityFile}: ${error instanceof Error ? error.message : String(error)}`) }
      })
    } catch (error) {
      identityModule.failLaunch(identityFile, error)
      await instance.close()
      throw error
    }
  }
  return instance
}

/**
 * Extended test fixture with Electron support
 */
export const test = base.extend<ElectronFixtures>({
  appStoreRegistries: [undefined, { option: true }],
  sdkEngine: [undefined, { option: true }],
  // Electron application instance
  electronApp: async ({ appStoreRegistries, sdkEngine }, use, testInfo) => {
    const appEntryPath = getAppEntryPath()
    const testConfigDir = createTestConfigDir(appEntryPath, appStoreRegistries, { sdkEngine })
    const app = await launchElectronApp(appEntryPath, testConfigDir)

    // Use the app in tests
    await use(app)

    if (testInfo.status !== testInfo.expectedStatus) {
      const log = path.join(testConfigDir, '.halo', 'logs', 'main.log')
      if (fs.existsSync(log)) await testInfo.attach('electron-main-log', { body: fs.readFileSync(log).subarray(-500000), contentType: 'text/plain' })
    }

    // Cleanup after tests
    await app.close()
    cleanupTestConfigDir(testConfigDir)
  },

  // Main window instance
  window: async ({ electronApp }, use) => {
    // Wait for the first window to open
    const window = await electronApp.firstWindow()

    // Wait for the window to be ready
    await window.waitForLoadState('domcontentloaded')

    // Use the window in tests
    await use(window)
  }
})

// Re-export expect for convenience
export { expect } from '@playwright/test'

// Export helper to check if API is configured
export const hasApiKey = () => !!TEST_API_KEY

// Export test configuration for reference
export const testConfig = {
  apiKey: TEST_API_KEY,
  apiUrl: TEST_API_URL,
  model: TEST_MODEL
}
