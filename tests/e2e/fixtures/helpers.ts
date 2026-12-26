/**
 * Shared E2E Test Helpers
 *
 * Common navigation and interaction utilities for all E2E test specs.
 * Centralized to avoid duplication and ensure consistency.
 */

import { expect, type Page } from '@playwright/test'

/**
 * Wait for the app to finish loading and show its shell.
 *
 * Narrow layouts replace the rail with a navigation menu.
 */
export async function waitForHomePage(window: Page) {
  await window.waitForSelector('#root', { timeout: 15000 })
  await window.waitForLoadState('domcontentloaded')
  const skip = window.getByRole('button', { name: 'Skip for now', exact: true })
  const navigation = window.locator('nav button:visible').first()
    .or(window.getByRole('button', { name: 'Navigate', exact: true })).first()
  await skip.or(navigation).first().waitFor({ state: 'visible', timeout: 15000 })
  if (await skip.isVisible()) await skip.click()
  await navigation.waitFor({ state: 'visible', timeout: 15000 })
}

/**
 * Switch the rendered theme the way App.tsx's applyTheme does: `light` for the
 * light theme, `theme-dark` for dark-only rules. Toggling one alone mixes both.
 */
export async function setTheme(window: Page, theme: 'light' | 'dark') {
  await window.evaluate((mode) => {
    const root = document.documentElement
    root.classList.toggle('light', mode === 'light')
    root.classList.toggle('theme-dark', mode === 'dark')
  }, theme)
}

/**
 * Navigate to the chat interface through the rail's Conversation entry.
 * Waits for the textarea input to appear, indicating the chat is ready.
 */
export async function navigateToChat(window: Page) {
  await waitForHomePage(window)

  const conversation = window.getByRole('button', { name: 'Conversation', exact: true }).first()
  const navigation = window.getByRole('button', { name: 'Navigate', exact: true })
  if (!await conversation.isVisible() && await navigation.isVisible()) await navigation.click()
  await conversation.click()

  // Wait for chat interface to load (textarea should appear)
  await window.waitForSelector('textarea', { timeout: 15000 })
}

/**
 * Open a digital human's conversation from the sidebar's conversation list
 * (desktop layouts; at phone width they are in the history sheet). The Digital
 * Humans section starts folded, and so does each digital human's group unless
 * one of its conversations is open, so each is unfolded only while folded.
 */
export async function openDigitalHumanConversation(window: Page, name: string, rowText: string) {
  const section = window.getByTitle('Conversations with digital humans available in this workspace', { exact: true })
  await section.waitFor({ state: 'visible', timeout: 15000 })
  if (await section.getAttribute('aria-expanded') !== 'true') await section.click()
  // The composer's recipient chip carries the same name; only the group header folds.
  const group = window.getByRole('button', { name, exact: true }).and(window.locator('[aria-expanded]')).first()
  await group.waitFor({ state: 'visible' })
  if (await group.getAttribute('aria-expanded') !== 'true') await group.click()
  await window.getByText(rowText).first().click()
}

/**
 * Start a new conversation with a digital human from its group in the sidebar
 * (desktop layouts) — the explicit "new" action, where its "Chat" elsewhere
 * continues the latest one. The button shows while the group is hovered.
 */
export async function startNewDigitalHumanConversation(window: Page, name: string) {
  const section = window.getByTitle('Conversations with digital humans available in this workspace', { exact: true })
  await section.waitFor({ state: 'visible', timeout: 15000 })
  if (await section.getAttribute('aria-expanded') !== 'true') await section.click()
  const create = window.getByRole('button', { name: `New conversation with ${name}`, exact: true })
  await create.locator('xpath=..').hover()
  await create.click()
}

/**
 * Open the team view of the temporary team led by the open conversation, from a
 * member's report in that conversation; the bar above the composer only leads to
 * the team progress canvas.
 */
export async function openCollaborationTeamView(window: Page) {
  await expect(window.getByText('Temporary team', { exact: true })).toHaveCount(1)
  const open = window.getByRole('button', { name: 'Open team view', exact: true })
  // A message that started a reply is folded into its sender line until expanded.
  if (!await open.count()) await window.getByRole('button', { name: /^Received (a message|messages) from / }).last().click()
  await open.last().click()
}

/** Navigate through the persistent rail and wait for the settings content. */
export async function navigateToSettings(window: Page) {
  await waitForHomePage(window)
  await window.getByRole('button', { name: 'Settings', exact: true }).first().click()
  await expect(window.locator('#ai-model').getByRole('heading', { name: 'AI Model', exact: true })).toBeVisible()
}

/** Workspace management is reached from the shared header selector. */
export async function navigateToWorkspaces(window: Page) {
  await waitForHomePage(window)
  await window.getByTitle('Manage workspaces', { exact: true }).click()
  await expect(window.getByRole('heading', { name: 'Workspace', exact: true, level: 1 })).toBeVisible()
}

/** Navigate to the Apps page through the rail's Digital Humans entry. */
export async function navigateToApps(window: Page) {
  await waitForHomePage(window)
  const enter = async () => {
    const navigation = window.getByRole('button', { name: 'Navigate', exact: true })
    const narrow = await navigation.isVisible()
    if (narrow) await navigation.click()
    await window.getByRole('button', { name: 'Digital Humans', exact: true }).first().click()
    if (narrow) await expect(window.getByRole('heading', { name: 'Navigate', exact: true })).toHaveCount(0)
  }
  await enter()
  await expect(window.getByRole('banner').getByText('Digital Humans · Extensions', { exact: true })).toBeVisible()

  const directory = window.getByText('My Digital Humans', { exact: true })
  const back = window.getByRole('button', { name: 'All digital humans', exact: true })
  // Returning from another page restores the prior tab; a second navigation opens the directory.
  if (!await directory.isVisible() && !await back.isVisible()) await enter()
  await expect(directory.or(back).first()).toBeVisible()
  if (await back.isVisible()) await back.click()

  await window.waitForSelector(
    'text=/My Digital Humans|我的数字人/i',
    { timeout: 10000 }
  )
}

/** The section sits inside Settings' scrollable main content. */
export async function navigateToRemoteSettings(window: Page) {
  await navigateToSettings(window)
  await window.locator('#remote').scrollIntoViewIfNeeded()
  await expect(window.locator('#remote').getByRole('heading', { name: 'Remote Access', exact: true })).toBeVisible()
}

/** Toggle remote access and wait for the accessible state to change. */
export async function clickRemoteToggle(window: Page) {
  const toggle = window.locator('#remote').getByRole('switch')
  await expect(toggle).toHaveAttribute('aria-checked', /^(true|false)$/)
  const enabled = await toggle.getAttribute('aria-checked') === 'true'
  await expect(toggle).toBeEnabled()
  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-checked', String(!enabled))
}

/**
 * Send a message in the chat interface.
 * Assumes we're already on the SpacePage with textarea visible.
 */
export async function sendMessage(window: Page, message: string) {
  const chatInput = await window.waitForSelector('textarea', { timeout: 5000 })
  await chatInput.fill(message)

  const sendButton = await window.waitForSelector(
    '[data-onboarding="send-button"]',
    { timeout: 5000 }
  )
  await sendButton.click({ force: true })
}

/**
 * Wait for AI response to complete.
 * Waits for assistant message to appear and working indicator to disappear.
 */
export async function waitForAIResponse(window: Page, timeout = 45000) {
  // Wait for user message to appear
  await window.waitForSelector('.message-user', { timeout: 15000 })

  // Wait for AI response to start
  await window.waitForSelector('.message-assistant', { timeout: 30000 })

  // Wait for the live reply to settle into the saved one
  await window.waitForSelector(
    '.message-working',
    { state: 'hidden', timeout }
  ).catch(() => {
    // Indicator might have already disappeared
  })
}
