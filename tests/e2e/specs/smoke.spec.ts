/**
 * Smoke Tests
 *
 * Basic tests to verify the application launches and core UI renders correctly.
 * These tests run quickly and catch fundamental issues.
 */

import { test, expect, hasApiKey } from '../fixtures/electron'
import { test as firstUseTest, completeFirstPreferences, firstUseState } from '../fixtures/acceptance-first-use'
import type { HaloAPI } from '../../../src/preload'
import {
  navigateToChat,
  navigateToSettings,
  waitForHomePage,
  navigateToRemoteSettings,
  clickRemoteToggle
} from '../fixtures/helpers'

test.describe('Smoke Tests', () => {
  test.use({ appStoreRegistries: [{ id: 'claude-skills', name: 'Claude Skills Registry', url: 'https://majiayu000.github.io/claude-skill-registry-core', sourceType: 'claude-skills', enabled: false }] })
  test('application launches successfully', async ({ electronApp }) => {
    // Verify app is running
    const isRunning = electronApp.process() !== null
    expect(isRunning).toBe(true)
  })

  test('main window opens', async ({ window }) => {
    // Verify window is visible
    const title = await window.title()
    expect(title).toBeTruthy()
  })

  test('window has correct dimensions', async ({ window }) => {
    // Get actual window dimensions from the renderer
    const dimensions = await window.evaluate(() => ({
      width: globalThis.innerWidth,
      height: globalThis.innerHeight
    }))

    // Window should have reasonable size
    expect(dimensions.width).toBeGreaterThan(600)
    expect(dimensions.height).toBeGreaterThan(400)
  })

  test('renders main UI container', async ({ window }) => {
    // Wait for React app to mount
    await window.waitForSelector('#root', { timeout: 10000 })

    // Verify root element exists
    const root = await window.$('#root')
    expect(root).toBeTruthy()
  })

  test('renders the loaded application shell', async ({ window }) => {
    await waitForHomePage(window)
    await expect(window.getByRole('button', { name: 'Conversation', exact: true }).first()).toBeVisible()
    await window.screenshot({ path: 'tests/e2e/results/smoke-initial-state.png' })
  })

  test('no console errors on startup', async ({ window }) => {
    const errors: string[] = []

    // Listen for console errors
    window.on('console', msg => {
      if (msg.type() === 'error') {
        errors.push(msg.text())
      }
    })

    // Wait a moment for any async errors
    await window.waitForTimeout(2000)

    const config = await window.evaluate(() => (window as unknown as { halo: HaloAPI }).halo.getConfig())
    expect(config.success).toBe(true)
    const claudeSkills = (config.data as { appStore: { registries: Array<{ id: string; enabled: boolean }> } }).appStore.registries.find(registry => registry.id === 'claude-skills')
    // Absent when product.json hides the registry; either way it must not be fetched.
    expect(claudeSkills?.enabled ?? false).toBe(false)

    // Filter out known acceptable errors
    const criticalErrors = errors.filter(error =>
      !error.includes('net::ERR_') && // Network errors are acceptable
      !error.includes('favicon') && // Favicon errors are acceptable
      !error.includes('DevTools') // DevTools messages are acceptable
    )

    expect(criticalErrors).toHaveLength(0)
  })

  test('basic navigation does not produce unhandled rejections in main or renderer', { annotation: { type: 'acceptance', description: "{\"caseId\":\"startup.navigation.no-unhandled\",\"evidence\":\"app-e2e\",\"mode\":\"none\",\"variant\":{}}" } }, async ({ electronApp, window }) => {
    const rendererErrors: string[] = []
    window.on('pageerror', error => rendererErrors.push(error.message))
    await electronApp.evaluate(() => {
      const state = globalThis as unknown as { carrierUnhandled: string[]; carrierRejectionListener: (reason: unknown) => void }
      state.carrierUnhandled = []
      state.carrierRejectionListener = reason => state.carrierUnhandled.push(reason instanceof Error ? reason.message : String(reason))
      process.on('unhandledRejection', state.carrierRejectionListener)
    })
    try {
      await navigateToChat(window)
      await navigateToSettings(window)
      await navigateToChat(window)
      await window.waitForTimeout(2000)
      expect(await electronApp.evaluate(() => (globalThis as unknown as { carrierUnhandled: string[] }).carrierUnhandled)).toEqual([])
      expect(rendererErrors).toEqual([])
    } finally {
      await electronApp.evaluate(() => {
        const state = globalThis as unknown as { carrierUnhandled?: string[]; carrierRejectionListener?: (reason: unknown) => void }
        process.removeListener('unhandledRejection', state.carrierRejectionListener!)
        delete state.carrierUnhandled
        delete state.carrierRejectionListener
      })
    }
  })
})

firstUseTest.describe('First Launch Flow', () => {
  firstUseTest('shows API setup on first launch', async ({ window }) => {
    expect(await firstUseState(window)).toMatchObject({ isFirstLaunch: true, modelConfigSkipped: false, sources: [] })
    await completeFirstPreferences(window)
    await expect(window.getByRole('button').filter({ has: window.getByText('Custom API', { exact: true }) })).toBeVisible()
  })
})

test.describe('Basic Navigation', () => {
  test('settings button is accessible', async ({ window }) => {
    await navigateToSettings(window)
    await expect(window.locator('#ai-model')).toBeVisible()
  })
})

/**
 * Core Features Smoke Tests
 *
 * These tests verify critical functionality:
 * - Chat: AI can send messages and receive responses
 * - Remote: Tunnel can be enabled and get public URL
 */
test.describe('Core Features', () => {
  test.setTimeout(60000)

  test('can send message and receive AI response', async ({ window }, testInfo) => {
    // Skip if no API key configured
    if (!hasApiKey()) {
      testInfo.skip(true, 'Skipping: HALO_TEST_API_KEY not set')
      return
    }

    await navigateToChat(window)

    const chatInput = await window.waitForSelector('textarea', { timeout: 5000 })
    await chatInput.fill('Say "Hello Test" and nothing else.')

    const sendButton = await window.waitForSelector('[data-onboarding="send-button"]', { timeout: 5000 })
    await sendButton.click({ force: true })

    // Wait for user message
    await window.waitForSelector('.message-user', { timeout: 10000 })

    // Wait for AI message
    await window.waitForSelector('.message-assistant', { timeout: 30000 })

    // Wait for AI to finish working (supports both EN and CN)
    await expect(window.locator('.message-working')).toHaveCount(0, { timeout: 45000 })
    await expect(window.locator('.streaming-cursor')).toHaveCount(0)
    await expect(window.locator('.message-assistant [data-message-content]').last()).toContainText(/hello/i)

    await window.screenshot({ path: 'tests/e2e/results/smoke-chat-response.png' })
  })

  test('can enable tunnel and get public URL', async ({ window }, testInfo) => {
    await navigateToRemoteSettings(window)

    const policy = await window.evaluate(() => (window as unknown as { halo: HaloAPI }).halo.getSecurityPolicy())
    if ((policy.data as { tunnelSafe?: boolean } | undefined)?.tunnelSafe === true) {
      testInfo.skip(true, 'Skipping: this product build disables the public tunnel (security.tunnelSafe)')
      return
    }

    // Enable remote access
    await clickRemoteToggle(window)
    await window.waitForTimeout(2000)

    // Wait for LAN section (supports both EN and CN)
    await window.waitForSelector('text=/本机地址|局域网地址|Local Address|LAN Address/i', { timeout: 15000 })

    await window.locator('#remote').scrollIntoViewIfNeeded()
    await window.waitForTimeout(500)

    // Click tunnel button (supports both EN and CN)
    const tunnelButton = await window.waitForSelector('button:has-text("启动隧道"), button:has-text("Start Tunnel")', { timeout: 10000 })
    await tunnelButton.click()

    // The public address is the only https:// code block here (local and LAN
    // addresses are http://), so this matches both the permanent named tunnel
    // and a quick trycloudflare tunnel without pinning either domain.
    const remote = window.locator('#remote')
    await expect(remote.locator('code').filter({ hasText: /^https:\/\/\S+/ })).toBeVisible({ timeout: 30000 })
    await expect(remote.getByRole('button', { name: 'Stop Tunnel', exact: true })).toBeVisible()
    await window.screenshot({ path: testInfo.outputPath('smoke-tunnel-enabled.png') })
  })
})
